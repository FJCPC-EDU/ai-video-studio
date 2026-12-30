import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { CheckCircle2, ChevronRight, Folder, Image as ImageIcon, Music2, Plus, Search, Sparkles, Type, Video, X } from 'lucide-react'
import type { Asset, Clip, EditorProps, Project, Track } from '../model'
import { mediaUrl } from '../api'
import Preview from '../preview/Preview'
import { clamp, duplicate, duration, end, exportSrt, importSrt, insert, names, neutral, replace, split, timecode } from './edit'
import Timeline from './Timeline'
import Inspector from './Inspector'
import './editor.css'

const tabs = [['素材', Folder], ['音频', Music2], ['文字', Type], ['特效', Sparkles]] as const
const looks = {
  原色: neutral,
  胶片: { brightness: 5, contrast: 18, saturation: -18, temperature: 14 },
  暖阳: { brightness: 8, contrast: 10, saturation: 16, temperature: 34 },
  极夜: { brightness: -12, contrast: 20, saturation: -8, temperature: -36 },
  黑白: { ...neutral, contrast: 12, saturation: -100 },
  柔光: { ...neutral, brightness: 14, contrast: -20 },
}
const Bin = memo(function Bin({ assets, onLibrary, onImport, active, add, readSrt, downloadSrt, apply, canGrade }: Pick<EditorProps, 'assets'|'onLibrary'|'onImport'> & {
  readSrt: (file: File) => void; downloadSrt: () => void; active?: string; add: (source: Asset | string) => void; apply: (fields: Partial<Clip>) => void; canGrade: boolean
}) {
  const [tab, setTab] = useState(0)
  const [search, setSearch] = useState<string | null>(null)
  const [text, setText] = useState('')
  const [limit, setLimit] = useState(32)
  const file = useRef<HTMLInputElement>(null)
  const visible = useMemo(() => {
    if (tab > 1) return []
    const query = search?.trim().toLowerCase()
    return assets.filter(a => (a.kind === 'audio') === (tab === 1) && (!query || [a.name, ...a.tags].join(' ').toLowerCase().includes(query)))
  }, [assets, tab, search])
  return <aside className="ed-bin">
    <div className="ed-tabs">{tabs.map(([title, Icon], i) => <button key={title} aria-pressed={tab === i} onClick={() => { setTab(i); setSearch(null); setLimit(32) }}><Icon/>{title}</button>)}</div>
    {tab === 2 ? <div className="ed-block"><b>手动字幕</b><textarea placeholder="输入字幕内容" aria-label="字幕内容" maxLength={500} value={text} onChange={e => setText(e.target.value)}/><button className="ed-add" disabled={!text.trim()} onClick={() => add(text.trim())}><Plus/>在播放头添加字幕</button>
      <p>导入 UTF-8 字幕到新轨道，导出所有可见字幕。</p>
      <input hidden type="file" accept=".srt" aria-label="选择 SRT 文件" ref={file} onChange={e => {
        const selected = e.target.files?.[0]
        e.target.value = ''
        if (selected) readSrt(selected)
      }}/>
      <button className="ed-add" onClick={() => file.current?.click()}>导入 SRT</button>{' '}
      <button className="ed-add" onClick={downloadSrt}>导出 SRT</button>
    </div>
    : tab === 3 ? <div className="ed-block"><b>调色预设</b>{!canGrade && <p>请先选择可编辑的视频或图片片段</p>}<div className="ed-cards">{Object.entries(looks).map(([name, fields]) => <button className="ed-add" key={name} disabled={!canGrade} onClick={() => apply(fields)}>{name}</button>)}</div></div>
    : <>
      <div className="ed-bin-title">{search === null ? <><b>{tab ? '项目音频' : '项目素材'}</b><small>{visible.length}</small><span/><button title="搜索素材" aria-label="搜索素材" onClick={() => setSearch('')}><Search/></button></> : <><input autoFocus aria-label="搜索素材" placeholder="按名称或标签搜索" value={search} onChange={e => setSearch(e.target.value)}/><button aria-label="关闭搜索" onClick={() => setSearch(null)}><X/></button></>}
        <button className="ed-add" onClick={onImport}><Plus/>导入</button>
      </div>
      <div className="ed-assets">
        {!visible.length && <p>{search ? '没有匹配的素材' : '导入素材后，点击或拖动到时间线'}</p>}
        <div className="ed-cards">{visible.slice(0, limit).map(a => {
          const Icon = a.kind === 'image' ? ImageIcon : a.kind === 'audio' ? Music2 : Video
          return <button key={a.id} title={`${a.name} · 点击加入时间线`} aria-label={`添加${names[a.kind]} ${a.name} 到时间线`} className="ed-card" data-active={a.id === active} draggable onDragStart={e => { e.dataTransfer.effectAllowed = 'copy'; e.dataTransfer.setData('application/x-studio-asset', a.id) }} onClick={() => add(a)}>
            <span className="ed-thumb">{a.thumb ? <img loading="lazy" draggable={false} src={mediaUrl(a, 'thumb')} alt=""/> : <Icon/>}{['chat', 'generate', 'skill'].includes(a.source) && <small>✦ AI</small>}{a.durationMs > 0 && <time>{timecode(a.durationMs, 1).slice(a.durationMs >= 3600000 ? 0 : 3, 8)}</time>}</span>
            <span className="ed-caption"><Icon/><span>{a.name}</span>{active === a.id && <CheckCircle2/>}</span>
          </button>
        })}</div>
        {visible.length > limit && <button className="ed-more" onClick={() => setLimit(n => n + 32)}>加载更多</button>}
      </div>
      <button className="ed-more" onClick={onLibrary}>查看全部素材<ChevronRight/></button>
    </>}
  </aside>
})

export default function Editor(props: EditorProps) {
  return <Workspace key={props.project.id} {...props}/>
}

function Workspace({ project, assets, onChange, onImport, onLibrary, onSelect, notify }: EditorProps) {
  const [playing, setPlaying] = useState(false)
  const [time, setTime] = useState(0)
  const [selected, setSelected] = useState<string>()
  const [bins, setBins] = useState<number[][]>([])
  const [left, setLeft] = useState(() => window.innerWidth >= 900)
  const [right, setRight] = useState(() => window.innerWidth >= 1050)
  const [height, setHeight] = useState(37)
  const root = useRef<HTMLDivElement>(null)
  const { tracks, fps } = project
  const length = useMemo(() => duration(project), [project])
  const timeMs = clamp(Math.round(time), 0, length)
  const lookup = useMemo(() => new Map(assets.map(a => [a.id, a])), [assets])
  const track = useMemo(() => selected && tracks.find(t => t.clips.some(c => c.id === selected)) || undefined, [tracks, selected])
  const clip = useMemo(() => track?.clips.find(c => c.id === selected), [track, selected])
  const asset = clip?.assetId ? lookup.get(clip.assetId) : undefined
  const editable = !!clip && !track?.locked
  useEffect(() => { if (time > length) { setTime(length); setPlaying(false) } }, [time, length])
  const lastSelection = useRef<string>()
  useEffect(() => {
    if (lastSelection.current === clip?.id) return
    lastSelection.current = clip?.id
    onSelect(clip?.assetId ?? null)
  }, [clip, onSelect])
  useEffect(() => {
    const small = window.matchMedia('(max-width: 899px)')
    const collapse = () => { if (small.matches) { setLeft(false); setRight(false) } }
    small.addEventListener('change', collapse)
    return () => small.removeEventListener('change', collapse)
  }, [])

  // Structural sharing: only the touched track and its changed clips are replaced.
  const history = useRef({ past: [] as Track[][], future: [] as Track[][], current: tracks, group: '' }).current
  useLayoutEffect(() => {
    if (history.current === tracks) return
    history.past = []; history.future = []; history.group = ''; history.current = tracks
  }, [history, tracks])
  function commit(next: Project, group = '') {
    if (next.tracks === tracks) return
    if (!group || group !== history.group) {
      history.past.push(tracks)
      if (history.past.length > 80) history.past.shift()
    }
    history.group = group; history.future = []; history.current = next.tracks
    setPlaying(false); onChange(next)
  }
  function undo(redo = false) {
    const prev = (redo ? history.future : history.past).pop()
    if (!prev) return
    ;(redo ? history.past : history.future).push(tracks)
    history.group = ''; history.current = prev
    setPlaying(false); onChange({ ...project, tracks: prev })
  }
  function attempt(fn: () => void) {
    try { fn() } catch (e) { notify(e instanceof Error ? e.message : String(e)) }
  }
  function seek(ms: number) { setPlaying(false); setTime(clamp(Math.round(ms), 0, length)) }
  function choose(c?: Clip) { history.group = ''; setSelected(c?.id) }
  function added(result: ReturnType<typeof insert>) {
    commit(result.project); choose(result.clip); setTime(result.clip.startMs)
    if (window.innerWidth < 900) setLeft(false)
  }
  function add(source: Asset | string, ms?: number, target?: Track) {
    attempt(() => added(insert(project, source, ms ?? (typeof source === 'string' ? timeMs : undefined), target)))
  }
  async function readSrt(file: File) {
    if (file.size > 4 * 1024 * 1024) return notify('SRT 文件不能超过 4 MB')
    let source: string
    try { source = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()) }
    catch { return notify('读取失败，请选择 UTF-8 编码的 SRT 文件') }
    if (!root.current || history.current !== tracks) return notify('时间线已更改，请重新导入')
    attempt(() => added(importSrt(project, source)))
  }
  function downloadSrt() {
    attempt(() => {
      const link = document.createElement('a')
      link.download = project.name + '.srt'
      link.href = URL.createObjectURL(new Blob([exportSrt(tracks)], { type: 'application/x-subrip;charset=utf-8' }))
      link.click()
      setTimeout(() => URL.revokeObjectURL(link.href), 1000)
    })
  }
  function update(fields: Partial<Clip>, group?: string) {
    if (clip && track) attempt(() => commit(replace(project, track, clip, [{ ...clip, ...fields }]), group))
  }
  function action(kind: 'split' | 'delete' | 'duplicate') {
    if (!track || !clip || !editable) return
    attempt(() => {
      if (kind === 'split') commit(split(project, track, clip, timeMs))
      if (kind === 'delete') { commit(replace(project, track, clip, [])); choose() }
      if (kind === 'duplicate') added(duplicate(project, track, clip))
    })
  }
  function keydown(e: KeyboardEvent) {
    if (e.defaultPrevented || e.isComposing || e.altKey || !(e.target instanceof HTMLElement)) return
    if (e.target.closest('input,textarea,select,[contenteditable]:not([contenteditable=false]),[role=textbox],[role=dialog]') || document.querySelector('dialog[open],[aria-modal=true]')) return
    if (!root.current?.contains(e.target) && e.target !== document.body) return
    if (e.ctrlKey || e.metaKey) {
      if (e.code === 'KeyZ' || e.code === 'KeyY') undo(e.shiftKey || e.code === 'KeyY')
      else if (e.code === 'KeyB') action('split')
      else return
    } else if (e.code === 'Space') {
      if (!length || e.repeat) return
      if (!playing && timeMs >= length) setTime(0)
      setPlaying(!playing)
    } else if (e.key === 'Delete' || e.key === 'Backspace') action('delete')
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') seek(timeMs + (e.key === 'ArrowRight' ? 1 : -1) * 1000 / fps)
    else if (e.key === 'Home' || e.key === 'End') seek(e.key === 'Home' ? 0 : length)
    else if (e.key === 'Escape') choose()
    else return
    e.preventDefault()
  }
  const keys = useRef(keydown)
  const bin = useRef({ add, update, readSrt, downloadSrt })
  useLayoutEffect(() => { keys.current = keydown; bin.current = { add, update, readSrt, downloadSrt } })
  const binActions = useMemo(() => ({
    add: (source: Asset | string) => bin.current.add(source),
    readSrt: (file: File) => bin.current.readSrt(file),
    downloadSrt: () => bin.current.downloadSrt(),
    apply: (fields: Partial<Clip>) => bin.current.update(fields),
  }), [])
  useEffect(() => {
    const listener = (e: KeyboardEvent) => keys.current(e)
    window.addEventListener('keydown', listener)
    return () => window.removeEventListener('keydown', listener)
  }, [])
  return <div ref={root} className="ed-root" style={{gridTemplateRows: `minmax(0,1fr) minmax(130px,${height}%)`}}>
    <div className="ed-upper">
      {left && <Bin assets={assets} onImport={onImport} onLibrary={onLibrary} active={clip?.assetId} {...binActions} canGrade={editable && (track?.kind === 'video' || track?.kind === 'image')}/>}
      <div className="ed-preview"><Preview project={project} assets={assets} timeMs={timeMs} playing={playing} onSeek={setTime} onPlay={setPlaying} onHistogram={setBins} notify={notify}/></div>
      {right && <Inspector key={clip?.id ?? ''} project={project} clip={clip} track={track} asset={asset} bins={bins} update={update} finish={() => { history.group = '' }} notify={notify}/>}
    </div>
    <div className="ed-bottom">
      <div className="ed-splitter" title="拖动调整时间线高度" onPointerDown={e => e.currentTarget.setPointerCapture(e.pointerId)} onPointerMove={e => {
        if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
        const rect = root.current!.getBoundingClientRect()
        setHeight(clamp((rect.bottom - e.clientY) / rect.height * 100, 20, 72))
      }}/>
      <Timeline project={project} assets={lookup} timeMs={timeMs} length={length} selected={clip} seek={seek} choose={choose} commit={commit} add={add} attempt={attempt}
        left={left} right={right} toggleLeft={() => { setLeft(!left); if (window.innerWidth < 900) setRight(false) }} toggleRight={() => { setRight(!right); if (window.innerWidth < 900) setLeft(false) }}
        undo={undo} canUndo={!!history.past.length} canRedo={!!history.future.length} editable={editable} canSplit={!!clip && editable && clip.startMs < timeMs && timeMs < end(clip)} action={action}/>
    </div>
  </div>
}
