import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright-core'

export async function taskCenter(base, token, project, completed) {
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || undefined })
  const errors = []
  let releaseSave
  const get = async path => (await fetch(base + '/api' + path, { headers: { Authorization: 'Bearer ' + token } })).json()
  try {
    const page = await browser.newPage()
    page.on('pageerror', error => errors.push(error.message))
    const missing = randomUUID()
    const make = (id, kind, status, params = {}) => ({ id, kind, status, params, createdAt: Date.now(), progress: 35, result: null, error: null })
    const queued = make('fixture-queued', 'image', 'queued', { prompt: '排队图片' })
    const running = make('fixture-running', 'video', 'running', { prompt: '运行视频' })
    const failed = { ...make('fixture-failed', 'image', 'failed'), error: '测试失败原因' }
    const cancelled = make('fixture-cancelled', 'process', 'cancelled')
    const result = { ...completed, result: { assetIds: [...completed.result.assetIds, missing] } }
    let rows = [result, queued, running, failed, cancelled, ...Array.from({ length: 35 }, (_, i) => make('fixture-' + i, 'process', 'succeeded'))]
    let failRefresh = false
    let cancelCount = 0, retryCount = 0, resultReads = 0
    let failRetry = true
    await page.route('**/api/jobs', route => route.fulfill(failRefresh
      ? { status: 503, json: { error: '任务刷新暂时失败' } } : { json: rows }))
    page.on('request', request => { if (new URL(request.url()).pathname === '/api/assets/' + missing) resultReads++ })
    await page.route('**/api/jobs/fixture-queued/cancel', async route => {
      cancelCount++; rows = rows.map(job => job.id === queued.id ? { ...job, status: 'cancelled' } : job)
      await route.fulfill({ json: rows.find(job => job.id === queued.id) })
    })
    await page.route('**/api/jobs/fixture-failed/retry', async route => {
      retryCount++
      if (failRetry) return route.fulfill({ status: 503, json: { error: '测试重试失败' } })
      const retried = make('fixture-retried', 'image', 'queued', { prompt: '重试图片' })
      rows = [retried, ...rows]; await route.fulfill({ json: retried })
    })
    await page.goto(base + '/#token=' + encodeURIComponent(token))
    await page.getByRole('button', { name: '任务中心', exact: true }).click()
    const center = page.getByRole('region', { name: '任务中心', exact: true })
    await center.locator('article').first().waitFor()
    assert.equal(await center.locator('article').count(), 30)
    assert.equal(resultReads, 0, 'closed results do not fetch asset metadata')
    await center.getByRole('button', { name: '加载更多任务' }).click()
    assert.equal(await center.locator('article').count(), 40)
    await center.getByLabel('任务类型').selectOption('video')
    assert.equal(await center.locator('article').count(), 1)
    await center.getByLabel('任务状态').selectOption('failed')
    await center.getByText('没有匹配的任务', { exact: true }).waitFor()
    await center.getByLabel('任务类型').selectOption('')
    await center.getByText('测试失败原因', { exact: true }).waitFor()
    await center.getByRole('button', { name: '重试任务', exact: true }).click()
    await page.getByText('测试重试失败', { exact: true }).waitFor()
    assert.equal(await center.locator('article').count(), 1, 'failed retry keeps original row')
    failRetry = false
    await center.getByRole('button', { name: '重试任务', exact: true }).click()
    await page.getByText('已创建重试任务', { exact: true }).waitFor()
    assert.equal(retryCount, 2)
    await center.getByLabel('任务状态').selectOption('active')
    await center.getByRole('article', { name: '图片生成 排队图片', exact: true }).getByRole('button', { name: '取消任务' }).click()
    await page.getByText('已提交取消请求', { exact: true }).waitFor()
    assert.equal(cancelCount, 1)
    assert.equal(await center.getByRole('article', { name: '图片生成 排队图片', exact: true }).count(), 0)
    await center.getByLabel('任务状态').selectOption('succeeded')
    await center.getByLabel('任务类型').selectOption('export')
    const card = center.locator('article').first()
    await card.locator('summary').click()
    await card.getByText('部分结果已删除或暂时无法读取。', { exact: false }).waitFor()
    assert.equal(resultReads, 1)
    const downloaded = page.waitForEvent('download')
    await card.getByRole('link', { name: /^下载 / }).click()
    const file = await downloaded
    assert.equal(await file.failure(), null, 'completed result can be downloaded')
    failRefresh = true
    await center.getByRole('button', { name: '刷新任务' }).click()
    await page.getByText('任务刷新暂时失败', { exact: true }).waitFor()
    assert.equal(await center.locator('article').count(), 1, 'refresh failure keeps previous results')
    failRefresh = false
    rows = []
    await center.getByRole('button', { name: '刷新任务' }).click()
    await center.getByText('还没有任务，生成素材或导出成片后可在这里查看', { exact: true }).waitFor()
    rows = [result]
    await center.getByRole('button', { name: '刷新任务' }).click()
    await center.locator('article').waitFor()
    for (const width of [390, 768, 1280]) {
      await page.setViewportSize({ width, height: 844 })
      assert.ok(await center.evaluate(element => element.scrollWidth <= element.clientWidth), 'task center fits width ' + width)
    }
    await page.getByRole('button', { name: '切换主题' }).click()
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'light')
    await center.getByRole('button', { name: '返回剪辑台' }).click()
    await page.getByRole('region', { name: '时间线', exact: true }).waitFor()

    const actual = await browser.newPage()
    actual.on('pageerror', error => errors.push(error.message))
    await actual.goto(base + '/#token=' + encodeURIComponent(token))
    await actual.locator('.project-name').click()
    await actual.getByRole('dialog', { name: '切换工程' }).getByRole('button', { name: project.name, exact: true }).click()
    await actual.locator('.project-name[aria-expanded=false]').waitFor()
    const path = '/api/projects/' + project.id
    let exports = 0
    const savedRevisions = []
    actual.on('request', request => { if (new URL(request.url()).pathname === '/api/jobs' && request.method() === 'POST') exports++ })
    actual.on('response', response => { if (new URL(response.url()).pathname === path && response.request().method() === 'PUT' && response.ok()) savedRevisions.push(response) })
    const blocked = Promise.withResolvers()
    releaseSave = blocked.resolve
    const saving = actual.waitForRequest(request => new URL(request.url()).pathname === path && request.method() === 'PUT')
    await actual.route('**' + path, async route => { if (route.request().method() === 'PUT') await blocked.promise; await route.continue() })
    await actual.getByRole('button', { name: '文字', exact: true }).click()
    await actual.locator('.ed-bin').getByLabel('字幕内容', { exact: true }).fill('导出保存保护')
    await actual.getByRole('button', { name: '在播放头添加字幕', exact: true }).click()
    await saving
    await actual.locator('.ed-inspector').getByLabel('字幕内容', { exact: true }).fill('导出保存保护：最新修改')
    await actual.locator('.ed-inspector').getByLabel('字幕内容', { exact: true }).blur()
    await actual.getByRole('button', { name: '导出', exact: true }).click()
    const dialog = actual.getByRole('dialog', { name: '导出成片' })
    await dialog.getByLabel('宽度').fill('320')
    await dialog.getByLabel('高度').fill('180')
    await dialog.getByLabel('优先使用硬件编码器（失败时自动回退）').uncheck()
    await dialog.getByRole('button', { name: '加入队列', exact: true }).click()
    const pending = dialog.getByRole('button', { name: '正在保存并提交…', exact: true })
    assert.ok(await pending.isDisabled())
    await pending.dispatchEvent('click')
    assert.equal(exports, 0, 'no export before successful save')
    const submitted = actual.waitForResponse(response => new URL(response.url()).pathname === '/api/jobs' && response.request().method() === 'POST' && response.ok())
    releaseSave(); releaseSave = undefined
    const exported = await (await submitted).json()
    assert.equal(exports, 1, 'repeated click submits once')
    assert.equal(savedRevisions.length, 2, 'drain edits made during the first save before exporting')
    const latest = await get('/projects/' + project.id)
    assert.equal(exported.params.projectRevision, latest.revision)
    assert.equal(exported.params.projectName, latest.name)
    assert.ok(latest.tracks.some(track => track.clips.some(clip => clip.text === '导出保存保护：最新修改')))
    await actual.unroute('**' + path)
    await actual.getByRole('button', { name: '任务中心', exact: true }).click()
    await actual.getByRole('region', { name: '任务中心', exact: true }).getByText(latest.name + ' · 修订 ' + latest.revision, { exact: true }).waitFor()
    await actual.getByRole('button', { name: '返回剪辑台' }).click()
    await actual.route('**' + path, route => route.request().method() === 'PUT'
      ? route.fulfill({ status: 409, json: { error: '测试保存冲突' } }) : route.continue())
    await actual.getByLabel('添加轨道').selectOption('subtitle')
    await actual.getByRole('button', { name: '导出', exact: true }).click()
    await actual.getByRole('button', { name: '加入队列', exact: true }).click()
    await actual.getByText('测试保存冲突', { exact: true }).waitFor()
    assert.equal(exports, 1, 'save conflict never creates an export')
    assert.ok(await actual.getByRole('button', { name: '加入队列', exact: true }).isEnabled())
    assert.deepEqual(errors, [])
    console.log('任务中心：筛选、分页、空列表、错误恢复、取消、重试、按需读取、下载、窄屏、主题与导出保存保护通过')
  } finally {
    releaseSave?.()
    await browser.close()
  }
}
