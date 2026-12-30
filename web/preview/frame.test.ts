import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Clip } from '../model.ts'
import { clipAt, grade, histogram, place, sample } from './frame.ts'

const clip: Clip = { id:'a', startMs:500, durationMs:1000, inMs:100, speed:2, volume:2, opacity:.5,
  fadeInMs:800, fadeOutMs:800, x:20, y:-10, scale:.5, rotation:90,
  brightness:0, contrast:0, saturation:0, temperature:0 }

test('区间左闭右开，源时间计入变速与裁切，重叠的淡入淡出相乘', () => {
  assert.equal(sample(clip, 499), null)
  assert.deepEqual(sample(clip, 500), { seconds:.1, alpha:0, gain:0 })
  assert.deepEqual(sample(clip, 900), { seconds:.9, alpha:.1875, gain:.75 })
  assert.equal(sample(clip, 1500), null)
})

test('画面先等比适应再缩放，偏移以项目中心为原点', () => {
  assert.deepEqual(place({ width:1920, height:1080 }, clip, 400, 300),
    { x:980, y:530, width:720, height:540, angle:Math.PI / 2 })
})

test('调色只在输出时截断，保留透明度，直方图分通道计数', () => {
  const pixels = Uint8ClampedArray.of(255, 0, 0, 160, 255, 0, 0, 80)
  grade(pixels, { ...clip, contrast:100, saturation:-100, brightness:50, temperature:100 })
  assert.deepEqual(Array.from(pixels), [82,31,0,160,82,31,0,80])
  const bins = histogram(pixels)
  assert.deepEqual(bins.map(row => row.length), [256,256,256])
  assert.deepEqual([bins[0][82], bins[1][31], bins[2][0]], [2,2,2])
})

test('乱序轨道可反向定位，间隙与右端点为空', () => {
  const last = { ...clip, startMs: 1700 }
  const clips = [last, clip]
  assert.equal(clipAt(clips, 1700), last)
  assert.equal(clipAt(clips, 1500), undefined)
  assert.equal(clipAt(clips, 1499), clip)
  assert.equal(clipAt(clips, 499), undefined)
  assert.equal(clipAt(clips, 2700), undefined)
  assert.equal(clips[0], last)
})
