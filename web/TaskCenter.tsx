import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowDownToLine, RefreshCw } from 'lucide-react'
import { api, mediaUrl } from './api'
import type { Asset, Job } from './model'
import './tasks.css'

const kinds: Record<string, string> = { image: '图片生成', video: '视频生成', process: '素材处理', export: '成片导出' }
const states = { queued: '排队中', running: '执行中', succeeded: '已完成', failed: '失败', cancelled: '已取消' }
const active = (job: Job) => job.status === 'queued' || job.status === 'running'
const message = (error: unknown) => error instanceof Error ? error.message : '操作失败，请重试'

export default function TaskCenter({ jobs, assets, onAction, refresh, notify, onClose }: {
  jobs: Job[]; assets: Asset[]; onAction: (job: Job, action: 'cancel' | 'retry') => Promise<void>
  refresh: () => Promise<void>; notify: (message: string) => void; onClose: () => void
}) {
  const [kind, setKind] = useState('')
  const [status, setStatus] = useState('')
  const [limit, setLimit] = useState(30)
  const [pending, setPending] = useState<string[]>([])
  const [cancelling, setCancelling] = useState<string[]>([])
  const [refreshing, setRefreshing] = useState(false)
  const busy = useRef(new Set<string>())
  const pool = useMemo(() => new Map(assets.map(asset => [asset.id, asset])), [assets])
  const rows = useMemo(() => jobs.filter(job => (!kind || job.kind === kind) && (!status ||
    (status === 'active' ? active(job) : job.status === status))), [jobs, kind, status])
  async function reload() {
    if (busy.current.has('refresh')) return
    busy.current.add('refresh'); setRefreshing(true)
    try { await refresh() } catch (error) { notify(message(error)) }
    finally { busy.current.delete('refresh'); setRefreshing(false) }
  }
  async function action(job: Job, operation: 'cancel' | 'retry') {
    if (busy.current.has(job.id) || (operation === 'cancel' && cancelling.includes(job.id))) return
    busy.current.add(job.id); setPending([...busy.current])
    try {
      await onAction(job, operation)
      if (operation === 'cancel') setCancelling(old => [...old, job.id])
      notify(operation === 'cancel' ? '已提交取消请求' : '已创建重试任务')
    } catch (error) { notify(message(error)) }
    finally { busy.current.delete(job.id); setPending([...busy.current]) }
  }
  return <section className="tasks-page" aria-labelledby="tasks-title">
    <div className="page-heading"><div><small>BACKGROUND JOBS</small><h1 id="tasks-title">任务中心</h1></div>
      <div className="row"><button className="btn" disabled={refreshing} onClick={() => void reload()}><RefreshCw/>{refreshing ? '刷新中…' : '刷新任务'}</button><button className="btn" onClick={onClose}>返回剪辑台</button></div>
    </div>
    <p className="muted">显示最近 500 个任务。执行中的任务自动更新；结果文件按需读取。</p>
    <p className="muted">取消只停止本地处理，上游可能继续计费。重试会新建任务，AI 生成可能再次计费；导出重试使用工程当前已保存的版本。</p>
    <div className="row task-filters">
      <label>任务类型 <select className="btn" value={kind} onChange={event => { setKind(event.target.value); setLimit(30) }}><option value="">全部类型</option>{Object.entries(kinds).map(([key, name]) => <option key={key} value={key}>{name}</option>)}</select></label>
      <label>任务状态 <select className="btn" value={status} onChange={event => { setStatus(event.target.value); setLimit(30) }}><option value="">全部状态</option><option value="active">进行中</option>{Object.entries(states).map(([key, name]) => <option key={key} value={key}>{name}</option>)}</select></label>
      <span role="status">{rows.length} / {jobs.length} 个任务</span>
    </div>
    {!rows.length && <p role="status">{jobs.length ? '没有匹配的任务' : '还没有任务，生成素材或导出成片后可在这里查看'}</p>}
    <div className="task-list">{rows.slice(0, limit).map(job => {
      const ids = [...new Set(job.result?.assetIds ?? [])]
      const waiting = pending.includes(job.id)
      const cancellingNow = active(job) && cancelling.includes(job.id)
      const title = typeof job.params.projectName === 'string' ? job.params.projectName
        : typeof job.params.prompt === 'string' ? job.params.prompt : kinds[job.kind] ?? job.kind
      return <article className="task-card" key={job.id} aria-label={`${kinds[job.kind] ?? job.kind} ${title}`}>
        <header><b>{kinds[job.kind] ?? job.kind}</b><span className="task-status" data-status={job.status}>{cancellingNow ? '正在取消…' : states[job.status]}</span>
          <time dateTime={new Date(job.createdAt).toISOString()}>{new Date(job.createdAt).toLocaleString('zh-CN')}</time></header>
        <p className="task-description">{title}{job.kind === 'export' && typeof job.params.projectRevision === 'number' ? ` · 修订 ${job.params.projectRevision}` : ''}</p>
        {active(job) && <progress aria-label="任务进度" max={100} value={job.progress ?? undefined}/>}
        {job.status === 'failed' && job.error && <p className="task-error" role="alert">{job.error}</p>}
        <div className="row task-actions">
          {active(job) && <button className="btn" disabled={waiting || cancellingNow} onClick={() => void action(job, 'cancel')}>{waiting || cancellingNow ? '正在取消…' : '取消任务'}</button>}
          {(job.status === 'failed' || job.status === 'cancelled') && <button className="btn" disabled={waiting} onClick={() => void action(job, 'retry')}>{waiting ? '正在提交…' : job.kind === 'export' ? '按当前已保存工程重试' : '重试任务'}</button>}
        </div>
        {!!ids.length && <details className="task-results"><summary>查看结果（{ids.length}）</summary><ResultFiles ids={ids} assets={pool}/></details>}
      </article>
    })}</div>
    {limit < rows.length && <button className="btn" onClick={() => setLimit(value => value + 30)}>加载更多任务</button>}
  </section>
}

function ResultFiles({ ids, assets }: { ids: string[]; assets: Map<string, Asset> }) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const [extra, setExtra] = useState<Asset[]>([])
  const [loading, setLoading] = useState(false)
  const [retry, setRetry] = useState(0)
  const missing = JSON.stringify(ids.filter(id => !assets.has(id)))
  useEffect(() => {
    const details = root.current!.closest('details')!
    const toggle = () => setOpen(details.open)
    toggle(); details.addEventListener('toggle', toggle)
    return () => details.removeEventListener('toggle', toggle)
  }, [])
  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    const pending = JSON.parse(missing) as string[]
    if (!pending.length) { setLoading(false); return }
    setLoading(true)
    Promise.all(pending.map(id => api<Asset>(`/api/assets/${encodeURIComponent(id)}`, { signal: controller.signal }).catch(() => null))).then(rows => {
      if (!controller.signal.aborted) { setExtra(rows.filter((row): row is Asset => row !== null)); setLoading(false) }
    })
    return () => controller.abort()
  }, [open, missing, retry])
  const rows = ids.map(id => assets.get(id) ?? extra.find(asset => asset.id === id)).filter((asset): asset is Asset => !!asset)
  return <div ref={root} className="task-files">
    {loading && <p role="status">正在读取结果…</p>}
    {!loading && rows.length < ids.length && <p role="status">部分结果已删除或暂时无法读取。<button className="btn" onClick={() => setRetry(value => value + 1)}>重新读取结果</button></p>}
    {rows.map(asset => <a className="btn" key={asset.id} href={mediaUrl(asset)} download={asset.name}><ArrowDownToLine/>下载 {asset.name}</a>)}
  </div>
}
