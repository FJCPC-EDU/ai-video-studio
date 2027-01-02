// Run against a newly created CI volume. No access to the database or server filesystem.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createWriteStream, openAsBlob } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { taskCenter } from './task-center.mjs'

const base = 'http://127.0.0.1:' + (process.env.STUDIO_TEST_PORT || '8787')
const token = process.env.STUDIO_TOKEN
assert.ok(token)
const auth = { Authorization: `Bearer ${token}` }
async function request(path, init = {}) {
  const response = await fetch(base + '/api' + path, {
    signal: AbortSignal.timeout(120_000), ...init, headers: { ...auth, ...init.headers },
  })
  assert.ok(response.ok, `${path}: HTTP ${response.status}`)
  return response
}
async function get(path) { return (await request(path)).json() }
async function save(method, path, body) {
  return (await request(path, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })).json()
}

async function empty() {
  assert.equal((await get('/assets')).total, 0)
  for (const path of ['/projects', '/jobs', '/assistant/history']) assert.deepEqual(await get(path), [], path)
}

async function firstLaunch() {
  assert.equal((await fetch(`${base}/api/projects`)).status, 401)
  await empty()
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || undefined })
  const errors = []
  try {
    const page = await browser.newPage()
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(base)
    await page.getByRole('button', { name: '连接工作室', exact: true }).waitFor()
    // A fresh browser context simulates the desktop WebView receiving the fragment.
    const desktop = await browser.newPage()
    desktop.on('pageerror', error => errors.push(error.message))
    const reads = ['session', 'project-summaries', 'assets'].map(path => desktop.waitForResponse(response =>
      new URL(response.url()).pathname === `/api/${path}` && response.ok()))
    await desktop.goto(`${base}/#token=${encodeURIComponent(token)}`)
    await Promise.all(reads)
    assert.ok(!desktop.url().includes(token), 'session fragment should be cleared')
    for (const name of ['素材库', 'AI 创作', '剪辑台']) {
      await desktop.getByRole('button', { name, exact: true }).first().click()
    }
    await desktop.reload()
    await desktop.getByRole('button', { name: '剪辑台', exact: true }).first().waitFor()
    await empty()
    assert.deepEqual(errors, [])
  } finally { await browser.close() }
}

const ff = (tool, ...args) => execFileSync(tool, ['-v', 'error', ...args], { timeout: 60_000 })
async function download(path, output) {
  await pipeline((await request(path)).body, createWriteStream(output))
  return JSON.parse(ff('ffprobe', '-show_streams', '-of', 'json', output)).streams
}

async function importAndSave(dir) {
  const sample = join(dir, 'source.mp4')
  ff('ffmpeg', '-f', 'lavfi', '-i', 'color=red:size=960x540:rate=30', '-f', 'lavfi', '-i',
    'sine=frequency=440:sample_rate=48000', '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', sample)
  const body = new FormData()
  body.append('file', await openAsBlob(sample, { type: 'video/mp4' }), 'source.mp4')
  const asset = await (await request('/assets', { method: 'POST', body })).json()
  assert.equal(asset.kind, 'video')
  assert.ok(asset.hasAudio && asset.thumb && asset.proxy)
  const proxy = await download(`/assets/${asset.id}/proxy`, join(dir, 'proxy.mp4'))
  const video = proxy.find(s => s.codec_type === 'video')
  assert.ok(video.height > 0 && video.height <= 480)
  const partial = await request(`/assets/${asset.id}/file`, { headers: { Range: 'bytes=0-15' } })
  assert.equal(partial.status, 206)
  assert.equal((await partial.arrayBuffer()).byteLength, 16)

  const clip = {
    id: randomUUID(), assetId: asset.id, inMs: 500, startMs: 500, durationMs: 1000,
    speed: 1, volume: 1, opacity: 1, scale: 1, x: 0, y: 0, rotation: 0, fadeInMs: 0,
    fadeOutMs: 0, brightness: 0, contrast: 0, saturation: 0, temperature: 0,
  }
  const project = {
    id: randomUUID(), name: '剪辑恢复检查', revision: 0, width: 1920, height: 1080, fps: 30,
    tracks: [{ id: randomUUID(), name: '视频', kind: 'video', locked: false, muted: false, hidden: false, clips: [clip] }],
  }
  const saved = await save('PUT', `/projects/${project.id}`, project)
  assert.equal(saved.revision, 0)
  assert.equal(saved.tracks[0].clips[0].assetId, asset.id)
}

async function projectSwitcher() {
  const source = (await get('/projects')).find(project => project.name === '剪辑恢复检查')
  assert.ok(source)
  const id = randomUUID()
  await save('PUT', `/projects/${id}`, { ...source, id, name: '工程切换检查', revision: 0,
    tracks: [{ ...source.tracks[0], id: randomUUID(), clips: [] }] })
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || undefined })
  const errors = []
  try {
    const page = await browser.newPage()
    page.on('pageerror', error => errors.push(error.message))
    const loaded = page.waitForResponse(response => new URL(response.url()).pathname === '/api/project-summaries' && response.ok())
    await page.goto(`${base}/#token=${encodeURIComponent(token)}`)
    await loaded
    await page.locator('.project-name').click()
    await page.getByRole('dialog', { name: '切换工程' }).getByRole('button', { name: '剪辑恢复检查' }).click()
    await page.locator('.project-name[aria-expanded=false]').filter({ hasText: '剪辑恢复检查' }).waitFor()
    await page.getByRole('button', { name: '素材库', exact: true }).first().click()
    await page.getByLabel('素材类型').selectOption('audio')
    await page.getByText('没有匹配的素材').waitFor()
    await page.getByRole('button', { name: '剪辑台', exact: true }).click()
    await page.locator('.ed-card').filter({ hasText: 'source.mp4' }).waitFor()
    await page.getByRole('button', { name: '文字', exact: true }).click()
    const srt = '1\r\n00:00:00,123 --> 00:00:00,567\r\n开场\r\n第一行\r\n\r\n2\r\n00:00:00,567 --> 00:00:01,000\r\n结束\r\n'
    const chooser = page.waitForEvent('filechooser')
    await page.getByRole('button', { name: '导入 SRT' }).click()
    await (await chooser).setFiles({ name: '字幕.srt', mimeType: 'application/x-subrip', buffer: Buffer.from(srt) })
    const undo = page.getByTitle('撤销 Ctrl/⌘ Z')
    await page.locator('button[title^="撤销"]:enabled').waitFor()
    const download = page.waitForEvent('download')
    await page.getByRole('button', { name: '导出 SRT' }).click()
    assert.equal(await readFile(await (await download).path(), 'utf8'), srt)
    await undo.click()
    assert.ok(await undo.isDisabled())
    await page.getByRole('button', { name: '素材库', exact: true }).first().click()
    await page.getByLabel('搜索素材').fill('source')
    await page.getByLabel('素材排序').selectOption('size')
    const query = page.waitForResponse(response => {
      const url = new URL(response.url())
      return url.pathname === '/api/assets' && url.searchParams.get('kind') === 'video' &&
        url.searchParams.get('sort') === 'size' && url.searchParams.get('q') === 'source' && response.ok()
    })
    await page.getByLabel('素材类型').selectOption('video')
    await query
    await page.getByRole('button', { name: '选择素材 source.mp4' }).waitFor()
    await page.getByLabel('搜索素材').fill('missing')
    await page.getByText('没有匹配的素材').waitFor()
    await page.getByRole('button', { name: '重置筛选' }).click()
    await page.getByRole('button', { name: '选择素材 source.mp4' }).waitFor()
    assert.equal(await page.getByLabel('素材类型').inputValue(), '')
    assert.equal(await page.getByLabel('素材排序').inputValue(), 'newest')
    assert.equal(await page.getByLabel('搜索素材').inputValue(), '')
    const sample = (await get('/assets')).items[0]
    const rows = Array.from({ length: 49 }, (_, i) => ({ ...sample, id: String(i), name: 'clip-' + i, thumb: false }))
    await page.route('**/api/assets?*', route => {
      const params = new URL(route.request().url()).searchParams
      if (params.get('q') !== 'clip') return route.continue()
      const offset = Number(params.get('offset'))
      return route.fulfill({ json: { items: rows.slice(offset, offset + Number(params.get('limit'))), total: rows.length } })
    })
    await page.getByLabel('搜索素材').fill('clip')
    await page.getByRole('button', { name: '加载更多' }).click()
    await page.getByRole('button', { name: '选择素材 clip-48' }).waitFor()
    assert.equal(await page.locator('.library-card').count(), 49)
    await page.setViewportSize({ width: 390, height: 844 })
    assert.ok(await page.locator('.library-page').evaluate(el => el.scrollWidth <= el.clientWidth))
    await page.getByLabel('素材类型').selectOption('audio')
    await page.getByRole('button', { name: '加载更多' }).waitFor()
    assert.equal(await page.locator('.library-card').count(), 48)
    await page.setViewportSize({ width: 1280, height: 720 })
    const restored = page.waitForResponse(response => new URL(response.url()).pathname === '/api/project-summaries' && response.ok())
    await page.reload()
    await restored
    await page.getByRole('button', { name: '剪辑恢复检查' }).waitFor()
    assert.deepEqual(errors, [])
  } finally { await browser.close() }
}

async function projectCopy() {
  const source = (await get('/projects')).find(item => item.name === '剪辑恢复检查')
  assert.ok(source)
  const copyPath = '/api/projects/' + source.id + '/duplicate'
  const stale = await fetch(base + copyPath, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ revision: source.revision + 1 }),
  })
  assert.equal(stale.status, 409)
  assert.equal((await get('/project-summaries')).length, 2)

  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || undefined })
  try {
    const page = await browser.newPage()
    await page.goto(base + '/#token=' + encodeURIComponent(token))
    await page.locator('.project-name').click()
    await page.getByRole('dialog', { name: '切换工程' }).getByRole('button', { name: source.name, exact: true }).click()
    await page.locator('.project-name[aria-expanded=false]').filter({ hasText: source.name }).waitFor()
    await page.locator('.project-name').click()
    const created = page.waitForResponse(response => new URL(response.url()).pathname === copyPath && response.ok())
    await page.getByRole('dialog', { name: '切换工程' }).getByRole('button', { name: '复制当前工程' }).click()
    const copy = await (await created).json()
    assert.notEqual(copy.id, source.id)
    assert.deepEqual(copy, { ...source, id: copy.id, name: source.name + ' 副本', revision: 0 })
    await page.locator('.project-name').filter({ hasText: source.name }).waitFor()
    assert.deepEqual((await get('/project-summaries')).find(item => item.id === copy.id), { id: copy.id, name: copy.name })

    const changed = { ...copy, name: '副本已独立编辑', tracks: [{ ...copy.tracks[0], clips: [] }] }
    await save('PUT', '/projects/' + copy.id, changed)
    const opened = page.waitForResponse(response => new URL(response.url()).pathname === '/api/projects/' + copy.id && response.ok())
    await page.getByRole('dialog', { name: '切换工程' }).getByRole('button', { name: copy.name, exact: true }).click()
    await opened
    await page.locator('.project-name[aria-expanded=false]').filter({ hasText: changed.name }).waitFor()
    assert.deepEqual(await get('/projects/' + source.id), source)
    // Keep the original media reference in the copy for the restart check.
    await save('PUT', '/projects/' + copy.id, { ...copy, revision: 1 })
  } finally { await browser.close() }
}

async function projectMenu() {
  const source = (await get('/projects'))[0]
  const names = ['回归工程 10', '回归工程 2', 'Alpha', '同名工程', '同名工程', '长'.repeat(120),
    ...Array.from({ length: 40 }, (_, index) => '列表检查 ' + index)]
  const fixtures = []
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || undefined })
  const errors = []
  let releaseSave
  try {
    for (const name of names) fixtures.push(await save('POST', '/projects', { ...source, id: randomUUID(), name,
      tracks: [{ ...source.tracks[0], id: randomUUID(), clips: [] }] }))
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    page.on('pageerror', error => errors.push(error.message))
    const reads = [], scripts = []
    page.on('request', request => {
      const path = new URL(request.url()).pathname
      if (request.method() === 'GET' && /^\/api\/projects\//.test(path)) reads.push(path)
      if (request.resourceType() === 'script') scripts.push(path)
    })
    await page.goto(base + '/#token=' + encodeURIComponent(token))
    const trigger = page.locator('.project-name')
    await trigger.waitFor()
    assert.equal(reads.length, 1, 'startup reads only the active timeline')
    assert.ok(!scripts.some(path => /\/(Generate|Settings|Assistant)-/.test(path)), 'AI panels are deferred')
    await trigger.click()
    const menu = page.getByRole('dialog', { name: '切换工程' })
    const search = menu.getByLabel('搜索工程')
    const list = menu.getByRole('group', { name: '工程列表' })
    assert.ok(await search.evaluate(element => element === document.activeElement))
    assert.equal(await list.locator('[aria-current=page]').count(), 1)
    assert.ok(await list.evaluate(element => element.scrollHeight > element.clientHeight))
    await list.evaluate(element => { element.scrollTop = element.scrollHeight })
    assert.ok(await menu.getByRole('button', { name: '新建工程', exact: true }).evaluate(element => element.getBoundingClientRect().bottom <= innerHeight))
    await menu.getByLabel('工程排序').selectOption('name')
    assert.equal(await list.evaluate(element => element.scrollTop), 0)
    await search.fill('  aLPHa  ')
    assert.deepEqual(await list.getByRole('button').allTextContents(), ['Alpha'])
    await search.fill('回归工程')
    await menu.getByLabel('工程排序').selectOption('name')
    assert.deepEqual(await list.getByRole('button').allTextContents(), ['回归工程 2', '回归工程 10'])
    await search.fill('同名工程')
    assert.equal(await list.getByRole('button').count(), 2, 'duplicate names remain separate')
    await search.fill('没有这个工程')
    await menu.getByText('没有匹配的工程', { exact: true }).waitFor()
    await menu.getByRole('button', { name: '清空工程搜索' }).click()
    assert.equal(await search.inputValue(), '')
    assert.ok(await search.evaluate(element => element === document.activeElement))
    assert.equal(reads.length, 1, 'search and sorting never fetch timelines')
    await search.dispatchEvent('keydown', { key: 'Escape', isComposing: true })
    assert.equal(await menu.count(), 1, 'IME candidate cancellation keeps the panel open')
    await search.press('Escape')
    assert.equal(await menu.count(), 0)
    assert.ok(await trigger.evaluate(element => element === document.activeElement))
    await trigger.press('Enter')
    await menu.getByRole('button', { name: '新建工程', exact: true }).focus()
    await page.keyboard.press('Tab')
    assert.equal(await menu.count(), 0, 'Tab outside closes the panel')
    await trigger.click()
    await page.getByRole('button', { name: '切换主题', exact: true }).click()
    assert.equal(await menu.count(), 0, 'outside click closes the panel')
    for (const width of [360, 390, 768]) {
      await page.setViewportSize({ width, height: 844 })
      await trigger.click()
      const box = await menu.boundingBox()
      assert.ok(box.x >= 0 && box.x + box.width <= width && box.y + box.height <= 844, 'menu fits narrow viewport')
      assert.ok(await menu.getByRole('button', { name: '新建工程', exact: true }).evaluate(element => element.getBoundingClientRect().bottom <= innerHeight))
      await menu.getByLabel('搜索工程').press('Escape')
    }
    await page.setViewportSize({ width: 1280, height: 800 })
    await trigger.click()
    await search.fill('回归工程 10')
    const target = fixtures[0]
    const path = '/api/projects/' + target.id
    await page.route('**' + path, route => route.fulfill({ status: 500, json: { error: 'fixture open failure' } }))
    const previous = await trigger.textContent()
    await list.getByRole('button', { name: target.name, exact: true }).click()
    await page.getByText('fixture open failure', { exact: true }).waitFor()
    assert.equal(await trigger.textContent(), previous)
    assert.equal(await search.inputValue(), target.name, 'failed switch keeps the query')
    await page.unroute('**' + path)
    await list.getByRole('button', { name: target.name, exact: true }).click()
    await page.locator('.project-name[aria-expanded=false]').filter({ hasText: target.name }).waitFor()
    assert.equal(await menu.count(), 0)

    const held = page.waitForRequest(request => new URL(request.url()).pathname === path && request.method() === 'PUT')
    const released = Promise.withResolvers()
    releaseSave = released.resolve
    await page.route('**' + path, async route => {
      if (route.request().method() === 'PUT') await released.promise
      await route.continue()
    })
    await page.getByRole('button', { name: '文字', exact: true }).click()
    await page.getByLabel('字幕内容', { exact: true }).fill('保存保护回归')
    await page.getByRole('button', { name: '在播放头添加字幕', exact: true }).click()
    await held
    const readsBefore = reads.length
    await trigger.click()
    await search.fill('回归工程 2')
    await list.getByRole('button', { name: '回归工程 2', exact: true }).click()
    await page.getByText('当前工程尚未保存，请稍后切换', { exact: true }).waitFor()
    assert.equal(reads.length, readsBefore, 'unsaved changes block the next timeline request')
    assert.equal(await trigger.textContent(), target.name)
    await menu.getByRole('button', { name: '复制当前工程', exact: true }).click()
    await page.getByText('当前工程尚未保存，请稍后复制', { exact: true }).waitFor()
    await menu.getByRole('button', { name: '新建工程', exact: true }).click()
    await page.getByText('当前工程尚未保存，请稍后新建', { exact: true }).waitFor()
    const saved = page.waitForResponse(response => new URL(response.url()).pathname === path && response.request().method() === 'PUT' && response.ok())
    releaseSave()
    await saved
    await search.fill('')
    await menu.getByLabel('工程排序').selectOption('recent')
    assert.equal(await list.getByRole('button').first().textContent(), target.name, 'saved project moves to the top')
    await search.press('Escape')
    await page.reload()
    await trigger.click()
    assert.equal(await list.getByRole('button').first().textContent(), target.name, 'recent order survives reload')
    await search.press('Escape')

    await page.getByRole('button', { name: 'AI 创作', exact: true }).click()
    await page.locator('.ai-generate').waitFor()
    await page.getByRole('button', { name: '模型与渠道设置', exact: true }).click()
    await page.getByLabel('选择渠道', { exact: true }).waitFor()
    await page.getByRole('button', { name: '关闭设置', exact: true }).click()
    await page.getByRole('button', { name: 'AI 助手', exact: true }).click()
    await page.getByLabel('消息', { exact: true }).waitFor()
    for (const name of ['Generate', 'Settings', 'Assistant']) assert.ok(scripts.some(path => path.includes('/' + name + '-')))
    assert.deepEqual(errors, [])
    await page.getByRole('button', { name: '关闭助手', exact: true }).click()
    await trigger.click()
    await search.fill('没有这个工程')
    const created = page.waitForResponse(response => new URL(response.url()).pathname === '/api/projects' && response.request().method() === 'POST' && response.ok())
    await menu.getByRole('button', { name: '新建工程', exact: true }).click()
    fixtures.push(await (await created).json())
    await page.locator('.project-name[aria-expanded=false]').filter({ hasText: '未命名工程' }).waitFor()
    const offline = await browser.newPage()
    await offline.route('**/assets/Generate-*.js', route => route.abort())
    await offline.goto(base + '/#token=' + encodeURIComponent(token))
    await offline.getByRole('button', { name: 'AI 创作', exact: true }).click()
    await offline.getByRole('alert').filter({ hasText: '界面加载失败' }).waitFor()
    await offline.getByRole('button', { name: '剪辑台', exact: true }).click()
    await offline.getByRole('region', { name: '时间线', exact: true }).waitFor()
    console.log('工程菜单：搜索、自然排序、重复名称、焦点、长列表、窄屏、切换失败、保存保护与按需加载通过')
  } finally {
    releaseSave?.()
    await browser.close()
    for (const project of fixtures) await request('/projects/' + project.id, { method: 'DELETE' })
  }
}

async function recoverAndExport(dir) {
  const projects = await get('/projects')
  assert.equal(projects.length, 3)
  const copy = projects.find(item => item.name === '剪辑恢复检查 副本')
  assert.equal(copy?.revision, 2)
  const project = projects.find(item => item.name === '剪辑恢复检查')
  assert.ok(project)
  assert.deepEqual(copy.tracks, project.tracks)
  const clip = project.tracks[0].clips[0]
  assert.equal(clip.inMs, 500)
  assert.equal(clip.assetId, (await get('/assets')).items[0].id)
  const options = { width: 1920, height: 1080, fps: 30, codec: 'h264', crf: 22, hardware: false }
  let job = await save('POST', '/jobs', { kind: 'export', requestId: randomUUID(), params: { projectId: project.id, options } })
  const deadline = Date.now() + 120_000
  while (['queued', 'running'].includes(job.status) && Date.now() < deadline) {
    await delay(500)
    job = await get(`/jobs/${job.id}`)
  }
  assert.equal(job.status, 'succeeded', job.error || job.status)
  const id = job.result.assetIds[0]
  assert.equal((await get(`/assets/${id}`)).source, 'export')
  const output = join(dir, 'final.mp4')
  const streams = await download(`/assets/${id}/file`, output)
  const video = streams.find(s => s.codec_type === 'video')
  assert.deepEqual([video.width, video.height, video.codec_name], [1920, 1080, 'h264'])
  assert.ok(Math.abs(Number(video.duration) - 1.5) < 0.05)
  assert.ok(streams.some(s => s.codec_name === 'aac'))
  const pixel = at => ff('ffmpeg', '-ss', at, '-i', output, '-frames:v', '1', '-vf', 'scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-')
  const gap = pixel('0.2')
  const [r, g, b] = pixel('0.9')
  assert.ok(gap.length === 3 && Math.max(...gap) < 15, 'black timeline gap')
  assert.ok(r > 220 && g < 25 && b < 25, 'red source frames in the exported clip')
  await taskCenter(base, token, project, job)
}

const dir = await mkdtemp(join(tmpdir(), 'studio-ci-'))
try {
  if (process.argv[2] === 'recover') await recoverAndExport(dir)
  else {
    assert.equal(process.argv[2], 'fresh')
    await firstLaunch()
    await importAndSave(dir)
    await projectSwitcher()
    await projectCopy()
    await projectMenu()
  }
} finally { await rm(dir, { recursive: true, force: true }) }
