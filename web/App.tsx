import { Component, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { ArrowDownToLine, Check, ChevronDown, CircleAlert, FolderOpen, LoaderCircle, Moon, Plus, Settings2, Sparkles, Sun, Upload, X } from 'lucide-react'
import Editor from './editor/Editor'
import ProjectMenu from './ProjectMenu'
import type { ProjectSummary } from './ProjectMenu'
import { api, post, mediaUrl } from './api'
import type { Asset, Job, Project } from './model'
import './style.css'

type Mode = 'edit' | 'library' | 'create' | 'tasks'
type SaveState = 'saved' | 'saving' | 'error'
const Generate = lazy(() => import('./ai/Generate'))
const Settings = lazy(() => import('./ai/Settings'))
const Assistant = lazy(() => import('./assistant/Assistant'))
const TaskCenter = lazy(() => import('./TaskCenter'))
const loadingPanel = <p role="status">正在加载…</p>
class LazyPanel extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() {
    return this.state.failed ? <p role="alert">界面加载失败，请检查连接并重新载入工作室。可关闭面板或返回剪辑台继续编辑。</p>
      : <Suspense fallback={loadingPanel}>{this.props.children}</Suspense>
  }
}
type Page<T> = { items: T[]; total: number }
const defaults = { q: '', kind: '', sort: 'newest' }
const pageSize = 48
const newest = (signal?: AbortSignal) => api<Page<Asset>>(`/api/assets?limit=${pageSize}&sort=newest`, { signal })
const projectUrl = (id: string) => `/api/projects/${encodeURIComponent(id)}`
const readLinkedAssets = async (project: Project | null, assets: Asset[]) => {
  const known = new Set(assets.map(asset => asset.id))
  const ids = new Set(project?.tracks.flatMap(track => track.clips.flatMap(clip => clip.assetId ? [clip.assetId] : [])))
  const rows = await Promise.all([...ids].filter(id => !known.has(id))
    .map(id => api<Asset>(`/api/assets/${encodeURIComponent(id)}`).catch(() => null)))
  return rows.filter((item): item is Asset => item !== null)
}
const uid = () => crypto.randomUUID()
const emptyProject = (): Project => ({
  id: uid(), name: '未命名工程', revision: 0, width: 1920, height: 1080, fps: 30,
  tracks: [{ id: uid(), name: '视频 1', kind: 'video', locked: false, muted: false, hidden: false, clips: [] }],
})

export default function App() {
  const [connected, setConnected] = useState(false)
  const [token, setToken] = useState('')
  const [connecting, setConnecting] = useState(false)
  const [error, setError] = useState('')
  const [mode, setMode] = useState<Mode>('edit')
  const [project, setProject] = useState<Project | null>(null)
  const [projects, setProjects] = useState<ProjectSummary[]>([])
  const [projectMenu, setProjectMenu] = useState(false)
  const projectTrigger = useRef<HTMLButtonElement>(null)
  const closeProjectMenu = useCallback(() => setProjectMenu(false), [])
  const latest = useRef<Project | null>(null)
  const projectGeneration = useRef(0)
  const duplicating = useRef(false)
  const [copyPending, setCopyPending] = useState(false)
  const loaded = useRef(false)
  const [dirty, setDirty] = useState(false)
  const dirtyRef = useRef(false)
  const saveInFlight = useRef<Promise<Project>>()
  const [saveState, setSaveState] = useState<SaveState>('saved')
  const [assets, setAssets] = useState<Asset[]>([])
  const [linkedAssets, setLinkedAssets] = useState<Asset[]>([])
  const [firstPage, setFirstPage] = useState<Page<Asset>>({ items: [], total: 0 })
  const [filters, setFilters] = useState(defaults)
  const [results, setResults] = useState<Page<Asset> | null>(null)
  const [offset, setOffset] = useState(0)
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
  const [selected, setSelected] = useState<Asset | null>(null)
  const [jobs, setJobs] = useState<Job[]>([])
  const jobVersion = useRef(0)
  const [assistantOpen, setAssistantOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [exportOpen, setExportOpen] = useState(false)
  const exportPending = useRef(false)
  const [exportBusy, setExportBusy] = useState(false)
  const [theme, setTheme] = useState<'dark' | 'light'>(() => localStorage.getItem('studio-theme') === 'light' ? 'light' : 'dark')
  const input = useRef<HTMLInputElement>(null)
  const saveTimer = useRef<number | undefined>(undefined)

  useEffect(() => { document.documentElement.dataset.theme = theme; localStorage.setItem('studio-theme', theme) }, [theme])
  const notify = useCallback((message: string) => { setError(message); window.setTimeout(() => setError(v => v === message ? '' : v), 5000) }, [])
  const loadData = useCallback(async () => {
    const [ps, a, j] = await Promise.all([
      api<ProjectSummary[]>('/api/project-summaries'),
      newest(),
      api<Job[]>('/api/jobs'),
    ])
    const preferred = localStorage.getItem('studio-project')
    const summary = ps.find(item => item.id === preferred) ?? ps[0]
    const active = summary ? await api<Project>(projectUrl(summary.id)) : null
    const linked = await readLinkedAssets(active, a.items)
    latest.current = active
    if (active) localStorage.setItem('studio-project', active.id); else localStorage.removeItem('studio-project')
    setProjects(ps); setProject(active); dirtyRef.current = false; setDirty(false); setAssets(a.items); setLinkedAssets(linked); setFirstPage(a); setJobs(j); loaded.current = true
  }, [])
  const connect = useCallback(async (secret: string) => {
    setConnecting(true); setError('')
    try {
      await api('/api/session', { method: 'POST', headers: { Authorization: `Bearer ${secret}` } })
      await loadData(); setConnected(true); setToken('')
    } catch (e) { setConnected(false); notify(e instanceof Error ? e.message : '连接失败') }
    finally { setConnecting(false) }
  }, [loadData, notify])

  useEffect(() => {
    const fragment = new URLSearchParams(location.hash.slice(1))
    const bootstrap = fragment.get('token')
    if (bootstrap) {
      history.replaceState(null, '', location.pathname + location.search)
      void connect(bootstrap)
    } else void api<{ok:boolean}>('/api/session').then(async () => { await loadData(); setConnected(true) }).catch(() => {})
  }, [connect, loadData])

  const rememberAssets = useCallback((items: Asset[]) => {
    const ids = new Set(items.map(item => item.id))
    setAssets(old => [...items, ...old.filter(item => !ids.has(item.id))])
  }, [])
  const refresh = useCallback(async (jobs?: Job[], signal?: AbortSignal) => {
    const version = ++jobVersion.current
    try {
      const [a, j] = await Promise.all([newest(signal), jobs ?? api<Job[]>('/api/jobs')])
      if (signal?.aborted) return
      rememberAssets(a.items); setFirstPage(a); setOffset(0)
      if (version === jobVersion.current) setJobs(j)
    } catch (e) { if (!signal?.aborted) notify(e instanceof Error ? e.message : '刷新失败') }
  }, [rememberAssets, notify])
  useEffect(() => {
    const active = jobs.filter(j => j.status === 'queued' || j.status === 'running')
    if (!connected || !active.length) return
    const controller = new AbortController()
    let polling = false
    const timer = window.setInterval(async () => {
      if (polling) return
      polling = true
      const version = ++jobVersion.current
      try {
        const next = await api<Job[]>('/api/jobs', { signal: controller.signal })
        if (version !== jobVersion.current || controller.signal.aborted) return
        if (active.some(job => next.some(j => j.id === job.id && j.status === 'succeeded'))) await refresh(next, controller.signal)
        else setJobs(next)
      } catch (e) { if (!controller.signal.aborted) notify(e instanceof Error ? e.message : '刷新失败') }
      finally { polling = false }
    }, 2000)
    return () => { window.clearInterval(timer); controller.abort() }
  }, [connected, jobs, refresh, notify])

  const filtered = !!(filters.q.trim() || filters.kind || filters.sort !== defaults.sort)
  const library = results ?? firstPage
  function changeFilters(next: typeof defaults) {
    setFilters(next); setOffset(0); setResults(null); setSelected(null)
  }
  useEffect(() => {
    if (mode !== 'library') return
    setFailed(false)
    if (!filtered && !offset) { setResults(null); setLoading(false); return }
    const controller = new AbortController()
    const { signal } = controller
    setLoading(true)
    const timer = window.setTimeout(async () => {
      const params = new URLSearchParams({ ...filters, offset: String(offset), limit: String(pageSize) })
      try {
        const page = await api<Page<Asset>>(`/api/assets?${params}`, { signal })
        if (signal.aborted) return
        rememberAssets(page.items)
        setResults(old => {
          if (!offset) return page
          const items = (old ?? firstPage).items.slice(0, offset)
          const ids = new Set(items.map(a => a.id))
          return { total: page.total, items: [...items, ...page.items.filter(a => !ids.has(a.id))] }
        })
      } catch (e) {
        if (!signal.aborted) { setFailed(true); notify(e instanceof Error ? e.message : '加载素材失败') }
      } finally { if (!signal.aborted) setLoading(false) }
    }, filters.q && !offset ? 220 : 0)
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [mode, filters, filtered, offset, firstPage, rememberAssets, notify])

  const edit = useCallback((next: Project) => { latest.current = next; dirtyRef.current = true; setProject(next); setDirty(true); setSaveState('saving') }, [])
  const saveLatest = useCallback((): Promise<Project> => {
    if (saveInFlight.current) return saveInFlight.current
    window.clearTimeout(saveTimer.current)
    const drain = async () => {
      while (latest.current && dirtyRef.current) {
        const snapshot = latest.current
        const saved = await api<Project>(projectUrl(snapshot.id), { method: 'PUT', body: JSON.stringify(snapshot) })
        const current = latest.current
        if (current?.id !== saved.id) throw Error('工程已切换，请重新导出')
        const revised = { ...current, revision: saved.revision }
        latest.current = revised; setProject(revised)
        setProjects(old => [{ id: saved.id, name: saved.name }, ...old.filter(item => item.id !== saved.id)])
        if (current === snapshot) { dirtyRef.current = false; setDirty(false); setSaveState('saved') }
      }
      if (!latest.current) throw Error('请先选择工程')
      return latest.current
    }
    saveInFlight.current = drain().catch(e => {
      setSaveState('error'); notify(e instanceof Error ? e.message : '工程保存失败'); throw e
    }).finally(() => { saveInFlight.current = undefined })
    return saveInFlight.current
  }, [notify])
  useEffect(() => {
    if (!connected || !loaded.current || !dirty || !project) return
    window.clearTimeout(saveTimer.current)
    saveTimer.current = window.setTimeout(() => { void saveLatest().catch(() => {}) }, 450)
    return () => window.clearTimeout(saveTimer.current)
  }, [project, connected, dirty, saveLatest])

  const activate = useCallback((next: Project, linked: Asset[] = []) => {
    latest.current = next; localStorage.setItem('studio-project', next.id)
    setProject(next); setLinkedAssets(linked); setMode('edit'); setSaveState('saved'); setProjectMenu(false)
  }, [])
  const addToProjectMenu = useCallback(({ id, name }: ProjectSummary) => setProjects(old => [{ id, name }, ...old]), [])
  const create = useCallback(async () => {
    if (dirtyRef.current || saveInFlight.current) { notify('当前工程尚未保存，请稍后新建'); return }
    const generation = ++projectGeneration.current
    const previous = latest.current
    try {
      const saved = await post<Project>('/api/projects', emptyProject())
      addToProjectMenu(saved)
      if (generation === projectGeneration.current && latest.current === previous) activate(saved)
    } catch (e) { notify(e instanceof Error ? e.message : '无法创建工程') }
  }, [activate, addToProjectMenu, notify])
  const openProject = useCallback(async (id: string) => {
    if (dirtyRef.current || saveInFlight.current) { notify('当前工程尚未保存，请稍后切换'); return }
    const generation = ++projectGeneration.current
    const previous = latest.current
    try {
      const next = await api<Project>(projectUrl(id))
      const linked = await readLinkedAssets(next, assets)
      if (generation !== projectGeneration.current) return
      if (latest.current !== previous) { notify('当前工程已修改，请重新选择要打开的工程'); return }
      setProjects(old => old.map(item => item.id === next.id ? { id: next.id, name: next.name } : item))
      activate(next, linked)
    } catch (e) {
      if (generation === projectGeneration.current) notify(e instanceof Error ? e.message : '无法打开工程')
    }
  }, [activate, assets, notify])
  const duplicateProject = useCallback(async () => {
    const source = latest.current
    if (!source || duplicating.current) return
    if (dirtyRef.current || saveInFlight.current) { notify('当前工程尚未保存，请稍后复制'); return }
    duplicating.current = true; setCopyPending(true)
    try {
      const copy = await post<Project>(`${projectUrl(source.id)}/duplicate`, { revision: source.revision })
      addToProjectMenu(copy); notify('已复制工程，可从工程菜单打开副本')
    } catch (e) { notify(e instanceof Error ? e.message : '无法复制工程') }
    finally { duplicating.current = false; setCopyPending(false) }
  }, [addToProjectMenu, notify])
  const importFiles = useCallback(async (files: FileList | File[]) => {
    for (const file of Array.from(files)) {
      const body = new FormData(); body.append('file', file, file.name)
      try { await api<Asset>('/api/assets', { method: 'POST', body }) }
      catch (e) { notify(`${file.name}：${e instanceof Error ? e.message : '导入失败'}`) }
    }
    await refresh()
  }, [notify, refresh])
  const selectAsset = useCallback((asset: Asset | null) => {
    setSelected(asset)
  }, [])
  const editorAssets = useMemo(() => {
    const ids = new Set(assets.map(asset => asset.id))
    return [...assets, ...linkedAssets.filter(asset => !ids.has(asset.id))]
  }, [assets, linkedAssets])
  const submitExport = useCallback(async (width: number, height: number, fps: number, crf: number, hardware: boolean) => {
    if (!latest.current || exportPending.current) return
    exportPending.current = true; setExportBusy(true)
    try {
      const saved = await saveLatest()
      const job = await post<Job>('/api/jobs', { kind: 'export', requestId: uid(), params: { projectId: saved.id, expectedRevision: saved.revision, options: { width, height, fps, codec: 'h264', crf, hardware } } })
      jobVersion.current++
      setJobs(old => [job, ...old]); setExportOpen(false); notify('已加入导出队列')
    } catch (e) { notify(e instanceof Error ? e.message : '无法提交导出') }
    finally { exportPending.current = false; setExportBusy(false) }
  }, [saveLatest, notify])
  const refreshJobs = useCallback(async () => {
    const version = ++jobVersion.current
    const rows = await api<Job[]>('/api/jobs')
    if (version === jobVersion.current) setJobs(rows)
  }, [])
  const taskAction = useCallback(async (job: Job, action: 'cancel' | 'retry') => {
    if (action === 'retry' && job.kind === 'export' && job.params.projectId === latest.current?.id) await saveLatest()
    jobVersion.current++
    const updated = await post<Job>(`/api/jobs/${encodeURIComponent(job.id)}/${action}`, {})
    jobVersion.current++
    setJobs(old => [updated, ...old.filter(item => item.id !== updated.id)].sort((a, b) => b.createdAt - a.createdAt))
  }, [saveLatest])
  useEffect(() => {
    const openSettings = () => setSettingsOpen(true)
    window.addEventListener('open-settings', openSettings)
    return () => window.removeEventListener('open-settings', openSettings)
  }, [])

  if (!connected) return <main className="connect-page">
    <div className="connect-card"><div className="brand-mark"><Sparkles/></div><small>AI VIDEO STUDIO</small><h1>连接你的工作室</h1>
      <p>连接本机核心服务，项目与媒体保留在本地。</p>
      <form onSubmit={e => { e.preventDefault(); void connect(token) }}><label htmlFor="studio-token">连接令牌</label>
        <input id="studio-token" type={['pass', 'word'].join('')} autoComplete="off" value={token} onChange={e => setToken(e.target.value)} placeholder="粘贴 STUDIO_TOKEN" required/>
        <button className="btn primary" disabled={connecting || !token}>{connecting ? <LoaderCircle className="spin"/> : null}连接工作室</button>
      </form>
      {error && <p className="error-text"><CircleAlert/>{error}</p>}
      <span className="muted">桌面版会自动连接；Docker 部署请使用管理员提供的令牌。</span>
    </div>
  </main>

  return <div className="studio-shell">
    <header className="topbar">
      <div className="brand"><span className="brand-mark"><Sparkles/></span><div><b>AI Video Studio</b><small>LOCAL CREATIVE WORKSPACE</small></div></div>
      <nav className="nav-tabs" aria-label="工作区">
        <button aria-pressed={mode === 'edit'} onClick={() => setMode('edit')}>剪辑台</button>
        <button aria-pressed={mode === 'library'} onClick={() => setMode('library')}>素材库</button>
        <button aria-pressed={mode === 'create'} onClick={() => setMode('create')}>AI 创作</button>
      </nav>
      <div className="top-actions"><div className="project-picker"><button ref={projectTrigger} className="project-name" aria-haspopup="dialog" aria-controls={projectMenu ? 'project-menu' : undefined} aria-expanded={projectMenu} onClick={() => setProjectMenu(open => !open)}><FolderOpen/><span>{project?.name ?? '未选择工程'}</span><ChevronDown/></button>
        {projectMenu && <ProjectMenu projects={projects} currentId={project?.id} copyPending={copyPending} trigger={projectTrigger}
          onOpen={id => void openProject(id)} onCreate={() => void create()} onDuplicate={() => void duplicateProject()} onClose={closeProjectMenu}/>}
      </div>
        <button className="icon" title="切换主题" aria-label="切换主题" onClick={() => setTheme(t => t === 'dark' ? 'light' : 'dark')}>{theme === 'dark' ? <Sun/> : <Moon/>}</button>
        <button className="icon" title="模型与渠道设置" aria-label="模型与渠道设置" onClick={() => setSettingsOpen(true)}><Settings2/></button>
        <button className="btn" onClick={() => setAssistantOpen(v => !v)}><Sparkles/>AI 助手</button>
        <button className="btn primary" disabled={!project} onClick={() => setExportOpen(true)}><ArrowDownToLine/>导出</button>
      </div>
    </header>
    <div className="workspace">
      {mode === 'edit' && project && <Editor project={project} assets={editorAssets} onChange={edit} onImport={() => input.current?.click()}
        onLibrary={() => setMode('library')} notify={notify} onSelect={id => void selectAsset(editorAssets.find(a => a.id === id) ?? null)}/>} 
      {mode === 'edit' && !project && <section className="empty-project"><div className="brand-mark"><Plus/></div><h2>开始一个新工程</h2><p>工程、素材和任务会保存在本机。</p><button className="btn primary" onClick={() => void create()}>新建工程</button></section>}
      {mode === 'library' && <section className="library-page">
        <div className="page-heading"><div><small>MEDIA LIBRARY</small><h1>素材库 <span>{library.total}</span></h1></div>
          <div className="row">
            <input className="search" type="search" placeholder="搜索名称或标签" aria-label="搜索素材" value={filters.q} onChange={e => changeFilters({ ...filters, q: e.target.value })}/>
            <button className="btn primary" onClick={() => input.current?.click()}><Upload/>导入素材</button>
          </div>
        </div>
        <div className="row library-filters">
          <select className="btn" aria-label="素材类型" value={filters.kind} onChange={e => changeFilters({ ...filters, kind: e.target.value })}>
            <option value="">全部类型</option><option value="video">视频</option><option value="image">图片</option><option value="audio">音频</option>
          </select>
          <select className="btn" aria-label="素材排序" value={filters.sort} onChange={e => changeFilters({ ...filters, sort: e.target.value })}>
            <option value="newest">最新导入</option><option value="oldest">最早导入</option><option value="name">名称升序</option>
            <option value="size">大小降序</option><option value="duration">时长降序</option>
          </select>
          {filtered && <button className="btn" onClick={() => changeFilters(defaults)}>重置筛选</button>}
        </div>
        {failed ? <button className="btn" onClick={() => setFilters({ ...filters })}>重新加载</button> :
          loading && !offset ? <p role="status">加载中…</p> :
          !library.items.length && filtered ? <div className="empty-state" role="status"><FolderOpen/><h2>没有匹配的素材</h2><p>试试其他关键词或重置筛选。</p></div> :
          !library.items.length ? <div className="empty-state"><FolderOpen/><h2>还没有素材</h2><p>导入图片、视频或音频，开始创作。</p><button className="btn" onClick={() => input.current?.click()}><Upload/>选择文件</button></div> : <div className="library-grid">{library.items.map(a => <button key={a.id} className="library-card" onClick={() => void selectAsset(a)} aria-label={`选择素材 ${a.name}`}>
          <span className="library-thumb">{a.thumb ? <img src={mediaUrl(a, 'thumb')} loading="lazy" alt=""/> : <FolderOpen/>}</span><b>{a.name}</b><small>{a.kind} · {a.width}×{a.height}{a.durationMs ? ` · ${Math.round(a.durationMs / 1000)} 秒` : ''}</small>
        </button>)}</div>}
        {!failed && offset + pageSize < library.total && <button className="btn" disabled={loading} onClick={() => setOffset(n => n + pageSize)}>加载更多</button>}
      </section>}
      {mode === 'create' && <section className="create-page"><LazyPanel><Generate assets={editorAssets} selected={selected} project={project} jobs={jobs} refresh={() => void refresh()} notify={notify} onAdd={a => { setSelected(a); setMode('edit') }} onClose={() => setMode('edit')}/></LazyPanel></section>}
      {mode === 'tasks' && <LazyPanel><TaskCenter jobs={jobs} assets={editorAssets} onAction={taskAction} refresh={refreshJobs} notify={notify} onClose={() => setMode('edit')}/></LazyPanel>}
    </div>
    <footer className="statusbar"><span>{saveState === 'saving' ? <><LoaderCircle className="spin"/>正在保存</> : saveState === 'error' ? <><CircleAlert/>保存失败</> : <><Check/>已保存</>}</span>
      <span>{project ? `${project.width} × ${project.height} · ${project.fps} fps` : '空工作区'}</span>
      <span className="spacer"/><span>{jobs.filter(j => j.status === 'queued' || j.status === 'running').length} 个进行中的任务</span>
      <button className="status-link" aria-pressed={mode === 'tasks'} onClick={() => setMode('tasks')}>任务中心 <ChevronDown/></button>
    </footer>
    <input ref={input} hidden type="file" multiple accept="image/*,video/*,audio/*" onChange={e => { if (e.target.files?.length) void importFiles(e.target.files); e.target.value = '' }}/>
    {error && <div className="toast" role="status"><CircleAlert/>{error}<button aria-label="关闭通知" onClick={() => setError('')}><X/></button></div>}
    {selected && mode === 'library' && <aside className="detail-drawer"><button className="icon" aria-label="关闭素材详情" onClick={() => setSelected(null)}><X/></button><h2>{selected.name}</h2><p>{selected.kind} · {selected.codec}</p><p>{selected.width} × {selected.height} · {selected.size.toLocaleString()} bytes</p>{selected.thumb && <img src={mediaUrl(selected, 'thumb')} alt={selected.name}/>}</aside>}
    {assistantOpen && <aside className="right-drawer"><header><b>AI 助手</b><button className="icon" aria-label="关闭助手" onClick={() => setAssistantOpen(false)}><X/></button></header><LazyPanel><Assistant assets={editorAssets} selected={selected} project={project} jobs={jobs} refresh={() => void refresh()} notify={notify} onAdd={a => { setSelected(a); setAssistantOpen(false); setMode('edit') }} onClose={() => setAssistantOpen(false)}/></LazyPanel></aside>}
    {settingsOpen && <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) setSettingsOpen(false) }}><section className="settings-modal"><header><b>设置</b><button className="icon" aria-label="关闭设置" onClick={() => setSettingsOpen(false)}><X/></button></header><LazyPanel><Settings assets={assets} selected={selected} project={project} jobs={jobs} refresh={() => void refresh()} notify={notify} onAdd={a => { setSelected(a); setSettingsOpen(false) }} onClose={() => setSettingsOpen(false)}/></LazyPanel></section></div>}
    {exportOpen && <ExportDialog project={project!} jobs={jobs} busy={exportBusy} close={() => { if (!exportPending.current) setExportOpen(false) }} submit={submitExport} refresh={() => void refresh()} notify={notify}/>}
  </div>
}

function ExportDialog({ project, jobs, busy, close, submit, refresh, notify }: { project: Project; jobs: Job[]; busy: boolean; close: () => void; submit: (w: number, h: number, fps: number, crf: number, hw: boolean) => void; refresh: () => void; notify: (s: string) => void }) {
  const [width, setWidth] = useState(project.width), [height, setHeight] = useState(project.height)
  const [fps, setFps] = useState(project.fps), [crf, setCrf] = useState(22), [hardware, setHardware] = useState(true)
  const active = jobs.filter(j => j.kind === 'export' && (j.status === 'queued' || j.status === 'running'))
  return <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) close() }}><section className="export-dialog" role="dialog" aria-modal="true" aria-labelledby="export-title">
    <header><div><small>DELIVER</small><h2 id="export-title">导出成片</h2></div><button className="icon" aria-label="关闭导出设置" onClick={close}><X/></button></header>
    <div className="export-fields"><label>宽度<input type="number" min="64" max="4096" step="2" value={width} onChange={e => setWidth(e.target.valueAsNumber)}/></label><label>高度<input type="number" min="64" max="4096" step="2" value={height} onChange={e => setHeight(e.target.valueAsNumber)}/></label><label>帧率<select value={fps} onChange={e => setFps(Number(e.target.value))}>{[24,25,30,50,60].map(n => <option key={n}>{n}</option>)}</select></label><label>质量 · CRF<input type="range" min="0" max="51" value={crf} onChange={e => setCrf(Number(e.target.value))}/><small>{crf}</small></label></div>
    <label className="check-row"><input type="checkbox" checked={hardware} onChange={e => setHardware(e.target.checked)}/>优先使用硬件编码器（失败时自动回退）</label>
    {active.map(j => <div className="job-progress" key={j.id}><span>{j.status === 'running' ? '正在导出' : '排队中'} · {Math.round(j.progress ?? 0)}%</span><progress max="100" value={j.progress ?? 0}/><button className="btn" onClick={async () => { try { await post(`/api/jobs/${j.id}/cancel`, {}); refresh() } catch (e) { notify(e instanceof Error ? e.message : '取消失败') } }}>取消</button></div>)}
    <footer><button className="btn" disabled={busy} onClick={close}>返回剪辑</button><button className="btn primary" disabled={busy || !Number.isInteger(width) || !Number.isInteger(height) || width < 64 || height < 64 || width > 4096 || height > 4096 || width % 2 !== 0 || height % 2 !== 0} onClick={() => submit(width, height, fps, crf, hardware)}><ArrowDownToLine/>{busy ? '正在保存并提交…' : '加入队列'}</button></footer>
  </section></div>
}
