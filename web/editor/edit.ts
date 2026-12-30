import type { Asset, Clip, Project, Track } from '../model.ts'

export const MAX_MS = 6 * 60 * 60 * 1000
export const names = { video: '视频', image: '图片', subtitle: '字幕', audio: '音频' }
export const neutral = { brightness: 0, contrast: 0, saturation: 0, temperature: 0 }
export const end = (c: Clip) => c.startMs + c.durationMs
export const trackEnd = (t: Track) => t.clips.reduce((n, c) => Math.max(n, end(c)), 0)
export const duration = (p: Project) => Math.max(0, ...p.tracks.map(trackEnd))
export const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n))
export const hasSourceTime = (t: Track) => t.kind === 'video' || t.kind === 'audio'
const uid = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), v => v.toString(16).padStart(2, '0')).join('')

export function timecode(ms: number, fps: number) {
  const seconds = Math.floor(ms / 1000)
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60, Math.floor(ms % 1000 * fps / 1000)]
    .map(n => String(n).padStart(2, '0')).join(':')
}

export function addTrack(p: Project, kind: Track['kind']): Project {
  if (p.tracks.length >= 32) throw Error('项目最多支持 32 条轨道')
  const tracks = p.tracks.slice()
  const order = ['subtitle', 'image', 'video', 'audio']
  const index = tracks.findIndex(t => order.indexOf(t.kind) > order.indexOf(kind))
  tracks.splice(index < 0 ? tracks.length : index, 0, {
    id: uid(), kind, name: names[kind], locked: false, muted: false, hidden: false, clips: [],
  })
  return { ...p, tracks }
}

export function changeTrack(p: Project, track: Track, fields: Partial<Track>) {
  return { ...p, tracks: p.tracks.map(t => t.id === track.id ? { ...t, ...fields } : t) }
}

export function reorder(p: Project, index: number, by: number) {
  const tracks = p.tracks.slice()
  const to = index + by
  if (!tracks[index] || !tracks[to] || tracks[index].locked || tracks[to].locked) throw Error('无法移动锁定轨道')
  tracks.splice(to, 0, ...tracks.splice(index, 1))
  return { ...p, tracks }
}

// All clip mutations pass through the same half-open interval check, including cross-track moves.
export function replace(p: Project, t: Track, old: Clip | null, additions: Clip[], target = t): Project {
  if (!p.tracks.includes(t) || !p.tracks.includes(target) || (old && !t.clips.includes(old))) throw Error('时间线已更改，请重试')
  if (t.locked || target.locked) throw Error('请先解锁轨道')
  if (target.kind !== t.kind) throw Error(`只能移到${names[t.kind]}轨道`)
  const increase = additions.length - (old ? 1 : 0)
  if (increase > 0 && p.tracks.reduce((n, a) => n + a.clips.length, 0) + increase > 2000) {
    throw Error('项目最多支持 2,000 个片段')
  }
  const rest = t.clips.filter(c => c.id !== old?.id)
  const clips = [...(target === t ? rest : target.clips), ...additions].sort((a, b) => a.startMs - b.startMs)
  let boundary = 0
  for (const c of clips) {
    if (![c.startMs, c.durationMs, c.inMs].every(Number.isSafeInteger) || c.durationMs < 1 || c.inMs < 0 || c.startMs < 0) throw Error('片段时间无效')
    if (end(c) > MAX_MS) throw Error('项目总时长不能超过 6 小时')
    if (c.startMs < boundary) throw Error('同轨片段不能重叠，请留出空隙或新增轨道')
    boundary = end(c)
  }
  return changeTrack(t === target ? p : changeTrack(p, t, { clips: rest }), target, { clips })
}

export function insert(p: Project, source: Asset | string, at?: number, track?: Track) {
  const text = typeof source === 'string'
  const kind = text ? 'subtitle' : source.kind
  const durationMs = text ? 3000 : kind === 'image' ? 5000 : source.durationMs
  if (!Number.isSafeInteger(durationMs) || durationMs <= 0) throw Error('无法读取素材时长')
  let t = track ?? p.tracks.find(a => a.kind === kind && !a.locked && !a.hidden && (kind !== 'audio' || !a.muted))
  if (!t) {
    const prev = p.tracks
    p = addTrack(p, kind)
    t = p.tracks.find(a => !prev.includes(a))!
  }
  if (t.kind !== kind) throw Error(`请拖到${names[kind]}轨道`)
  const clip = makeClip(source, at ?? trackEnd(t), durationMs)
  return { project: replace(p, t, null, [clip]), clip }
}

export function appendAsset(project: Project, asset: Asset): Project {
  return insert(project, asset).project
}

export function duplicate(p: Project, t: Track, c: Clip) {
  const clip = { ...c, id: uid(), startMs: trackEnd(t) }
  return { project: replace(p, t, null, [clip]), clip }
}

export function split(p: Project, t: Track, c: Clip, ms: number) {
  const left = ms - c.startMs, right = end(c) - ms
  if (Math.min(left, right) < Math.floor(1000 / p.fps)) throw Error('请将播放头置于片段内，左右至少保留一帧')
  const offset = hasSourceTime(t) ? Math.floor(left * c.speed) : 0
  return replace(p, t, c, [
    { ...c, durationMs: left, fadeInMs: Math.min(left, c.fadeInMs), fadeOutMs: 0 },
    { ...c, id: uid(), startMs: ms, durationMs: right, inMs: c.inMs + offset, fadeInMs: 0, fadeOutMs: Math.min(right, c.fadeOutMs) },
  ])
}

export function retime(c: Clip, speed: number) {
  if (!Number.isFinite(speed) || speed < 0.25 || speed > 4) throw Error('速度应在 0.25–4 倍之间')
  const ratio = c.speed / speed
  return { ...c, speed, durationMs: Math.floor(c.durationMs * ratio),
    fadeInMs: Math.floor(c.fadeInMs * ratio), fadeOutMs: Math.floor(c.fadeOutMs * ratio) }
}

export function trim(c: Clip, side: 'left' | 'right', ms: number, fps: number, sourceMs?: number) {
  const min = Math.min(c.durationMs, Math.floor(1000 / fps))
  const available = sourceMs == null ? MAX_MS : Math.floor((sourceMs - c.inMs) / c.speed)
  const startMs = side === 'left' ? clamp(ms, sourceMs == null ? 0 : Math.max(0, c.startMs - Math.floor(c.inMs / c.speed)), end(c) - min) : c.startMs
  const inMs = sourceMs == null ? c.inMs : c.inMs + Math.floor((startMs - c.startMs) * c.speed)
  const durationMs = side === 'left' ? end(c) - startMs : clamp(ms - startMs, min, Math.min(available, MAX_MS - startMs))
  const fadeInMs = Math.min(c.fadeInMs, durationMs)
  return { ...c, startMs, durationMs, inMs, fadeInMs, fadeOutMs: Math.min(c.fadeOutMs, durationMs - fadeInMs) }
}

export function snapTime(ms: number, anchors: number[], tolerance: number, width = 0) {
  let result = ms, best = tolerance
  for (const anchor of anchors) {
    for (const start of [anchor, anchor - width]) {
      const distance = Math.abs(start - ms)
      if (start >= 0 && distance < best) { best = distance; result = start }
    }
  }
  return Math.max(0, Math.round(result))
}

function makeClip(source: Asset | string, startMs: number, durationMs: number): Clip {
  return {
    id: uid(), ...(typeof source === 'string' ? { text: source } : { assetId: source.id }),
    startMs, durationMs, inMs: 0, speed: 1, volume: 1, opacity: 1,
    scale: 1, x: 0, y: 0, rotation: 0, fadeInMs: 0, fadeOutMs: 0, ...neutral,
  }
}

function parseTime(value: string, index: number) {
  const match = /^(\d{2}):([0-5]\d):([0-5]\d)[,.](\d{3})$/.exec(value)
  if (!match) throw Error('第 ' + index + ' 条字幕时间格式无效')
  const [, h, m, s, ms] = match.map(Number)
  return ((h * 60 + m) * 60 + s) * 1000 + ms
}

export function importSrt(project: Project, source: string) {
  const next = addTrack(project, 'subtitle')
  const track = next.tracks.find(t => !project.tracks.includes(t))!
  const blocks = source.trim().replace(/\r\n?/g, '\n').split(/\n[ \t]*\n+/, 2001)
  if (blocks.length > 2000) throw Error('项目最多支持 2,000 个片段')
  const clips = blocks.map((block, i) => {
    const lines = block.trim().split('\n')
    if (/^\d+$/.test(lines[0].trim())) lines.shift()
    const times = lines.shift()?.trim().split(/\s*-->\s*/)
    const text = lines.join('\n').trim()
    if (times?.length !== 2 || !text || text.length > 500 || text.includes('\0') || /^\d\d:\d\d:\d\d[,.]\d{3}\s*-->/m.test(text)) {
      throw Error('第 ' + (i + 1) + ' 条字幕无效，请检查格式和文字长度（1–500 字符）')
    }
    const start = parseTime(times[0], i + 1)
    return makeClip(text, start, parseTime(times[1], i + 1) - start)
  })
  const result = replace(next, track, null, clips)
  return { project: result, clip: result.tracks.find(t => t.id === track.id)!.clips[0] }
}

function srtTime(ms: number) {
  return timecode(ms, 1).slice(0, 8) + ',' + String(ms % 1000).padStart(3, '0')
}

export function exportSrt(tracks: Track[]) {
  const clips = tracks.flatMap(t => t.kind === 'subtitle' && !t.hidden ? t.clips : [])
  if (!clips.length) throw Error('没有可导出的可见字幕')
  return clips.sort((a, b) => a.startMs - b.startMs).map((c, i) => [
    i + 1, srtTime(c.startMs) + ' --> ' + srtTime(end(c)),
    c.text!.trim().replace(/\r?\n(?:[ \t]*\r?\n)*/g, '\r\n'), '',
  ].join('\r\n')).join('\r\n')
}
