import { mediaUrl } from '../api'
import type { Asset, PreviewProps } from '../model'
import { compositor } from './composite'
import { histogram, place, sample } from './frame'

type Playback = PreviewProps & { length: number; rate: number; muted: boolean; original: boolean; sources: Map<string, Asset> }
type Stream = {
  assetId: string
  element: HTMLImageElement | HTMLMediaElement
  proxy: boolean
  failed?: boolean
  sought?: number
  nativeVolume?: boolean
  source?: MediaElementAudioSourceNode
  gain?: GainNode
}

export function player(canvas: HTMLCanvasElement, status: (message: string, error: boolean) => void) {
  const streams = new Map<string, Stream>()
  const screen = compositor(canvas, () => state.notify('WebGL2 不可用，已切换为软件合成'))
  const small = document.createElement('canvas')
  small.width = 160
  small.height = 90
  const scope = small.getContext('2d', { willReadFrequently: true })!
  let state: Playback, audio: AudioContext | undefined
  let raf = 0, position = 0, lastTick = 0, lastHistogram = -Infinity
  let disposed = false, buffering = false, warnedVolume = false

  function schedule() {
    if (!disposed && !raf) raf = requestAnimationFrame(tick)
  }

  function release(key: string, stream: Stream) {
    streams.delete(key)
    const el = stream.element
    el.onerror = el.onload = null
    if (el instanceof HTMLMediaElement) {
      el.onloadedmetadata = el.onloadeddata = el.onseeked = el.oncanplay = null
      el.pause()
      stream.source?.disconnect()
      stream.gain?.disconnect()
      el.removeAttribute('src')
      el.load()
    } else el.removeAttribute('src')
  }

  function open(key: string, asset: Asset) {
    const old = streams.get(key)
    if (old?.assetId === asset.id) return old
    if (old) release(key, old)
    const el = asset.kind === 'image' ? new Image() : document.createElement(asset.kind)
    const stream: Stream = { element: el, assetId: asset.id, proxy: asset.kind === 'video' && asset.proxy }
    streams.set(key, stream)
    if (el instanceof HTMLMediaElement) {
      el.preload = 'auto'
      if (el instanceof HTMLVideoElement) el.playsInline = true
      el.onloadedmetadata = el.onloadeddata = el.onseeked = el.oncanplay = schedule
    } else el.onload = schedule
    el.onerror = () => {
      if (stream.proxy) {
        stream.proxy = false
        el.src = mediaUrl(asset)
        state.notify(`代理不可用，已切换到原片 · ${asset.name}`)
      } else stream.failed = true
      schedule()
    }
    el.src = mediaUrl(asset, stream.proxy ? 'proxy' : 'file')
    return stream
  }

  function volume(stream: Stream, el: HTMLMediaElement, value: number) {
    if (value > 0 && !stream.gain && !stream.nativeVolume && audio?.state === 'running') {
      try {
        const gain = audio.createGain()
        stream.source = audio.createMediaElementSource(el)
        stream.source.connect(gain).connect(audio.destination)
        stream.gain = gain
        el.volume = 1
      } catch { stream.nativeVolume = true }
    }
    el.muted = !value
    if (stream.gain) stream.gain.gain.value = value
    else {
      el.volume = Math.min(1, value)
      if (value > 1 && !warnedVolume) {
        warnedVolume = true
        state.notify('当前浏览器的预览音量最高为 100%')
      }
    }
  }

  function pause() {
    for (const { element } of streams.values()) {
      if (element instanceof HTMLMediaElement && !element.paused) element.pause()
    }
  }

  function tick(now: number) {
    raf = 0
    const { project, playing, length, rate, muted, original, sources, onHistogram, onSeek, onPlay } = state
    if (playing && lastTick && !buffering) position += Math.max(0, now - lastTick) * rate
    lastTick = now
    position = Math.min(position, length)
    const ms = Math.floor(position)
    const running = playing && ms < length
    const active = new Set<string>()
    const layers: Parameters<typeof screen.paint>[1] = []
    let waiting = false, error = ''
    for (let i = project.tracks.length - 1; i >= 0; i--) {
      const track = project.tracks[i]
      const c = track.clips.find(c => c.startMs <= ms && ms < c.startMs + c.durationMs)
      if (!c) continue
      const frame = sample(c, ms)!
      const visible = !track.hidden && track.kind !== 'audio' && c.opacity > 0
      if (track.kind === 'subtitle') {
        if (visible) layers.push({ caption: c, alpha: frame.alpha })
        continue
      }
      const asset = sources.get(c.assetId ?? '')
      if (!asset) { error = '无法找到片段素材'; continue }
      const audible = !track.muted && !muted && c.volume > 0 && (asset.kind === 'audio' || asset.hasAudio)
      if (!visible && !audible) continue
      active.add(c.id)
      const stream = open(c.id, asset), el = stream.element
      if (stream.failed) { error = `无法读取或解码 · ${asset.name}`; continue }
      if (el instanceof HTMLMediaElement) {
        if (el.readyState < 1) { waiting = true; continue }
        const speed = c.speed * rate
        if (el.playbackRate !== speed) {
          try { el.playbackRate = speed } catch { error = '浏览器不支持当前组合倍速'; continue }
        }
        const target = Number.isFinite(el.duration) ? Math.min(frame.seconds, Math.max(0, el.duration - .001)) : frame.seconds
        const tolerance = running ? Math.max(.06, speed * .06) : .0009
        // Some engines round currentTime. Do not repeatedly seek to a paused frame.
        if (!el.seeking && stream.sought !== target && Math.abs(el.currentTime - target) > tolerance) {
          stream.sought = target
          el.currentTime = target
        }
        if (el.seeking || el.readyState < 2) { waiting = true; continue }
        if (running) {
          stream.sought = undefined
          volume(stream, el, audible ? frame.gain : 0)
        }
      } else if (!el.complete || !el.naturalWidth) { waiting = true; continue }
      if (visible && (el instanceof HTMLImageElement || el instanceof HTMLVideoElement)) {
        layers.push({ source: el, alpha: frame.alpha, color: original ? undefined : c,
          box: place(project, c, asset.width, asset.height) })
      }
    }
    for (const [id, stream] of streams) if (!active.has(id)) release(id, stream)

    buffering = waiting || !!error
    if (!running || buffering) pause()
    else {
      for (const [key, stream] of streams) {
        const el = stream.element
        if (!(el instanceof HTMLMediaElement) || !el.paused || el.ended) continue
        void el.play().catch(reason => {
          if (disposed || streams.get(key) !== stream || reason?.name === 'AbortError') return
          state.onPlay(false)
          state.notify(`媒体播放失败 · ${reason?.message || '请重新播放'}`)
        })
      }
    }
    status(error || (waiting ? '正在加载素材…' : ''), !!error)
    if (!waiting || !running || error) {
      screen.paint(project, layers)
      if (!playing || now - lastHistogram > 180) {
        lastHistogram = now
        scope.drawImage(canvas, 0, 0, small.width, small.height)
        onHistogram(histogram(layers.length ? scope.getImageData(0, 0, small.width, small.height).data : new Uint8ClampedArray()))
      }
    }
    if (playing && ms !== state.timeMs) onSeek(ms)
    if (playing && (!running || error)) onPlay(false)
    else if (running && !waiting) schedule()
  }

  function visibility() {
    if (document.hidden && state.playing) { pause(); state.onPlay(false) }
  }
  document.addEventListener('visibilitychange', visibility)
  return {
    sync(next: Playback) {
      const start = next.playing && !state?.playing
      state = next
      if (!next.playing || start) {
        position = next.timeMs
        lastTick = 0
        if (!next.playing) pause()
      }
      // Unlock Web Audio in the initiating gesture, before asynchronous media loading.
      if (start && typeof AudioContext !== 'undefined') {
        try {
          audio ??= new AudioContext()
          if (audio.state === 'suspended') void audio.resume().catch(() => next.notify('音频设备未就绪'))
        } catch { /* The media element will handle volume directly. */ }
      }
      schedule()
    },
    retry() {
      for (const [key, stream] of streams) if (stream.failed) release(key, stream)
      schedule()
    },
    dispose() {
      disposed = true
      cancelAnimationFrame(raf)
      document.removeEventListener('visibilitychange', visibility)
      for (const [key, stream] of streams) release(key, stream)
      void audio?.close().catch(() => {})
      screen.dispose()
    },
  }
}
