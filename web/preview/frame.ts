import type { Clip, Project } from '../model.ts'

export function sample(c: Clip, ms: number) {
  const local = ms - c.startMs
  if (local < 0 || local >= c.durationMs) return null
  const fade = (c.fadeInMs ? Math.min(1, local / c.fadeInMs) : 1)
    * (c.fadeOutMs ? Math.min(1, (c.durationMs - local) / c.fadeOutMs) : 1)
  return { seconds: (c.inMs + local * c.speed) / 1000, alpha: fade * c.opacity, gain: fade * c.volume }
}

export function place(project: Pick<Project, 'width' | 'height'>, c: Clip, width: number, height: number) {
  const scale = Math.min(project.width / width, project.height / height) * c.scale
  return { x: project.width / 2 + c.x, y: project.height / 2 + c.y,
    width: width * scale, height: height * scale, angle: c.rotation * Math.PI / 180 }
}

export function histogram(pixels: Uint8ClampedArray) {
  const bins = Array.from({ length: 3 }, () => Array<number>(256).fill(0))
  for (let i = 0; i < pixels.length; i += 4) {
    bins[0][pixels[i]]++
    bins[1][pixels[i + 1]]++
    bins[2][pixels[i + 2]]++
  }
  return bins
}

// Match the affine transform in src/render/graph.rs. Clamp once, on output.
export function grade(pixels: Uint8ClampedArray, c: Clip) {
  const contrast = 1 + c.contrast / 100, saturation = 1 + c.saturation / 100
  const warmth = 255 * c.temperature / 500
  for (let i = 0; i < pixels.length; i += 4) {
    const r = (pixels[i] - 127.5) * contrast + 127.5
    const g = (pixels[i + 1] - 127.5) * contrast + 127.5
    const b = (pixels[i + 2] - 127.5) * contrast + 127.5
    const luma = r * .2126 + g * .7152 + b * .0722
    pixels[i] = luma + (r - luma) * saturation + c.brightness + warmth
    pixels[i + 1] = luma + (g - luma) * saturation + c.brightness
    pixels[i + 2] = luma + (b - luma) * saturation + c.brightness - warmth
  }
}
