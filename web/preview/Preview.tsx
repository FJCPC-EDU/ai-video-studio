import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, Columns2, Maximize, Minimize, Pause, Play, SkipBack, SkipForward, Volume2, VolumeX } from 'lucide-react'
import type { PreviewProps } from '../model'
import { clamp, duration, timecode } from '../editor/edit'
import { player } from './player'
import './preview.css'

export default function Preview({ project, assets, timeMs, playing, onSeek, onPlay, onHistogram, notify }: PreviewProps) {
  const { width, height, fps } = project
  const length = useMemo(() => duration(project), [project])
  const sources = useMemo(() => new Map(assets.map(a => [a.id, a])), [assets])
  const root = useRef<HTMLElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const controller = useRef<ReturnType<typeof player> | null>(null)
  const [muted, setMuted] = useState(false)
  const [original, setOriginal] = useState(false)
  const [rate, setRate] = useState(1)
  const [zoom, setZoom] = useState(1)
  const [full, setFull] = useState(false)
  const [status, setStatus] = useState({ message: '', error: false })

  useLayoutEffect(() => {
    const monitor = player(canvas.current!, (message, error) => {
      setStatus(previous => previous.message === message && previous.error === error ? previous : { message, error })
    })
    controller.current = monitor
    const changed = () => setFull(document.fullscreenElement === root.current)
    document.addEventListener('fullscreenchange', changed)
    return () => {
      document.removeEventListener('fullscreenchange', changed)
      controller.current = null
      monitor.dispose()
    }
  }, [])
  useLayoutEffect(() => {
    controller.current?.sync({ project, assets, sources, length, timeMs, playing, onSeek, onPlay, onHistogram, notify, rate, muted, original })
  }, [project, assets, sources, length, timeMs, playing, onSeek, onPlay, onHistogram, notify, rate, muted, original])

  async function fullscreen() {
    try {
      if (full) await document.exitFullscreen()
      else await root.current!.requestFullscreen()
    } catch { notify('当前窗口不支持全屏预览') }
  }
  function toggle() {
    if (!length) return
    if (!playing && timeMs >= length) onSeek(0)
    onPlay(!playing)
  }
  function step(by: number) {
    onPlay(false)
    const frame = (timeMs === length ? Math.ceil : Math.floor)(timeMs * fps / 1000) + by
    onSeek(clamp(Math.ceil(frame * 1000 / fps), 0, length))
  }
  const resolution = Math.max(width, height)
  const badge = resolution >= 7680 ? '8K' : resolution >= 3840 ? '4K' : resolution >= 2560 ? 'QHD' : resolution >= 1920 ? 'FHD' : resolution >= 1280 ? 'HD' : 'SD'
  const playLabel = playing ? '暂停' : '播放'
  return <section className="pv-root" ref={root} aria-label="预览播放器">
    <div className="pv-head">
      <b>预览</b><small title="工程分辨率">{badge}</small><span>{width} × {height}　·　{fps} fps</span>
      <label className="pv-option">{zoom === 1 ? '适应窗口' : `${zoom * 100}%`} <ChevronDown/>
        <select value={zoom} aria-label="预览缩放" onChange={e => setZoom(Number(e.target.value))}>
          <option value="1">适应窗口</option><option value="0.5">50%</option><option value="1.5">150%</option><option value="2">200%</option>
        </select>
      </label>
      <i/><button type="button" aria-label={full ? '退出全屏' : '全屏预览'} onClick={fullscreen}>{full ? <Minimize/> : <Maximize/>}</button>
    </div>
    <div className="pv-screen">
      <canvas ref={canvas} aria-label="时间线合成画面" onDoubleClick={fullscreen} style={{ transform: `scale(${zoom})` }}/>
      {!length ? <span className="pv-note">添加片段到时间线以预览</span>
        : status.message ? <span role="status" className="pv-note">{status.message}{status.error && <button onClick={() => controller.current?.retry()}>重试</button>}</span>
        : original ? <span className="pv-tag">原色预览</span> : null}
    </div>
    <div className="pv-foot">
      <div className="pv-time"><b>{timecode(timeMs, fps)}</b><span> /　{timecode(length, fps)}</span></div>
      <div className="pv-transport">
        <button disabled={!timeMs} aria-label="上一帧" title="上一帧" onClick={() => step(-1)}><SkipBack/></button>
        <button disabled={!length} aria-label={playLabel} title={`${playLabel}（空格）`} onClick={toggle} className="pv-play">{playing ? <Pause/> : <Play/>}</button>
        <button disabled={timeMs >= length} aria-label="下一帧" title="下一帧" onClick={() => step(1)}><SkipForward/></button>
      </div>
      <div className="pv-actions">
        <label className="pv-option">{rate.toFixed(1)}× <ChevronDown/>
          <select aria-label="预览倍速" value={rate} onChange={e => setRate(Number(e.target.value))}>
            {[.5, 1, 1.5, 2].map(n => <option key={n} value={n}>{n.toFixed(1)}×</option>)}
          </select>
        </label>
        <i/><button aria-label="静音预览" title={muted ? '恢复预览声音' : '静音预览'} aria-pressed={muted} onClick={() => setMuted(!muted)}>{muted ? <VolumeX/> : <Volume2/>}</button>
        <button aria-label="对比原色" title="切换原色与调色" aria-pressed={original} onClick={() => setOriginal(!original)}><Columns2/></button>
      </div>
    </div>
  </section>
}
