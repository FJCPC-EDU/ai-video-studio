import { useEffect, useRef, useState } from 'react'
import { ArrowDownToLine, Clapperboard, Image as ImageIcon, Settings2, Sparkles } from 'lucide-react'
import { api, mediaUrl, post } from '../api'
import type { Asset, CreativeProps, Job } from '../model'
import type { Channel } from './Settings'
import './ai.css'

const videoModes = [{cap:'video',title:'文生视频'}, {cap:'imageToVideo',title:'单图生成'}, {cap:'keyframes',title:'首尾帧'}]
const status = {queued:'排队中',running:'正在生成',succeeded:'已入库',cancelled:'已取消',failed:'生成失败'}
const ratios = [[16,9],[4,3],[1,1],[9,16]] as const
const errorText = (error:unknown) => error instanceof Error ? error.message : '连接失败，请重试'
const openSettings = () => window.dispatchEvent(new Event('open-settings'))

export default function Generate({assets,selected,jobs,refresh,onAdd,notify}:CreativeProps) {
  const [channels,setChannels] = useState<Channel[]>([])
  const [loadError,setLoadError] = useState('')
  const [loading,setLoading] = useState(true)
  const [video,setVideo] = useState(false)
  const [choice,setChoice] = useState('')
  const [mode,setMode] = useState('video')
  const [prompt,setPrompt] = useState('')
  const [width,setWidth] = useState(1024), [height,setHeight] = useState(1024)
  const [count,setCount] = useState(1), [seconds,setSeconds] = useState(4)
  const [first,setFirst] = useState(selected?.kind==='image'?selected.id:'')
  const [last,setLast] = useState('')
  const [busy,setBusy] = useState(false)
  const [focus,setFocus] = useState('')
  const [preview,setPreview] = useState('')
  const [extra,setExtra] = useState<Asset[]>([])
  const [reference,setReference] = useState<Asset|null>(null)
  const [missing,setMissing] = useState(false)
  const attempt = useRef({params:'',id:''})
  useEffect(()=>{
    let ctrl:AbortController | undefined
    function load(){
      ctrl?.abort(); ctrl = new AbortController()
      const {signal} = ctrl
      setLoading(true); setLoadError('')
      api<Channel[]>('/api/providers',{signal}).then(items=>{if(!signal.aborted)setChannels(items)})
        .catch(e=>{if(!signal.aborted)setLoadError(errorText(e))}).finally(()=>{if(!signal.aborted)setLoading(false)})
    }
    load(); window.addEventListener('providers-changed',load)
    return ()=>{ctrl?.abort();window.removeEventListener('providers-changed',load)}
  },[])
  const kind = video?'video':'image'
  const options = channels.flatMap(c=>c.models.filter(m=>video?videoModes.some(v=>m.capabilities.includes(v.cap)):m.capabilities.includes('image'))
    .map(m=>({key:JSON.stringify([c.id,m.id]),label:`${c.name}（${m.id}）`,providerId:c.id,model:m.id,caps:m.capabilities})))
  const model = options.find(o=>o.key===choice) ?? options[0]
  const modes = videoModes.filter(m=>model?.caps.includes(m.cap))
  const cap = video ? (modes.find(m=>m.cap===mode) ?? modes[0])?.cap : 'image'
  const needsFirst = cap==='imageToVideo' || cap==='keyframes'
  const needsLast = cap==='keyframes'
  const history = jobs.filter(j=>j.kind===kind)
  const job = history.find(j=>j.id===focus) ?? history[0]
  const running = job && (job.status==='queued' || job.status==='running')
  const resultIds = job?.result?.assetIds ?? []
  const missingIds = resultIds.filter(uid=>!assets.some(a=>a.id===uid)).join(',')
  useEffect(()=>{
    const ctrl = new AbortController()
    setExtra([]);setMissing(false)
    if (missingIds) {
      const ids = missingIds.split(',')
      Promise.all(ids.map(uid=>api<Asset>(`/api/assets/${encodeURIComponent(uid)}`,{signal:ctrl.signal}).catch(()=>null))).then(rows=>{
        if (!ctrl.signal.aborted) {setExtra(rows.filter((a):a is Asset=>a!==null));setMissing(rows.includes(null))}
      })
    }
    return ()=>ctrl.abort()
  },[missingIds])
  const pool = [...new Map([...extra,...assets,...(reference?[reference]:[]),...(selected?[selected]:[])].filter(a=>a.kind!=='audio').map(a=>[a.id,a] as const)).values()]
  const imageTarget = channels.flatMap(c=>c.models.filter(m=>m.capabilities.includes('imageToVideo')).map(m=>JSON.stringify([c.id,m.id])))[0]
  const images = pool.filter(a=>a.kind==='image')
  const references = [...pool].sort((a,b)=>Number(resultIds.includes(b.id))-Number(resultIds.includes(a.id)))
  const shown = pool.find(a=>a.id===preview) ?? pool.find(a=>resultIds.includes(a.id)) ?? (selected?.kind!=='audio'?selected:null)
  const valid = !loading && !loadError && !!model && !!prompt.trim() && [width,height].every(n=>Number.isInteger(n)&&n>0&&n<=8192)
    && (!video || (Number.isInteger(seconds)&&seconds>=1&&seconds<=60))
    && (!needsFirst || images.some(a=>a.id===first)) && (!needsLast || images.some(a=>a.id===last))
  function switchKind(next:boolean) {
    setVideo(next);setWidth(next?1280:1024);setHeight(next?720:1024);setFocus('');setPreview('')
  }
  async function request(action:'generate'|'cancel'|'retry') {
    if (busy || (action==='generate' && !valid)) return
    setBusy(true)
    try {
      let submitted: Job
      if (action==='generate') {
        const params = {providerId:model.providerId,model:model.model,prompt:prompt.trim(),width,height,source:'generate',
          ...(video?{seconds,firstAssetId:needsFirst?first:undefined,lastAssetId:needsLast?last:undefined}:{count})}
        const signature = JSON.stringify([kind,params])
        if (attempt.current.params !== signature) attempt.current = {params:signature,id:crypto.getRandomValues(new Uint32Array(4)).join('-')}
        submitted = await post<Job>('/api/jobs',{kind,params,requestId:attempt.current.id})
        attempt.current.params = ''
      } else {
        if (!job) return
        submitted = await post<Job>(`/api/jobs/${job.id}/${action}`,{})
      }
      setFocus(submitted.id); setPreview(''); refresh()
    } catch(e) {notify(errorText(e));refresh()} finally {setBusy(false)}
  }
  function frame(label:string,value:string,set:(id:string)=>void) {
    return <label>{label}<select required value={images.some(a=>a.id===value)?value:''} onChange={e=>set(e.target.value)}>
      <option value="">{images.length?'选择参考图片':'请先导入或生成图片'}</option>{images.map(a=><option value={a.id} key={a.id}>{a.name}</option>)}</select></label>
  }
  return <div className="ai-generate ai-fields">
    <form onSubmit={e=>{e.preventDefault();void request('generate')}}>
      <div className="row"><h2 className="ai-grow">AI 创作</h2><button className="icon" aria-label="渠道设置" title="渠道设置" type="button" onClick={openSettings}><Settings2/></button></div>
      <div className="row">{[false,true].map(v=><button type="button" className="btn" aria-pressed={v===video} key={String(v)} onClick={()=>{if(v!==video)switchKind(v)}}>{v?'视频生成':'图片生成'}</button>)}</div>
      <label>模型<select value={model?.key ?? ''} disabled={!options.length || loading} onChange={e=>setChoice(e.target.value)}>
        {!options.length && <option value="">{loading?'读取中…':`没有可用的${video?'视频':'图片'}模型`}</option>}
        {options.map(o=><option key={o.key} value={o.key}>{o.label}</option>)}
      </select></label>
      {loadError?<div role="alert">{loadError} <button className="btn" type="button" onClick={()=>window.dispatchEvent(new Event('providers-changed'))}>重新连接</button></div>:
        !loading && !model && <button className="btn" type="button" onClick={openSettings}>配置渠道与模型</button>}
      {video && model && <label>生成方式<select value={cap} onChange={e=>setMode(e.target.value)}>{modes.map(m=><option key={m.cap} value={m.cap}>{m.title}</option>)}</select></label>}
      {needsFirst && frame('首帧',first,setFirst)}{needsLast && frame('尾帧',last,setLast)}
      <label>提示词<textarea required maxLength={16000} rows={6} placeholder={video?'描述场景、主体动作和运镜…':'描述画面主体、光线与构图…'} value={prompt} onChange={e=>setPrompt(e.target.value)}/></label>
      <div>画面比例<div className="row ai-ratios">{ratios.map(([x,y])=><button key={x} className="btn" type="button" aria-pressed={width*y===height*x} onClick={()=>{
        const n = Math.floor((video?1280:1536)/Math.max(x,y)); setWidth(x*n);setHeight(y*n)
      }}>{x}:{y}</button>)}</div></div>
      <div className="row"><label>宽度<input required type="number" min="1" max="8192" value={width||''} onChange={e=>setWidth(Number(e.target.value))}/></label>
        <label>高度<input required type="number" min="1" max="8192" value={height||''} onChange={e=>setHeight(Number(e.target.value))}/></label>
        {video?<label>秒数<input type="number" required min="1" max="60" value={seconds||''} onChange={e=>setSeconds(Number(e.target.value))}/></label>:
          <label>数量<select value={count} onChange={e=>setCount(Number(e.target.value))}>{[1,2,3,4].map(n=><option key={n} value={n}>{n} 张</option>)}</select></label>}
      </div>
      <button className="btn primary" disabled={!valid||busy}><Sparkles/>{busy?'正在提交…':video?'生成视频':'生成图片'}</button>
      {video && <small>通用视频协议支持 MP4。取消会停止本地处理，上游可能继续计费。</small>}
      {history.length>0 && <label>最近任务<select value={job?.id} onChange={e=>{setFocus(e.target.value);setPreview('')}}>{history.slice(0,50).map(j=><option value={j.id} key={j.id}>{status[j.status]} · {String(j.params.prompt??'').slice(0,34)}</option>)}</select></label>}
      {job && <div className="ai-job" role="status">
        <div className="row"><b className="ai-grow">{status[job.status]}{running && job.progress!=null && job.progress>0?` · ${Math.floor(job.progress)}%`:''}</b>
          {running?<button className="btn" type="button" disabled={busy} onClick={()=>void request('cancel')}>取消</button>:
            job.status!=='succeeded' && <button type="button" className="btn" disabled={busy} onClick={()=>void request('retry')}>重新生成整批</button>}
        </div>
        {job.error && <span role="alert">{job.error}</span>}
        {missing && <small>部分结果已删除或暂时无法访问</small>}
      </div>}
    </form>
    <section className="ai-preview">
      <div className="row"><h2 className="ai-grow">画面预览</h2>{shown && <><a aria-label="下载原件" title="下载原件" className="icon" href={mediaUrl(shown)} download={shown.name}><ArrowDownToLine/></a><button className="btn" onClick={()=>onAdd(shown)}><Clapperboard/>在剪辑台查看</button></>}</div>
      <div className="ai-stage">{shown ? shown.kind==='image'?<img src={mediaUrl(shown)} alt={shown.name}/>:<video controls playsInline key={shown.id} src={mediaUrl(shown,shown.proxy?'proxy':'file')} aria-label={shown.name}/>:
        <div><ImageIcon/><p>{running?'等待任务结果':'生成后可在这里预览'}</p></div>}</div>
      <div className="row"><h2 className="ai-grow">参考素材</h2>{shown?.kind==='image' && imageTarget && <button className="btn" onClick={()=>{setReference(shown);setFirst(shown.id);setMode('imageToVideo');setChoice(imageTarget);switchKind(true);setPreview(shown.id)}}>用作首帧</button>}</div>
      <div className="ai-references">{references.length===0 && <small>暂无图片或视频</small>}{references.slice(0,80).map(a=><button type="button" aria-pressed={a.id===shown?.id} key={a.id} title={a.name} onClick={()=>setPreview(a.id)}>
        {a.thumb || a.kind==='image'?<img loading="lazy" src={mediaUrl(a,a.thumb?'thumb':'file')} alt=""/>:<Clapperboard/>}<span>{a.name}</span></button>)}</div>
    </section>
  </div>
}
