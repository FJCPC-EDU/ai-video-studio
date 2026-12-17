import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, Copy, Eye, EyeOff, ListPlus, Lock, Magnet, Maximize, Minus, MoreHorizontal, PanelLeft, PanelRight, Plus, Redo2, Scissors, Trash2, Undo2, Unlock, Volume2, VolumeX } from 'lucide-react'
import type { Asset, Clip, Project, Track } from '../model'
import { mediaUrl } from '../api'
import { addTrack, changeTrack, clamp, end, hasSourceTime, names, reorder, replace, snapTime, timecode, trim } from './edit'

interface Props {
  project: Project; assets: Map<string, Asset>; timeMs: number; length: number; selected?: Clip
  seek: (ms: number) => void; choose: (c?: Clip) => void; commit: (p: Project) => void
  attempt: (f: () => void) => void; add: (a: Asset, ms?: number, t?: Track) => void
  left: boolean; right: boolean; toggleLeft: () => void; toggleRight: () => void
  undo: (redo?: boolean) => void; canUndo: boolean; canRedo: boolean; editable: boolean; canSplit: boolean
  action: (kind: 'split'|'delete'|'duplicate') => void
}
const RULER = 36
const heights = { subtitle: 42, audio: 56, video: 73, image: 65 }
const labels = { subtitle: 'T', audio: 'A', video: 'V', image: 'I' }
type Drag = { id: number; start: number; track: Track; clip: Clip; side: 'left'|'right'|'move'; next?: Clip; target?: Track }

export default function Timeline({ project, assets, timeMs, length, selected, seek, choose, commit, attempt, add, left, right, toggleLeft, toggleRight, undo, canUndo, canRedo, editable, canSplit, action }: Props) {
  const { tracks, fps } = project
  const scroller = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const drag = useRef<Drag | null>(null)
  const [ghost, setGhost] = useState<{ clip: Clip; track: Track }>()
  const [view, setView] = useState({ width: 0, height: 0, x: 0, y: 0 })
  const [snap, setSnap] = useState(true)
  const [zoom, setZoom] = useState(35)
  const [menu, setMenu] = useState<Track>()
  const [dark, setDark] = useState(document.documentElement.dataset.theme !== 'light')
  const [thumbVersion, refresh] = useState(0)
  const thumbs = useRef(new Map<string, HTMLImageElement>())
  const px = zoom / 1000
  const pos = timeMs * px - view.x
  const totalHeight = tracks.reduce((h, t) => h + heights[t.kind], RULER)
  const rows = useMemo(() => {
    let y = RULER
    const counts = { subtitle: 0, audio: 0, video: 0, image: 0 }
    return tracks.map(t => {
      const h = heights[t.kind], top = y
      y += h
      const n = ++counts[t.kind]
      return { t, top, h, label: labels[t.kind] + n, color: t.kind === 'audio' ? n % 2 ? '#19534f' : '#293762' : t.kind === 'subtitle' ? '#503966' : t.kind === 'image' ? '#4c416b' : '#333b59' }
    })
  }, [tracks])
  function measure() {
    const el = scroller.current!
    setView({ width: el.clientWidth, height: el.clientHeight, x: el.scrollLeft, y: el.scrollTop })
  }
  useLayoutEffect(() => {
    const el = scroller.current!
    const resize = new ResizeObserver(measure)
    resize.observe(el)
    const theme = new MutationObserver(() => setDark(document.documentElement.dataset.theme !== 'light'))
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => { resize.disconnect(); theme.disconnect() }
  }, [])
  useLayoutEffect(() => {
    const el = scroller.current!
    if (el.clientWidth && (el.scrollLeft > timeMs * px || el.scrollLeft + el.clientWidth < timeMs * px + 2)) {
      el.scrollLeft = timeMs * px - el.clientWidth * .22
    }
  }, [timeMs, px])
  useEffect(() => {
    const cache = thumbs.current
    const needed = new Set<string>()
    for (const { t, top, h } of rows) {
      if (t.kind === 'audio' || t.kind === 'subtitle' || top + h < view.y || top > view.y + view.height) continue
      for (const c of t.clips) {
        if (!c.assetId || end(c) * px < view.x || c.startMs * px > view.x + view.width) continue
        const a = assets.get(c.assetId)
        if (!a?.thumb) continue
        needed.add(a.id)
        if (cache.has(a.id)) continue
        const img = new Image()
        cache.set(a.id, img)
        img.onload = () => refresh(n => n + 1)
        img.src = mediaUrl(a, 'thumb')
      }
    }
    for (const [key, image] of cache) if (!needed.has(key)) { image.onload = null; cache.delete(key) }
  }, [assets, rows, view, px])
  useEffect(() => () => {
    for (const img of thumbs.current.values()) img.onload = null
    thumbs.current.clear()
  }, [])

  useLayoutEffect(() => {
    const el = canvas.current!, ctx = el.getContext('2d')
    if (!ctx || !view.width || !view.height) return
    const ratio = window.devicePixelRatio || 1
    const { width: w, height: h } = view
    if (el.width !== Math.ceil(w * ratio)) el.width = Math.ceil(w * ratio)
    if (el.height !== Math.ceil(h * ratio)) el.height = Math.ceil(h * ratio)
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
    ctx.clearRect(0, 0, w, h)
    ctx.save()
    ctx.font = '11px ui-monospace, Consolas, monospace'
    const tick = [100, 200, 500, 1000, 2000, 4000, 10000, 20000, 30000, 60000, 120000, 300000, 600000, 1200000, 3600000].find(s => s * px >= 85) ?? 3600000
    for (let ms = Math.floor(view.x / px / tick) * tick; ms * px <= w + view.x; ms += tick) {
      const x = Math.floor(ms * px - view.x)
      ctx.fillStyle = dark ? '#ffffff0b' : '#11182d0d'
      ctx.fillRect(x, RULER, 1, h)
      ctx.fillStyle = dark ? '#aeb0c7' : '#67667d'
      ctx.fillText(timecode(ms, fps).slice(ms >= 3600000 ? 0 : 3, tick < 1000 ? 11 : 8), x + 4, 16)
      ctx.fillStyle = dark ? '#65657a' : '#a2a1b6'
      for (let i = 0; i < 10; i++) ctx.fillRect(x + Math.round(tick * px * i / 10), RULER, 1, i ? -5 : -13)
    }
    ctx.beginPath(); ctx.rect(0, RULER, w, h); ctx.clip()
    ctx.font = '11px system-ui, sans-serif'
    for (const { t, top, h: rowHeight, color, label } of rows) {
      const y = top - view.y + 4, height = rowHeight - 8
      if (y + height < RULER || y > h) continue
      ctx.fillStyle = dark ? '#ffffff0c' : '#11182d11'
      ctx.fillRect(0, y - 4, w, 1)
      for (const c of t.clips) {
        const x = c.startMs * px - view.x, width = Math.max(2, c.durationMs * px - 2)
        if (x + width < 0 || x > w) continue
        const a = c.assetId ? assets.get(c.assetId) : undefined
        const active = selected?.id === c.id
        ctx.save()
        ctx.globalAlpha = t.hidden || (t.kind === 'audio' && t.muted) ? .45 : 1
        ctx.beginPath(); ctx.roundRect(x, y, width, height, 5); ctx.clip()
        ctx.fillStyle = active ? '#62539d' : color; ctx.fill()
        ctx.fillStyle = '#f0edff'
        ctx.fillText(`${labels[t.kind]}   ${c.text ?? a?.name ?? '素材缺失'}`, Math.max(0, x) + 9, y + (t.kind === 'subtitle' ? 21 : 15))
        const img = a && thumbs.current.get(a.id)
        if (img?.naturalWidth) {
          const ih = height - 21, iw = 72
          const aspect = Math.max(iw / img.naturalWidth, ih / img.naturalHeight)
          for (let at = x + Math.max(0, Math.floor(-x / iw)) * iw; at < Math.min(w, x + width); at += iw) {
            ctx.drawImage(img, (img.naturalWidth - iw / aspect) / 2, (img.naturalHeight - ih / aspect) / 2, iw / aspect, ih / aspect, at, y + 21, iw, ih)
          }
        }
        if (t.kind === 'audio' && a?.waveform.length && a.durationMs) {
          const center = y + 19 + (height - 19) / 2
          ctx.fillStyle = label.endsWith('1') ? '#6ed4b4' : '#93b8ff'
          for (let i = Math.max(0, Math.floor(-x)); i < Math.min(width, w - x); i += 2) {
            const sample = Math.floor((c.inMs + i / px * c.speed) / a.durationMs * a.waveform.length)
            const level = clamp((a.waveform[sample] || 0) * c.volume, 0, 1) * (height - 19) / 2
            ctx.fillRect(x + i, center - level, 1.5, 1 + level * 2)
          }
        }
        if (active) {
          ctx.strokeStyle = ctx.fillStyle = '#c0a7ff'; ctx.lineWidth = 3; ctx.stroke()
          for (const edge of [x, x + width - 6]) ctx.fillRect(edge, y, 6, height)
        }
        ctx.restore()
      }
      if (ghost?.track === t) {
        ctx.fillStyle = '#b9a7ff99'; ctx.fillRect(ghost.clip.startMs * px - view.x, y, ghost.clip.durationMs * px, height)
      }
    }
    ctx.restore()
  }, [fps, view, dark, rows, selected, assets, px, thumbVersion, ghost])

  function hit(e: { clientX: number; clientY: number }) {
    const rect = canvas.current!.getBoundingClientRect()
    const y = e.clientY - rect.top
    const ms = Math.round((e.clientX - rect.left + view.x) / px)
    const t = y >= RULER ? rows.find(r => r.top <= y + view.y && y + view.y < r.top + r.h)?.t : undefined
    const c = t?.clips.find(v => v.startMs <= ms && end(v) > ms)
    const edge = c && Math.min(7 / px, c.durationMs / 4)
    const side = c && edge && ms - c.startMs < edge ? 'left' : c && edge && end(c) - ms < edge ? 'right' : 'move'
    return { ms, t, c, side } as const
  }
  function snapped(ms: number, exclude?: Clip, width?: number) {
    if (!snap) return Math.max(ms, 0)
    const anchors = [0, timeMs]
    for (const t of tracks) for (const c of t.clips) if (c !== exclude) anchors.push(c.startMs, end(c))
    return snapTime(ms, anchors, 7 / px, width)
  }
  function patch(t: Track, fields: Partial<Track>) { commit(changeTrack(project, t, fields)) }
  function closeMenu() { setMenu(undefined) }
  return <section className="ed-timeline" aria-label="时间线">
    <div className="ed-tools">
      <b>时间线</b>
      <button title="折叠或展开素材" aria-pressed={left} onClick={toggleLeft}><PanelLeft/></button>
      <button title="折叠或展开属性" aria-pressed={right} onClick={toggleRight}><PanelRight/></button><i/>
      <button title="撤销 Ctrl/⌘ Z" disabled={!canUndo} onClick={() => undo()}><Undo2/></button>
      <button title="重做 Ctrl/⌘ Shift Z" disabled={!canRedo} onClick={() => undo(true)}><Redo2/></button><i/>
      <button title="在播放头分割 Ctrl/⌘ B" disabled={!canSplit} onClick={() => action('split')}><Scissors/></button>
      <button title="删除片段 Delete" disabled={!editable} onClick={() => action('delete')}><Trash2/></button>
      <button title="复制到本轨末尾" disabled={!editable} onClick={() => action('duplicate')}><Copy/></button><i/>
      <button title="吸附到播放头和片段边界" aria-pressed={snap} onClick={() => setSnap(!snap)}><Magnet/>吸附</button>
      <span/>
      <button title="适应时间线" disabled={!length} onClick={() => setZoom(clamp((view.width - 20) * 1000 / length, .01, 800))}><Maximize/></button><i/>
      <button title="缩小" disabled={zoom <= .01} onClick={() => setZoom(Math.max(.01, zoom / 1.5))}><Minus/></button>
      <input type="range" aria-label="时间线缩放" min={-6.65} max={9.65} step={.01} value={Math.log2(zoom)} onChange={e => setZoom(clamp(2 ** e.target.valueAsNumber, .01, 800))}/>
      <button title="放大" disabled={zoom >= 800} onClick={() => setZoom(Math.min(800, zoom * 1.5))}><Plus/></button>
    </div>
    <div className="ed-lanes">
      <div className="ed-labels" onWheel={e => { if (scroller.current) scroller.current.scrollTop += e.deltaY }}>
        <label className="ed-new"><ListPlus/>添加轨道<select aria-label="添加轨道" value="" onChange={e => attempt(() => commit(addTrack(project, e.target.value as Track['kind'])))}><option value="" disabled>添加轨道</option>{Object.entries(names).map(([key, value]) => <option key={key} value={key}>{value}</option>)}</select></label>
        <div style={{ transform: `translateY(${-view.y}px)` }}>{rows.map(({ t, h, label }) => <div key={t.id} className="ed-label" style={{ height: h }}>
          <small>{label}</small><span title={t.name}>{t.name}</span>
          {t.kind !== 'audio' && <button title={t.hidden ? '显示轨道' : '隐藏轨道'} onClick={() => patch(t, { hidden: !t.hidden })}>{t.hidden ? <EyeOff/> : <Eye/>}</button>}
          {hasSourceTime(t) && <button title={t.muted ? '解除静音' : '静音'} onClick={() => patch(t, { muted: !t.muted })}>{t.muted ? <VolumeX/> : <Volume2/>}</button>}
          <button title={t.locked ? '解锁轨道' : '锁定轨道'} aria-pressed={t.locked} onClick={() => patch(t, { locked: !t.locked })}>{t.locked ? <Lock/> : <Unlock/>}</button>
          <button title="轨道操作" onClick={() => setMenu(t)}><MoreHorizontal/></button>
        </div>)}</div>
      </div>
      {menu && <div className="ed-menu" onKeyDown={e => { if (e.key === 'Escape') closeMenu() }} onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) closeMenu() }}>
        <button autoFocus onClick={closeMenu}>{menu.name} · 关闭</button>
        {[-1, 1].map(by => <button key={by} disabled={menu.locked || !tracks[tracks.indexOf(menu) + by]} onClick={() => { attempt(() => commit(reorder(project, tracks.indexOf(menu), by))); closeMenu() }}>{by < 0 ? <ArrowUp/> : <ArrowDown/>}{by < 0 ? '上移' : '下移'}</button>)}
        <button disabled={menu.locked || tracks.length <= 1} title={tracks.length <= 1 ? '工程至少保留一条轨道' : '删除轨道'} onClick={() => {
          if (!menu.clips.length || window.confirm(`删除此轨道及其中的 ${menu.clips.length} 个片段？`)) commit({ ...project, tracks: tracks.filter(t => t.id !== menu.id) })
          closeMenu()
        }}><Trash2/>删除轨道</button>
      </div>}
      <div className="ed-scroll" ref={scroller} onScroll={measure}>
        <div style={{ width: Math.max(view.width, length * px + 100), height: Math.max(totalHeight, view.height) }}>
          <canvas ref={canvas} style={{ width: view.width, height: view.height }} aria-label="多轨时间线，拖动片段移动，拖动边缘裁剪" tabIndex={0}
            onDragOver={e => { if (e.dataTransfer.types.includes('application/x-studio-asset')) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy' } }}
            onDrop={e => {
              const a = assets.get(e.dataTransfer.getData('application/x-studio-asset'))
              if (!a) return
              e.preventDefault(); e.stopPropagation()
              const { ms, t } = hit(e)
              add(a, snapped(ms, undefined, a.kind === 'image' ? 5000 : a.durationMs), t)
            }}
            onPointerDown={e => {
              if (e.button !== 0 || !e.isPrimary) return
              e.currentTarget.setPointerCapture(e.pointerId)
              const { ms, t, c, side } = hit(e)
              if (c && t) {
                choose(c)
                if (!t.locked) drag.current = { id: e.pointerId, start: ms, track: t, clip: c, side }
              }
              seek(ms)
            }}
            onPointerMove={e => {
              const { ms, t, c, side } = hit(e)
              if (!e.currentTarget.hasPointerCapture(e.pointerId)) { e.currentTarget.style.cursor = !c ? 'crosshair' : t?.locked ? 'default' : side === 'move' ? 'grab' : 'ew-resize'; return }
              const d = drag.current
              if (!d) { seek(ms); return }
              if (d.id !== e.pointerId || (!d.next && t === d.track && Math.abs(ms - d.start) * px < 3)) return
              const source = d.clip.assetId ? assets.get(d.clip.assetId) : undefined
              if (hasSourceTime(d.track) && !source) return
              d.target = d.side === 'move' && t ? t : d.track
              d.next = d.side === 'move' ? { ...d.clip, startMs: snapped(d.clip.startMs + ms - d.start, d.clip, d.clip.durationMs) }
                : trim(d.clip, d.side, snapped(ms, d.clip), fps, hasSourceTime(d.track) ? source?.durationMs : undefined)
              setGhost({ clip: d.next, track: d.target })
            }}
            onPointerUp={() => {
              const d = drag.current
              drag.current = null; setGhost(undefined)
              if (!d?.next || !d.target) return
              const next = d.next
              attempt(() => { commit(replace(project, d.track, d.clip, [next], d.target)); seek(next.startMs) })
            }} onLostPointerCapture={() => { drag.current = null; setGhost(undefined) }}/>
        </div>
      </div>
      {!length && <div className="ed-empty">将素材拖到这里，或点击左侧素材加入时间线</div>}
      {pos >= 0 && pos < view.width && <div className="ed-head" style={{ transform: `translateX(${pos}px)` }}><time style={{ left: clamp(pos, 42, view.width - 42) - pos }}>{timecode(timeMs, fps)}</time></div>}
    </div>
  </section>
}
