import { useEffect, useRef, useState } from 'react'
import { RotateCcw } from 'lucide-react'
import type { Asset, Clip, Project, Track } from '../model'
import { end, hasSourceTime, neutral, retime, trim } from './edit'

type Props = {
  project: Project; clip?: Clip; track?: Track; asset?: Asset; bins: number[][]
  update: (fields: Partial<Clip>, group?: string) => void; finish: () => void; notify: (msg: string) => void
}

function Histogram({ bins }: { bins: number[][] }) {
  const ref = useRef<HTMLCanvasElement>(null)
  const [channel, setChannel] = useState('RGB')
  useEffect(() => {
    const g = ref.current?.getContext('2d')
    if (!g) return
    g.clearRect(0, 0, 576, 144)
    g.fillStyle = '#ffffff16'
    for (let n = 1; n < 8; n++) { g.fillRect(n * 72, 0, 1, 144); g.fillRect(0, n * 18, 576, 1) }
    const max = Math.max(1, ...bins.flat())
    bins.forEach((counts, i) => {
      if (channel !== 'RGB' && channel !== 'RGB'[i]) return
      const color = ['#ff526c', '#3fdcc6', '#458eff'][i]
      g.beginPath(); g.moveTo(0, 144)
      counts.forEach((n, j) => g.lineTo(j * 576 / 255, 144 - Math.sqrt(n / max) * 140))
      g.lineTo(576, 144); g.closePath()
      g.fillStyle = color + '55'; g.fill(); g.strokeStyle = color; g.stroke()
    })
  }, [bins, channel])
  return <div className="ed-block">
    <div className="ed-row"><b>直方图</b><select aria-label="直方图通道" value={channel} onChange={e => setChannel(e.target.value)}>{['RGB','R','G','B'].map(k => <option key={k}>{k}</option>)}</select></div>
    <canvas ref={ref} className="ed-hist" width="576" height="144" aria-label="当前预览帧各亮度值的像素分布"/>
    <div className="ed-axis">{[0, 64, 128, 192, 255].map(n => <span key={n}>{n}</span>)}</div>
  </div>
}

function NumberBox({ title, value, min, max, step, change, finish }: {
  title: string; value: number; min: number; max: number; step: number; change: (v: number) => void; finish: () => void
}) {
  const [draft, setDraft] = useState<string>()
  return <input type="number" aria-label={title + '数值'} min={min} max={max} step={step} value={draft ?? value} onChange={e => setDraft(e.target.value)}
    onBlur={e => {
      if (draft != null && e.target.validity.valid && Number.isFinite(e.target.valueAsNumber)) change(e.target.valueAsNumber)
      setDraft(undefined); finish()
    }} onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') setDraft(undefined) }}/>
}

export default function Inspector({ project, clip: c, track, asset, bins, update, finish, notify }: Props) {
  const audio = track?.kind === 'audio', subtitle = track?.kind === 'subtitle'
  const [tab, setTab] = useState(audio ? 2 : subtitle ? 0 : 1)
  const [text, setText] = useState<string>()
  const [applied, setEnabled] = useState(true)
  const enabled = applied || !!(c?.temperature || c?.brightness || c?.contrast || c?.saturation)
  const stored = useRef(neutral)
  const locked = !c || !!track?.locked
  const timed = track && hasSourceTime(track)
  const available = [!audio, !audio && !subtitle, audio || !!asset?.hasAudio, !!timed]
  function range(title: string, key: keyof Omit<Clip, 'id'|'assetId'|'text'>, min: number, max: number, step = 1, factor = 1) {
    if (!c) return null
    const value = Number((c[key] * factor).toFixed(3))
    const change = (v: number) => {
      if (key === 'durationMs') update(trim(c, 'right', c.startMs + v, project.fps, timed ? asset?.durationMs : undefined), key)
      else if (key === 'startMs') update({ startMs: v }, key)
      else update({ [key]: v / factor }, key)
    }
    return <div className="ed-range" key={key}>
      <span>{title}</span>
      <input type="range" aria-label={title} min={min} max={max} step={step} value={value} onChange={e => change(e.target.valueAsNumber)} onPointerUp={finish} onBlur={finish} onKeyUp={finish}
        style={{ background: key === 'temperature' ? 'linear-gradient(90deg,#749bff,#ffc563)' : `linear-gradient(90deg,var(--accent) ${100 * (value - min) / Math.max(1, max - min)}%,var(--line) 0)` }}/>
      <NumberBox {...{title,value,min,max,step,change,finish}}/>
    </div>
  }
  const fades = c && <div className="ed-block"><b>淡入淡出 · 毫秒</b>
    {range('淡入', 'fadeInMs', 0, c.durationMs - c.fadeOutMs)}{range('淡出', 'fadeOutMs', 0, c.durationMs - c.fadeInMs)}
  </div>
  return <aside className="ed-inspector">
    <div className="ed-tabs">{['画面', '调色', '音频', '速度'].map((label, i) => <button key={label} disabled={!available[i]} aria-pressed={tab === i} onClick={() => setTab(i)}>{label}</button>)}</div>
    <div className="ed-props">
      {tab === 1 && <Histogram bins={bins}/>}
      {locked && <p>{c ? '轨道已锁定' : '选择时间线片段以编辑属性'}</p>}
      {c && <fieldset disabled={locked}>
        {tab === 1 && <>
          <div className="ed-block"><div className="ed-row"><b>调色盘</b><button title="重置调色" onClick={() => { update(neutral); setEnabled(true) }}><RotateCcw/>重置</button></div>
            <div className="ed-dials">{([['temperature', '色温'], ['contrast', '对比度'], ['saturation', '饱和度']] as const).map(([key, title]) => <label key={key}>
              <span className="ed-dial"><i style={{ transform: `rotate(${c[key] * 1.5}deg) translateY(-18px)` }}/><input type="range" min={-100} max={100} aria-label={title + '调色盘'} value={c[key]} disabled={!enabled} onChange={e => update({ [key]: e.target.valueAsNumber }, key)} onBlur={finish} onPointerUp={finish} onKeyUp={finish}/></span>{title}
            </label>)}</div>
          </div>
          <div className="ed-block">
            <div className="ed-row"><b>基础调整</b><button role="switch" aria-checked={enabled} aria-label="应用调色" onClick={() => {
              if (enabled) { const { brightness, temperature, contrast, saturation } = c; stored.current = { brightness, temperature, contrast, saturation } }
              update(enabled ? neutral : stored.current); setEnabled(!enabled)
            }}/></div>
            <fieldset disabled={!enabled}>{range('色温', 'temperature', -100, 100)}{range('亮度', 'brightness', -100, 100)}{range('对比度', 'contrast', -100, 100)}{range('饱和度', 'saturation', -100, 100)}</fieldset>
          </div>
        </>}
        {tab === 0 && <>
          {subtitle && <div className="ed-block"><b>字幕内容</b><textarea maxLength={500} value={text ?? c.text ?? ''} aria-label="字幕内容" onChange={e => setText(e.target.value)} onBlur={() => {
            if (text != null) { if (text.trim()) update({ text: text.trim() }); else notify('字幕不能为空') }
            setText(undefined)
          }}/></div>}
          <div className="ed-block"><div className="ed-row"><b>变换</b><button onClick={() => update({ scale: 1, x: 0, y: 0, opacity: 1, rotation: 0 })}><RotateCcw/>重置</button></div>
            {range('缩放 %', 'scale', 5, 500, 1, 100)}
            {range('水平', 'x', -project.width, project.width)}{range('垂直', 'y', -project.height, project.height)}
            {!subtitle && range('旋转 °', 'rotation', -360, 360)}{range('不透明 %', 'opacity', 0, 100, 1, 100)}
          </div>
          {fades}
        </>}
        {tab === 2 && <><div className="ed-block"><b>声音</b>{range('音量 %', 'volume', 0, 200, 1, 100)}</div>{fades}</>}
        {tab === 3 && <div className="ed-block"><b>播放速度</b><div className="ed-row">倍速<select aria-label="播放速度" value={c.speed} onChange={e => update(retime(c, Number(e.target.value)))}>{[.25,.5,.75,1,1.25,1.5,2,3,4].map(n => <option key={n} value={n}>{n}×</option>)}</select></div></div>}
        <div className="ed-block"><b>片段 · 毫秒</b>
          {range('开始', 'startMs', 0, Math.min(21600000 - c.durationMs, Math.max(30000, end(c) + 30000)))}
          {range('时长', 'durationMs', Math.min(c.durationMs, Math.floor(1000 / project.fps)), timed && asset ? Math.floor((asset.durationMs - c.inMs) / c.speed) : Math.max(60000, c.durationMs))}
        </div>
      </fieldset>}
    </div>
  </aside>
}
