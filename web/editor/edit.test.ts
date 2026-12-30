import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Asset, Project } from '../model.ts'
import { MAX_MS, addTrack, appendAsset, changeTrack, duration, end, exportSrt, importSrt, insert, reorder, replace, retime, snapTime, split, timecode, trim } from './edit.ts'

const empty: Project = { id: 'test', name: '剪辑测试', revision: 0, width: 1920, height: 1080, fps: 25, tracks: [] }
const asset: Asset = { id: 'v', kind: 'video', name: 'v', source: 'import', tags: [], size: 100, width: 480, height: 270,
  durationMs: 2400, codec: 'h264', createdAt: 1, hasAudio: true, waveform: [], thumb: false, proxy: false }

test('连续追加允许首尾相接，间隙保留，重叠与越界拒绝，旧工程不变', () => {
  const one = appendAsset(empty, asset)
  const two = appendAsset(one, asset)
  assert.equal(duration(empty), 0)
  assert.equal(duration(one), 2400)
  assert.equal(duration(two), 4800)
  assert.equal(two.tracks[0].clips[1].startMs, 2400)
  assert.equal(duration(insert(one, asset, 3000).project), 5400)
  assert.throws(() => insert(one, asset, 2399), /重叠/)
  assert.throws(() => insert(empty, asset, MAX_MS - 2399), /6 小时/)
  assert.throws(() => appendAsset(empty, { ...asset, durationMs: 0 }), /时长/)
})

test('跨轨移动保留源片段标识，锁定轨道和错误类型均不能写入', () => {
  const p = addTrack(appendAsset(empty, asset), 'video')
  const [a, b] = p.tracks
  const c = a.clips[0]
  const moved = replace(p, a, c, [c], b)
  assert.deepEqual(moved.tracks[0].clips, [])
  assert.equal(moved.tracks[1].clips[0].id, c.id)
  assert.equal(reorder(moved, 0, 1).tracks[0].id, b.id)
  const locked = changeTrack(p, a, { locked: true })
  assert.throws(() => replace(locked, locked.tracks[0], c, []), /解锁/)
  assert.equal(appendAsset(locked, asset).tracks[1].clips.length, 1)
  assert.throws(() => insert(p, '标题', 0, a), /字幕/)
})

test('变速、裁剪和分割保留媒体时间，首尾不超界', () => {
  const { project, clip } = insert(empty, asset, 500)
  const t = project.tracks[0]
  const fast = retime(clip, 2)
  const cut = trim(fast, 'left', 700, 25, asset.durationMs)
  assert.equal(end(cut), 1700)
  assert.equal(cut.inMs, 400)
  assert.equal(trim(cut, 'right', 4000, 25, asset.durationMs).durationMs, 1000)
  assert.equal(trim(cut, 'left', 0, 25, asset.durationMs).inMs, 0)
  const edited = replace(project, t, clip, [cut])
  const [l, r] = split(edited, edited.tracks[0], cut, 900).tracks[0].clips
  assert.equal(end(l), r.startMs)
  assert.equal(r.inMs, 800)
  assert.notEqual(l.id, r.id)
  assert.throws(() => split(project, t, clip, 501), /一帧/)
})

test('字幕和图片无源时间偏移，吸附支持尾端，时间码可跨小时', () => {
  const p = insert(appendAsset(empty, { ...asset, kind: 'image', durationMs: 0 }), '字幕', 50).project
  assert.equal(duration(p), 5000)
  assert.equal(p.tracks[0].kind, 'subtitle')
  assert.equal(trim(p.tracks[0].clips[0], 'left', 1000, 25).inMs, 0)
  assert.equal(snapTime(190, [500], 12, 300), 200)
  assert.equal(snapTime(180, [500], 12, 300), 180)
  assert.equal(timecode(3600120, 25), '01:00:00:03')
})

test('SRT 导入独立轨道，按毫秒排序，保留多行和原轨道', () => {
  const original = insert(empty, '原字幕', 0).project
  const result = importSrt(original, '\uFEFF2\r\n00:00:01,234 --> 00:00:02,345\r\n乙\r\n\r\n1\r\n00:00:00,001 --> 00:00:01,234\r\n甲\r\nA')
  const [first, second] = result.project.tracks
  assert.equal(original.tracks.length, 1)
  assert.equal(first, original.tracks[0])
  assert.equal(result.clip, second.clips[0])
  assert.equal(result.clip.durationMs, 1233)
  const output = exportSrt([{ ...first, hidden: true }, second])
  assert.equal(output, '1\r\n00:00:00,001 --> 00:00:01,234\r\n甲\r\nA\r\n\r\n2\r\n00:00:01,234 --> 00:00:02,345\r\n乙\r\n')
  assert.equal(exportSrt(importSrt(empty, output).project.tracks), output)
  assert.throws(() => exportSrt([]), /可见字幕/)
})

test('SRT 批量拒绝空白、错误时间、超长文字、重叠和越界', () => {
  const valid = '00:00:01,000 --> 00:00:02,000\n甲'
  for (const bad of ['', '1', valid.replace('01,', '65,'), valid.replace('02,', '01,'),
    valid.replace('甲', '字'.repeat(501)), valid.replace('00:00:02', '06:00:02'), valid + '\n\n' + valid]) {
    assert.throws(() => importSrt(empty, bad))
  }
  assert.equal(empty.tracks.length, 0)
})
