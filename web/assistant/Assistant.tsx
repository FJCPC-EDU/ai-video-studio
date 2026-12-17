import { useEffect, useRef, useState } from 'react'
import { ArrowUp, BookOpen, MessageCircle, Plus, RotateCcw, Sparkles, Square, Trash2, Upload } from 'lucide-react'
import { api, mediaUrl, post } from '../api'
import type { Asset, CreativeProps, Job } from '../model'
import './assistant.css'

type Skill = {id:string; name:string; description:string; body:string; enabled:boolean}
type Channel = {id:string; name:string; models:{id:string; capabilities:string[]}[]}
type Action = {kind:'search'; query:string; assetIds:string[]} | {kind:'image'|'video'|'process'; params:Record<string,string|number>}
type Turn = {
  id:string; prompt:string; reply:string; model:string; skillName?:string; assetName?:string
  status:'streaming'|'done'|'failed'|'cancelled'|'interrupted'; error?:string; action?:Action; jobId?:string
}
const jobLabels = {queued:'排队中',running:'处理中',succeeded:'已入库',failed:'失败',cancelled:'已取消'}
const labels:Record<string,string> = {prompt:'提示词',width:'宽',height:'高',count:'数量',seconds:'秒',format:'格式',model:'模型'}
const errorText = (error:unknown) => error instanceof Error ? error.message : String(error)

async function streamChat(body:unknown, signal:AbortSignal, delta:(text:string)=>void):Promise<Turn> {
  const response = await fetch('/api/assistant/chat',{method:'POST', signal, headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
  if (!response.ok) {
    const detail = await response.json().catch(()=>null)
    throw new Error(detail?.error || `对话请求失败（HTTP ${response.status}）`)
  }
  if (!response.body) throw new Error('浏览器未提供响应流')
  const reader = response.body.getReader(), decoder = new TextDecoder()
  let pending = ''
  try {
    while (true) {
      const {done,value} = await reader.read()
      pending += decoder.decode(value,{stream:!done})
      const lines = pending.split('\n')
      pending = lines.pop() || ''
      for (const line of lines) {
        if (!line) continue
        const event = JSON.parse(line) as {delta?:string;error?:string;turn?:Turn}
        if (event.error) throw new Error(event.error)
        if (event.delta) delta(event.delta)
        if (event.turn) return event.turn
      }
      if (done) throw new Error('连接中断，请重新加载历史记录或重试')
    }
  } finally { await reader.cancel().catch(()=>{}) }
}

function ResultAsset({id,studio}:{id:string;studio:CreativeProps}) {
  const cached = studio.assets.find(a=>a.id===id)
  const [loaded,setLoaded] = useState<Asset>()
  const [error,setError] = useState('')
  useEffect(()=>{
    if (cached || loaded) return
    const ctrl = new AbortController()
    api<Asset>(`/api/assets/${encodeURIComponent(id)}`,{signal:ctrl.signal}).then(setLoaded).catch(e=>{if(!ctrl.signal.aborted)setError(errorText(e))})
    return ()=>ctrl.abort()
  },[id,!!cached,!!loaded])
  const item = cached || loaded
  if (!item) return <small>{error || '正在读取素材…'}</small>
  return <div className="as-asset">
    {item.thumb && <img src={mediaUrl(item,'thumb')} loading="lazy" alt=""/>}
    <a href={mediaUrl(item)} download={item.name} title={`下载 ${item.name}`}>{item.name}</a>
    <button className="btn" onClick={()=>studio.onAdd(item)}><Plus/>剪辑</button>
  </div>
}

function ActionCard({turn,studio,update}:{turn:Turn;studio:CreativeProps;update:(turn:Turn)=>void}) {
  const [busy,setBusy] = useState(false)
  const action = turn.action
  if (!action) return null
  if (action.kind==='search') return <div className="as-card">
    <strong>素材库 · {action.query || '最近素材'}</strong>
    {action.assetIds.length===0 && <small>未找到匹配素材</small>}
    {action.assetIds.map(id=><ResultAsset key={id} id={id} studio={studio}/>)}
  </div>
  const job = studio.jobs.find(j=>j.id===turn.jobId)
  const provider = action.params.providerId
  async function act(cancel:boolean) {
    setBusy(true)
    try {
      if(cancel) await post<Job>(`/api/jobs/${turn.jobId}/cancel`,{})
      else update(await post<Turn>(`/api/assistant/${turn.id}/confirm`,{}))
      studio.refresh()
    } catch(e) {studio.notify(errorText(e))} finally {setBusy(false)}
  }
  return <div className="as-card">
    <strong>{{image:'生成图片',video:'生成视频',process:'处理图片'}[action.kind]}</strong>
    {provider && <small>渠道 ID · {provider}</small>}
    {(action.params.assetId || action.params.firstAssetId) && <small>使用图片 · {turn.assetName}</small>}
    {Object.entries(action.params).filter(([key])=>labels[key]).map(([key,v])=><div key={key}>{labels[key]} · {v}</div>)}
    {!turn.jobId ? <button className="btn primary" disabled={busy} onClick={()=>void act(false)}>确认提交任务</button> :
      <div className="row"><strong>{job ? jobLabels[job.status] : '已提交，请查看任务列表'}</strong>
        {job && (job.status==='queued'||job.status==='running') && <>
          {job.progress!=null && <small>{Math.round(job.progress)}%</small>}
          <button className="btn" disabled={busy} onClick={()=>void act(true)}>取消任务</button>
        </>}
      </div>}
    {job?.error && <div className="as-error">{job.error}</div>}
    {job?.result?.assetIds?.map(id=><ResultAsset key={id} id={id} studio={studio}/>)}
  </div>
}

function Skills({items,update,notify}:{items:Skill[];update:(items:Skill[])=>void;notify:(message:string)=>void}) {
  const file = useRef<HTMLInputElement>(null)
  const [busy,setBusy] = useState(false)
  async function change(item:Skill|File,remove=false) {
    if(remove && !window.confirm(`卸载技能「${item.name}」？`)) return
    setBusy(true)
    try {
      if(item instanceof File){
        if(!/\.md$/i.test(item.name)||item.size>65536) throw new Error('请选择 64 KiB 以内的 SKILL.md 文件')
        const markdown = new TextDecoder('utf-8',{fatal:true}).decode(await item.arrayBuffer())
        const installed = await post<Skill>('/api/skills',{markdown})
        update([...items,installed])
      } else {
        await api(`/api/skills/${item.id}`,remove ? {method:'DELETE'} : {method:'PUT',body:JSON.stringify({enabled:!item.enabled})})
        update(remove ? items.filter(s=>s.id!==item.id) : items.map(s=>s.id===item.id?{...s,enabled:!s.enabled}:s))
      }
    }catch(e){notify(errorText(e))}finally{setBusy(false)}
  }
  return <section className="as-scroll as-skills">
    <input ref={file} type="file" accept=".md" hidden onChange={e=>{
      const f=e.currentTarget.files?.[0]; e.currentTarget.value=''; if(f) void change(f)
    }}/>
    <button className="btn" disabled={busy} onClick={()=>file.current?.click()}><Upload/>安装 SKILL.md</button>
    <p className="muted">安装后默认停用。仅发送所选技能的文本，不执行脚本。</p>
    {!items.length && <p>尚未安装技能</p>}
    {items.map(s=><div key={s.id} className="as-card">
      <div className="row"><strong className="as-truncate">{s.name}</strong><span className="spacer"/>
        <button className="btn" disabled={busy} aria-pressed={s.enabled} onClick={()=>void change(s)}>{s.enabled?'停用':'启用'}</button>
        <button className="icon" disabled={busy} aria-label={`卸载 ${s.name}`} onClick={()=>void change(s,true)}><Trash2/></button>
      </div>
      <span>{s.description}</span><details><summary>查看技能正文</summary><div className="as-text">{s.body}</div></details>
    </div>)}
  </section>
}

export default function Assistant(studio:CreativeProps) {
  return <Conversation key={studio.project?.id || ''} studio={studio}/>
}

function Conversation({studio}:{studio:CreativeProps}) {
  const {project,selected,notify}=studio
  const [manage,setManage] = useState(false)
  const [channels,setChannels] = useState<Channel[]>([])
  const [models,setModels] = useState({chat:'',image:'',video:''})
  const [skills,setSkills] = useState<Skill[]>([])
  const [skillId,setSkillId] = useState('')
  const [tools,setTools] = useState(false)
  const [context,setContext] = useState(true)
  const [turns,setTurns] = useState<Turn[]>([])
  const [active,setActive] = useState<Turn|null>(null)
  const [text,setText] = useState('')
  const [loading,setLoading] = useState(true)
  const [error,setError] = useState('')
  const [reload,setReload] = useState(0)
  const [more,setMore] = useState(false)
  const [paging,setPaging] = useState(false)
  const scroll = useRef<HTMLDivElement>(null), pin = useRef(true)
  const inflight = useRef<AbortController|null>(null)
  const scope = context ? project?.id || '' : ''
  const history = `/api/assistant/history?projectId=${encodeURIComponent(scope)}`
  useEffect(()=>{
    const ctrl = new AbortController(), init={signal:ctrl.signal}
    setError(''); setLoading(true); setTurns([]); pin.current=true
    const providers=()=>api<Channel[]>('/api/providers',init).then(setChannels)
    const changed=()=>{void providers().catch(e=>{if(!ctrl.signal.aborted)setError(errorText(e))})}
    window.addEventListener('providers-changed',changed)
    Promise.all([providers(),api<Skill[]>('/api/skills',init),api<Turn[]>(history,init)])
      .then(([,items,rows])=>{if(!ctrl.signal.aborted){setSkills(items);setTurns(rows);setMore(rows.length===30)}})
      .catch(e=>{if(!ctrl.signal.aborted)setError(errorText(e))})
      .finally(()=>{if(!ctrl.signal.aborted)setLoading(false)})
    return ()=>{ctrl.abort();inflight.current?.abort();inflight.current=null;window.removeEventListener('providers-changed',changed)}
  },[history,reload])
  useEffect(()=>{if(pin.current && scroll.current)scroll.current.scrollTop=scroll.current.scrollHeight},[turns,active,manage])
  const options = channels.flatMap(c=>c.models.map(m=>({key:JSON.stringify([c.id,m.id]),label:`${c.name}（${m.id}）`,caps:m.capabilities,target:{providerId:c.id,model:m.id}})))
  const choices = (kind:keyof typeof models)=>options.filter(o=>o.caps.includes(kind)||(kind==='video'&&selected?.kind==='image'&&context&&o.caps.includes('imageToVideo')))
  const option = (kind:keyof typeof models)=>choices(kind).find(o=>o.key===models[kind]) || (kind==='chat'?choices(kind)[0]:undefined)
  const skill = skills.find(s=>s.id===skillId&&s.enabled)
  const disabled = loading || !!error || !!active || paging
  function picker(kind:keyof typeof models,label:string) {
    const available = choices(kind)
    return <select aria-label={label} value={option(kind)?.key||''} disabled={disabled} onChange={e=>setModels({...models,[kind]:e.target.value})}>
      {kind!=='chat' ? <option value="">{label} · 关闭</option> : !available.length && <option value="">请在设置中添加聊天模型</option>}
      {available.map(o=><option key={o.key} value={o.key}>{o.label}</option>)}
    </select>
  }
  async function older(){
    setPaging(true);pin.current=false
    try{
      const rows=await api<Turn[]>(`${history}&before=${encodeURIComponent(turns[0].id)}`)
      setMore(rows.length===30);setTurns(prev=>[...rows,...prev])
    }catch(e){notify(errorText(e))}finally{setPaging(false)}
  }
  async function send(prompt:string){
    const target=option('chat')?.target
    if(!target || disabled || !prompt.trim() || inflight.current)return
    const ctrl=new AbortController(); inflight.current=ctrl; pin.current=true
    let partial:Turn={id:'pending',prompt,model:target.model,skillName:skill?.name,assetName:context?selected?.name:undefined,status:'streaming',reply:''}
    setActive(partial);setText('')
    const summary = project && context ? {
      id:project.id,name:project.name,width:project.width,height:project.height,fps:project.fps,
      durationMs:Math.round(project.tracks.reduce((end,t)=>t.clips.reduce((n,c)=>Math.max(n,c.startMs+c.durationMs),end),0)),
      tracks:project.tracks.map(t=>({name:t.name,kind:t.kind,clips:t.clips.length}))
    } : undefined
    try {
      const turn=await streamChat({...target,prompt,project:summary,assetId:context?selected?.id:undefined,skillId:skill?.id,tools,
        image:tools?option('image')?.target:undefined,video:tools?option('video')?.target:undefined},ctrl.signal,chunk=>{
          partial={...partial,reply:partial.reply+chunk};setActive(partial)
        })
      if(inflight.current===ctrl)setTurns(prev=>[...prev,turn])
    }catch(e){
      if(inflight.current===ctrl)setTurns(prev=>[...prev,{...partial,id:`local-${Date.now()}`,status:ctrl.signal.aborted?'cancelled':'failed',error:ctrl.signal.aborted?undefined:errorText(e)}])
    }finally{if(inflight.current===ctrl){inflight.current=null;setActive(null)}}
  }
  return <div className="as-root" onKeyDown={e=>e.stopPropagation()}>
    <nav className="as-tabs">
      <button aria-pressed={!manage} onClick={()=>setManage(false)}><MessageCircle/>对话</button>
      <button aria-pressed={manage} disabled={!!active} onClick={()=>setManage(true)}><BookOpen/>技能</button>
      <button className="icon" disabled={!!active||loading||paging} aria-label="重新加载" onClick={()=>setReload(v=>v+1)}><RotateCcw/></button>
    </nav>
    {loading ? <p>正在加载…</p> : error ? <div className="as-error" role="alert">{error} <button className="btn" onClick={()=>setReload(v=>v+1)}>重试</button></div> : manage ?
      <Skills items={skills} update={setSkills} notify={notify}/> : <>
      <div className="as-pickers">{picker('chat','聊天模型')}
        <select aria-label="本轮技能" value={skill?.id||''} disabled={disabled} onChange={e=>setSkillId(e.target.value)}>
          <option value="">不使用技能</option>{skills.filter(s=>s.enabled).map(s=><option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
      </div>
      <div ref={scroll} className="as-scroll" role="log" onScroll={e=>{const el=e.currentTarget;pin.current=el.scrollHeight-el.scrollTop-el.clientHeight<64}}>
        {more && <button className="btn" disabled={disabled} onClick={()=>void older()}>更早的对话</button>}
        {!turns.length&&!active && <div className="as-empty"><Sparkles/><strong>从一个创意开始</strong><p>可讨论分镜、画面和节奏。开启工具后可搜索素材、生成媒体或处理选中的图片。</p></div>}
        {(active?[...turns,active]:turns).map(t=><article key={t.id} className="as-turn">
          <div className="as-text as-user">{t.prompt}</div>
          <small>{[t.model,t.skillName,t.assetName].filter(Boolean).join(' · ')}</small>
          <div className="as-text">{t.reply}</div>
          {t.status==='streaming' && <small>{t===active?'正在回复…':'对话尚未结束，请稍后刷新'}</small>}
          {t.status==='cancelled' && <small>已停止</small>}
          {t.status==='interrupted' && <small>应用重启，回复中断</small>}
          {t.error && <div className="as-error" role="alert">{t.error}</div>}
          {['cancelled','failed','interrupted'].includes(t.status) && <button className="btn" disabled={disabled||!option('chat')} onClick={()=>void send(t.prompt)}><RotateCcw/>按当前设置重试</button>}
          {t.action && <ActionCard studio={studio} turn={t} update={next=>setTurns(prev=>prev.map(row=>row.id===next.id?next:row))}/>}
        </article>)}
      </div>
      <div className="as-compose">
        <div className="as-controls">
          <label><input type="checkbox" disabled={disabled} checked={tools} onChange={e=>setTools(e.target.checked)}/>工具</label>
          {(project||selected) && <label className="as-truncate" title="向聊天模型附带项目和素材摘要，关闭后切换到通用对话"><input type="checkbox" checked={context} disabled={disabled} onChange={e=>setContext(e.target.checked)}/>附带摘要 · {[project?.name,selected?.name].filter(Boolean).join(' / ')}</label>}
        </div>
        {tools && <div className="as-pickers">{picker('image','图片模型')}{picker('video','视频模型')}</div>}
        <textarea rows={3} aria-label="消息" maxLength={12000} placeholder="输入消息，Shift + Enter 换行" value={text} onChange={e=>setText(e.target.value)} onKeyDown={e=>{
          if(e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing){e.preventDefault();void send(text)}
        }}/>
        <div className="as-controls"><small>{tools?'每轮一个工具，任务需确认':'纯对话'}</small><span className="spacer"/>
          {active ? <button className="btn" onClick={()=>inflight.current?.abort()}><Square/>停止</button> :
            <button className="btn primary" disabled={disabled||!text.trim()||!option('chat')} onClick={()=>void send(text)}><ArrowUp/>发送</button>}
        </div>
      </div>
    </>}
  </div>
}
