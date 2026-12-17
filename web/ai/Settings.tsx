import { useEffect, useRef, useState } from 'react'
import { Plus, RefreshCw, Trash2 } from 'lucide-react'
import { api, post } from '../api'
import type { CreativeProps } from '../model'
import './ai.css'

export type Model = { id:string; capabilities:string[] }
export type Channel = {id:string;name:string;baseUrl:string;models:Model[];hasKey:boolean;secretRef?:string}
const caps = {chat:'对话',image:'图片',video:'文生视频',imageToVideo:'图生视频',keyframes:'首尾帧'}
const blank:Channel = {id:'',name:'',baseUrl:'',models:[],hasKey:false}
const endpoint = '/api/providers'
const signalChange = () => window.dispatchEvent(new Event('providers-changed'))
const message = (e:unknown) => e instanceof Error ? e.message : '请求失败，请检查连接'

export default function Settings({jobs}:CreativeProps) {
  const [channels,setChannels] = useState<Channel[]>([])
  const [channel,setChannel] = useState(blank)
  const [mode,setMode] = useState('')
  const [loading,setLoading] = useState(true)
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState('')
  const [info,setInfo] = useState('')
  const [clear,setClear] = useState(false)
  const [remote,setRemote] = useState<Model[]>([])
  const [query,setQuery] = useState('')
  const [filter,setFilter] = useState('')
  const [manual,setManual] = useState('')
  const [dirty,setDirty] = useState(false)
  const secret = useRef<HTMLInputElement>(null)
  const id = channel.id
  const env = mode === 'env'
  const keyLabel = env ? '环境变量或 /run/secrets 文件名' : mode === 'keychain' ? 'API 密钥 · macOS 钥匙串' : 'API 密钥 · Windows DPAPI'
  const active = jobs.some(j => j.params.providerId === id && (j.status === 'queued' || j.status === 'running'))
  const [reload,setReload] = useState(0)
  useEffect(() => {
    const ctrl = new AbortController(), init = {signal:ctrl.signal}
    setLoading(true); setError('')
    Promise.all([api<Channel[]>(endpoint,init),api<{keyMode:string}>(endpoint+'/config',init)]).then(([items,cfg])=>{
      if (!ctrl.signal.aborted) { setChannels(items); setChannel(items[0] ?? blank); setMode(cfg.keyMode) }
    }).catch(e=>{if(!ctrl.signal.aborted) setError(message(e))}).finally(()=>{if(!ctrl.signal.aborted) setLoading(false)})
    return () => ctrl.abort()
  },[reload])
  function choose(item:Channel) {
    setChannel(item); setDirty(false); setClear(false); setError(''); setInfo(''); setQuery(''); setFilter(''); setManual(''); setRemote([])
    if (secret.current) secret.current.value = ''
  }
  function change(patch:Partial<Channel>) { setChannel({...channel,...patch}); setDirty(true); setInfo('') }
  function add(model:Model) {
    if (!model.id || /\s/.test(model.id) || channel.models.some(m => m.id === model.id)) {setError('请输入有效且未添加的模型 ID');return}
    change({models:[model,...channel.models]}); setError(''); setManual('')
  }
  async function perform(action:'save'|'remove'|'discover') {
    if (busy) return
    if (action === 'remove' && !window.confirm(`删除渠道「${channel.name}」和模型配置？`)) return
    setBusy(true); setError(''); setInfo('')
    try {
      if (action === 'remove') {
        await api(`${endpoint}/${id}`,{method:'DELETE'})
        const rest = channels.filter(c=>c.id !== id); setChannels(rest); choose(rest[0] ?? blank); signalChange(); return
      }
      if (action === 'discover') {
        const rows = await api<Model[]>(`${endpoint}/${id}/models`)
        setRemote(rows); setQuery(''); setFilter(''); setInfo(rows.length ? `发现 ${rows.length} 个模型，请确认端点支持的能力` : '渠道未返回模型，可手动添加'); return
      }
      if (channel.models.some(m=>!m.capabilities.length)) throw new Error('请为每个已添加模型至少选择一种能力')
      const value = secret.current?.value.trim()
      const saved = await post<Channel>(endpoint,{id:id||undefined,name:channel.name.trim(),baseUrl:channel.baseUrl.trim(),key:clear?'':value||undefined,models:channel.models})
      setChannels(id ? channels.map(c=>c.id===id?saved:c) : [...channels,saved]); choose(saved); signalChange(); setInfo('渠道已保存')
    } catch(e) {setError(message(e))} finally {setBusy(false)}
  }
  if (loading) return <div className="ai-config">正在读取渠道…</div>
  if (!mode) return <div className="ai-config"><span role="alert">{error}</span><button className="btn" onClick={()=>setReload(v=>v+1)}>重新连接</button></div>
  const known = new Set(channel.models.map(m=>m.id))
  const matches = remote.filter(m=>!known.has(m.id) && m.id.toLowerCase().includes(query.trim().toLowerCase()) && (!filter || (filter==='unknown' ? !m.capabilities.length : m.capabilities.includes(filter))))
  return <form className="ai-config ai-fields" onSubmit={e=>{e.preventDefault();void perform('save')}}>
    <fieldset disabled={busy}>
      <div className="row"><strong>模型渠道</strong><select aria-label="选择渠道" value={id} onChange={e=>{if (!dirty || window.confirm('放弃本次未保存的修改？')) choose(channels.find(c=>c.id===e.target.value) ?? blank)}}>
        {channels.map(c=><option key={c.id} value={c.id}>{c.name}</option>)}<option value="">新增渠道</option>
      </select>{id && <button type="button" className="icon" title="删除渠道" disabled={active} aria-label="删除渠道" onClick={()=>void perform('remove')}><Trash2/></button>}</div>
      <label>渠道名称<input required maxLength={80} value={channel.name} placeholder="工作室渠道" onChange={e=>change({name:e.target.value})}/></label>
      <label>API 地址<input required type="url" placeholder="https://api.openai.com/v1" value={channel.baseUrl} onChange={e=>change({baseUrl:e.target.value})}/></label>
      <div className="row"><label className="ai-grow">{keyLabel}
        <input type={env?'text':['pass','word'].join('')} ref={secret} autoComplete="off" disabled={clear} placeholder={channel.secretRef || (channel.hasKey?'已配置 · 留空保留':env?'STUDIO_AI_OPENAI':'无需鉴权时留空')} onChange={()=>change({})}/></label>
        {channel.hasKey && <label className="ai-check"><input type="checkbox" checked={clear} onChange={e=>{setClear(e.target.checked);change({})}}/>清除密钥</label>}</div>
      <div className="row"><strong>模型目录 · {channel.models.length}</strong><span className="ai-grow"/><button className="btn" type="button" disabled={!id || dirty} title="保存渠道后拉取" onClick={()=>void perform('discover')}><RefreshCw/>拉取模型</button></div>
      <div className="row"><input placeholder="手动输入模型 ID" aria-label="手动输入模型 ID" maxLength={256} value={manual} onChange={e=>setManual(e.target.value)} onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();add({id:manual.trim(),capabilities:[]})}}}/><button className="btn" type="button" disabled={!manual.trim()} onClick={()=>add({id:manual.trim(),capabilities:[]})}><Plus/>添加</button></div>
      {!!remote.length && <div className="ai-catalog">
        <div className="row"><input placeholder="搜索远端模型" aria-label="筛选模型 ID" value={query} onChange={e=>setQuery(e.target.value)}/><select aria-label="能力筛选" value={filter} onChange={e=>setFilter(e.target.value)}><option value="">全部能力</option>{Object.entries(caps).map(([code,label])=><option key={code} value={code}>{label}</option>)}<option value="unknown">未声明能力</option></select></div>
        <div>{matches.slice(0,80).map(model=><button key={model.id} className="btn" type="button" onClick={()=>add(model)}><Plus/>{model.id}</button>)}{matches.length>80 && <small>仅显示前 80 项，请搜索缩小范围</small>}{!matches.length && <small>没有可添加的模型</small>}</div>
      </div>}
      {channel.models.map(m=><div className="ai-model" key={m.id}><div className="row"><b className="ai-grow">{m.id}</b><button type="button" aria-label={`移除 ${m.id}`} className="icon" onClick={()=>change({models:channel.models.filter(item=>item!==m)})}><Trash2/></button></div>
        <div className="row">{Object.entries(caps).map(([cap,label])=><label key={cap} className="ai-check"><input type="checkbox" checked={m.capabilities.includes(cap)} onChange={e=>change({models:channel.models.map(item=>item===m?{...m,capabilities:e.target.checked?[...m.capabilities,cap]:m.capabilities.filter(c=>c!==cap)}:item)})}/>{label}</label>)}</div>
      </div>)}
      <div className="row ai-save"><span className="ai-grow" role="status">{error?<span role="alert">{error}</span>:active?'该渠道有未完成的任务':info}</span><button className="btn primary" disabled={active || !channel.name.trim() || !channel.baseUrl.trim()}>{busy?'处理中…':'保存渠道'}</button></div>
    </fieldset>
  </form>
}
