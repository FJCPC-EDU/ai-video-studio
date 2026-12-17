export type MediaKind = 'video' | 'image' | 'audio'
export interface Asset {
  id:string; name:string; kind:MediaKind; source:string; tags:string[]; createdAt:number
  width:number; height:number; durationMs:number; size:number; codec:string
  hasAudio:boolean; thumb:boolean; proxy:boolean; waveform:number[]
}
export interface Clip {
  id:string; assetId?:string; text?:string; startMs:number; durationMs:number; inMs:number
  speed:number; volume:number; opacity:number; scale:number; x:number; y:number; rotation:number
  fadeInMs:number; fadeOutMs:number; brightness:number; contrast:number; saturation:number; temperature:number
}
export interface Track {
  id:string; name:string; kind:MediaKind|'subtitle'; locked:boolean; muted:boolean; hidden:boolean; clips:Clip[]
}
export interface Project { id:string; name:string; revision:number; width:number; height:number; fps:number; tracks:Track[] }
export interface Job {id:string; kind:string; status:'queued'|'running'|'succeeded'|'failed'|'cancelled'; progress:number|null; error:string|null; result:{assetIds?:string[];[key:string]:unknown}|null; createdAt:number; params:Record<string,unknown>}
export interface EditorProps {project:Project; assets:Asset[]; onChange:(p:Project)=>void; onImport:()=>void; onLibrary:()=>void; notify:(msg:string)=>void; onSelect:(id:string|null)=>void}
export interface PreviewProps {project:Project; assets:Asset[]; timeMs:number; playing:boolean; onSeek:(ms:number)=>void; onPlay:(playing:boolean)=>void; onHistogram:(bins:number[][])=>void; notify:(msg:string)=>void}
export interface CreativeProps {assets:Asset[]; selected:Asset|null; project:Project|null; jobs:Job[]; refresh:()=>void; notify:(msg:string)=>void; onAdd:(asset:Asset)=>void; onClose:()=>void}
