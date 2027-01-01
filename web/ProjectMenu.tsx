import { useEffect, useMemo, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { Check, Copy, Plus, Search, X } from 'lucide-react'

export type ProjectSummary = { id: string; name: string }
const names = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })

export default function ProjectMenu({ projects, currentId, copyPending, trigger, onOpen, onCreate, onDuplicate, onClose }: {
  projects: ProjectSummary[]; currentId?: string; copyPending: boolean; trigger: RefObject<HTMLButtonElement>
  onOpen: (id: string) => void; onCreate: () => void; onDuplicate: () => void; onClose: () => void
}) {
  const panel = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState('recent')
  const visible = useMemo(() => {
    const q = query.trim().toLocaleLowerCase('zh-CN')
    const rows = projects.filter(item => item.name.toLocaleLowerCase('zh-CN').includes(q))
    return sort === 'name' ? rows.sort((a, b) => names.compare(a.name, b.name)) : rows
  }, [projects, query, sort])
  useEffect(() => { list.current?.scrollTo({ top: 0 }) }, [query, sort])

  useEffect(() => {
    const outside = (event: Event) => {
      if (event.target instanceof Node && !panel.current?.contains(event.target) && !trigger.current?.contains(event.target)) onClose()
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('focusin', outside)
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('focusin', outside) }
  }, [onClose, trigger])

  return <div ref={panel} id="project-menu" className="project-menu" role="dialog" aria-label="切换工程" onKeyDown={event => {
    if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation(); onClose(); trigger.current?.focus() }
  }}>
    <div className="project-search"><Search/><input autoFocus aria-label="搜索工程" placeholder="搜索工程名称" value={query} onChange={event => setQuery(event.target.value)}/>
      {query && <button className="icon" aria-label="清空工程搜索" onClick={() => { setQuery(''); panel.current?.querySelector('input')?.focus() }}><X/></button>}
    </div>
    <div className="project-sort"><span role="status">{visible.length} / {projects.length} 个工程</span><select aria-label="工程排序" value={sort} onChange={event => setSort(event.target.value)}>
      <option value="recent">最近保存</option><option value="name">名称排序</option>
    </select></div>
    <div ref={list} className="project-list" role="group" aria-label="工程列表">
      {visible.map(item => <button key={item.id} aria-current={item.id === currentId ? 'page' : undefined} title={item.name} onClick={() => onOpen(item.id)}>
        <span>{item.name}</span>{item.id === currentId && <Check/>}
      </button>)}
      {!visible.length && <p className="muted">{projects.length ? '没有匹配的工程' : '还没有工程'}</p>}
    </div>
    <div className="project-operations">
      {currentId && <button disabled={copyPending} onClick={onDuplicate}><Copy/>{copyPending ? '正在复制…' : '复制当前工程'}</button>}
      <button onClick={onCreate}><Plus/>新建工程</button>
    </div>
  </div>
}
