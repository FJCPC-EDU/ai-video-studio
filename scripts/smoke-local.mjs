// Exercise both CI phases against a private release build, with a real restart.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const data = await mkdtemp(join(tmpdir(), 'studio-local-smoke-'))
const token = randomUUID()
const windows = process.platform === 'win32'
const binary = resolve('target/release', windows ? 'studio.exe' : 'studio')
try {
  for (const phase of ['fresh', 'recover']) {
    const reservation = createServer().listen(0, '127.0.0.1')
    await once(reservation, 'listening')
    const port = reservation.address().port
    await new Promise(done => reservation.close(done))
    const env = { ...process.env, STUDIO_DATA: data, STUDIO_WEB: resolve('dist'), STUDIO_TOKEN: token,
      STUDIO_BIND: '127.0.0.1:' + port, STUDIO_TEST_PORT: String(port),
      BROWSER_CHANNEL: process.env.BROWSER_CHANNEL || (windows ? 'msedge' : '') }
    const service = spawn(binary, [], { env, windowsHide: true, stdio: 'ignore' })
    const closed = once(service, 'close')
    try {
      await once(service, 'spawn')
      const deadline = Date.now() + 15000
      while (true) {
        if (service.exitCode !== null || Date.now() > deadline) throw Error('Local studio failed to start')
        const response = await fetch('http://' + env.STUDIO_BIND + '/api/projects', {
          headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(1000)
        }).catch(() => null)
        if (response) {
          await response.body?.cancel()
          if (!response.ok) throw Error('Unexpected local server response')
          break
        }
        await delay(100)
      }
      const test = spawn(process.execPath, ['scripts/smoke.mjs', phase], { env, stdio: 'inherit', windowsHide: true })
      const [code] = await once(test, 'close')
      if (code !== 0) throw Error('Smoke failed in ' + phase)
      console.log(phase, 'passed')
    } finally {
      service.kill()
      await closed
    }
  }
} finally {
  await rm(data, { recursive: true, force: true, maxRetries: 5 })
}
