import type { Clip, Project } from '../model'
import { grade, place } from './frame'

type Layer = {
  source: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement
  box: ReturnType<typeof place>
  alpha: number
  color?: Clip
}

const vertex = `#version 300 es
uniform vec2 resolution;
uniform vec4 box;
uniform vec2 turn;
out vec2 uv;
void main() {
  uv = vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1));
  vec2 point = (uv - 0.5) * box.zw;
  vec2 pos = box.xy + mat2(turn.x, turn.y, -turn.y, turn.x) * point;
  gl_Position = vec4((pos/resolution * 2.0 - 1.0) * vec2(1.0, -1.0), 0.0, 1.0);
}`
const fragment = `#version 300 es
precision highp float;
uniform sampler2D imageData;
uniform vec4 color;
uniform float opacity;
in vec2 uv;
out vec4 pixel;
void main() {
  vec4 src = texture(imageData, uv);
  vec3 rgb = (src.rgb - 0.5) * color.x + 0.5;
  float y = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
  rgb = mix(vec3(y), rgb, color.y) + color.z + vec3(color.w, 0.0, -color.w);
  pixel = vec4(clamp(rgb, 0.0, 1.0), src.a * opacity);
}`

function gpu(canvas: HTMLCanvasElement) {
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false })
  if (!gl) return null
  const program = gl.createProgram(), texture = gl.createTexture()
  function dispose() {
    gl!.deleteTexture(texture)
    gl!.deleteProgram(program)
    gl!.getExtension('WEBGL_lose_context')?.loseContext()
  }
  try {
    if (!program || !texture) throw Error('显存不足')
    for (const [kind, code] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
      const shader = gl.createShader(kind)
      if (!shader) throw Error('无法创建着色器')
      gl.shaderSource(shader, code)
      gl.compileShader(shader)
      gl.attachShader(program, shader)
      gl.deleteShader(shader)
    }
    gl.linkProgram(program)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program) || '着色器链接失败')
    gl.useProgram(program)
    gl.bindTexture(gl.TEXTURE_2D, texture)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
    gl.clearColor(0, 0, 0, 1)
    const location = (name: string) => gl.getUniformLocation(program, name)
    const resolution = location('resolution'), box = location('box'), turn = location('turn')
    const opacity = location('opacity'), color = location('color')
    return {
      dispose,
      begin(p: Project) {
        gl.viewport(0, 0, canvas.width, canvas.height)
        gl.clear(gl.COLOR_BUFFER_BIT)
        gl.uniform2f(resolution, p.width, p.height)
      },
      draw({ source, box: b, color: c, alpha }: Layer) {
        gl.uniform4f(box, b.x, b.y, b.width, b.height)
        gl.uniform2f(turn, Math.cos(b.angle), Math.sin(b.angle))
        gl.uniform1f(opacity, alpha)
        if (c) gl.uniform4f(color, 1 + c.contrast / 100, 1 + c.saturation / 100, c.brightness / 255, c.temperature / 500)
        else gl.uniform4f(color, 1, 1, 0, 0)
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source)
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
      },
      failed: () => gl.isContextLost() || gl.getError() !== gl.NO_ERROR,
    }
  } catch (error) {
    dispose()
    console.warn(error)
    return null
  }
}

export function compositor(output: HTMLCanvasElement, fallback: () => void) {
  const target = output.getContext('2d', { alpha: false })!
  const surface = document.createElement('canvas')
  const scratch = document.createElement('canvas')
  const pen = scratch.getContext('2d', { willReadFrequently: true })!
  let device: ReturnType<typeof gpu> | undefined

  function cpu(p: Project, { source, box, alpha, color }: Layer) {
    const adjust = color && (color.brightness || color.contrast || color.saturation || color.temperature)
    const ctx = adjust ? pen : target
    if (adjust) pen.clearRect(0, 0, scratch.width, scratch.height)
    ctx.save()
    ctx.scale(output.width / p.width, output.height / p.height)
    ctx.translate(box.x, box.y)
    ctx.rotate(box.angle)
    if (!adjust) ctx.globalAlpha = alpha
    ctx.drawImage(source, -box.width / 2, -box.height / 2, box.width, box.height)
    ctx.restore()
    if (adjust && color) {
      const image = pen.getImageData(0, 0, scratch.width, scratch.height)
      grade(image.data, color)
      pen.putImageData(image, 0, 0)
      target.globalAlpha = alpha
      target.drawImage(scratch, 0, 0)
      target.globalAlpha = 1
    }
  }

  function subtitle(p: Project, c: Clip, alpha: number): Layer {
    pen.clearRect(0, 0, scratch.width, scratch.height)
    const size = Math.max(1, Math.round(scratch.height * .06 * c.scale))
    pen.font = `${size}px "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", sans-serif`
    pen.textBaseline = 'bottom'
    pen.textAlign = 'center'
    pen.lineJoin = 'round'
    pen.lineWidth = Math.max(1, Math.round(size / 18)) * 2
    pen.fillStyle = 'white'
    pen.strokeStyle = 'black'
    const x = scratch.width * (.5 + c.x / p.width)
    let y = scratch.height * (.9 + c.y / p.height)
    for (const line of (c.text ?? '').split(/\r?\n/).reverse()) {
      pen.strokeText(line, x, y)
      pen.fillText(line, x, y)
      y -= size * 1.15
    }
    return { source: scratch, alpha, box: { x: p.width / 2, y: p.height / 2, width: p.width, height: p.height, angle: 0 } }
  }

  return {
    paint(p: Project, layers: (Layer | { caption: Clip; alpha: number })[]) {
      const scale = Math.min(1, 1280 / p.width, 720 / p.height)
      const w = Math.max(1, Math.round(p.width * scale)), h = Math.max(1, Math.round(p.height * scale))
      if (surface.width !== w || surface.height !== h || output.width !== w || output.height !== h) {
        for (const canvas of [output, surface, scratch]) { canvas.width = w; canvas.height = h }
      }
      if (layers.length && device === undefined) {
        device = gpu(surface)
        if (!device) fallback()
      }
      const resolve = (l: typeof layers[number]) => 'caption' in l ? subtitle(p, l.caption, l.alpha) : l
      if (device) {
        try {
          device.begin(p)
          for (const l of layers) device.draw(resolve(l))
          if (!device.failed()) { target.drawImage(surface, 0, 0); return }
        } catch (error) { console.warn(error) }
        device.dispose()
        device = null
        fallback()
      }
      target.fillStyle = '#000'
      target.fillRect(0, 0, w, h)
      for (const l of layers) cpu(p, resolve(l))
    },
    dispose() { device?.dispose(); scratch.width = surface.width = 0 },
  }
}
