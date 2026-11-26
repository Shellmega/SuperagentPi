import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, delimiter } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const root = fileURLToPath(new URL('../', import.meta.url))
const smoke = process.argv.includes('--smoke')
const stateDir = mkdtempSync(join(tmpdir(), 'superagentpi-launch-'))
const readyFile = join(stateDir, 'ready.json')
const stopFile = join(stateDir, 'stop')
const dataDir = smoke ? join(stateDir, 'test-data') : (process.env.SAP_ACT_DATA || join(process.env.LOCALAPPDATA, 'SuperAgentPi', 'Act'))
const portProbe = createServer()
await new Promise((ok, fail) => portProbe.once('error', fail).listen(0, '127.0.0.1', ok))
const port = portProbe.address().port
await new Promise((ok, fail) => portProbe.close(err => err ? fail(err) : ok()))
const env = { ...process.env, SAP_ACT_PORT: String(port), SAP_ACT_DATA: resolve(dataDir), SAP_ACT_TEST: '0' }
const pathKey = Object.keys(env).find(k => k.toUpperCase() === 'PATH') ?? 'PATH'
env[pathKey] = dirname(process.execPath) + delimiter + (env[pathKey] || '')
if (smoke) env.SAP_AGENT_ENABLED = '0'
const host = spawn(process.execPath, [join(root, 'desktop-lab/service/act-host.mjs'), '--ready-file', readyFile, '--shutdown-file', stopFile], {
  cwd: join(root, 'desktop-lab'), env, windowsHide: true, stdio: 'inherit',
})
const closed = new Promise((ok, fail) => host.once('error', fail).once('exit', (code, signal) => ok({code, signal})))
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
function stop() { writeFileSync(stopFile, 'stop') }
async function readReady() {
  for (let i = 0; i < 600; i++) {
    if (host.exitCode !== null || host.signalCode) throw Error('Act exited before startup.')
    if (existsSync(readyFile)) {
      let state
      try { state = JSON.parse(readFileSync(readyFile, 'utf8')) } catch {}
      if (state?.baseUrl) return state
    }
    await delay(200)
  }
  throw Error('Act startup timed out.')
}
async function checkDelivery(base) {
  const headers = { Origin: 'file://', 'content-type': 'application/json' }
  const res = await fetch(base + '/v1/act/inputs', { method: 'POST', headers, signal: AbortSignal.timeout(60000),
    body: JSON.stringify({ requestId: 'release-' + randomUUID(), text: '打开月报就白屏。\n导出的金额少一列。' }) })
  const receipt = await res.json()
  if (!res.ok || !receipt.operationId) throw Error('Smoke submission failed: ' + res.status)
  for (let i = 0; i < 90; i++) {
    const r = await fetch(base + '/v1/act/operations/' + encodeURIComponent(receipt.operationId) + '/result', { headers, signal: AbortSignal.timeout(10000) })
    const result = await r.json()
    if (r.ok && result.state === 'ready' && result.body && result.operationId === receipt.operationId) {
      const body = Buffer.from(result.body, 'utf8')
      if (body.length !== result.bytes || createHash('sha256').update(body).digest('hex') !== result.digest) throw Error('Result digest mismatch')
      console.log('Portable delivery OK', receipt.operationId, body.length, result.digest)
      return
    }
    if (r.status !== 202) throw Error('Unexpected result response ' + r.status)
    await delay(500)
  }
  throw Error('Result timed out.')
}
try {
  const state = await readReady()
  if (state.stage !== 'executor-ready') throw Error(state.stageReason || 'Executor is not ready.')
  const page = pathToFileURL(join(root, 'desktop-lab/demo/工作台.html'))
  page.searchParams.set('act', state.baseUrl)
  console.log('工作台 ' + page.href + '\n数据目录 ' + dataDir)
  if (smoke) {
    await checkDelivery(state.baseUrl)
  } else {
    const edge = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA]
      .filter(Boolean).map(dir => join(dir, 'Microsoft/Edge/Application/msedge.exe')).find(existsSync)
    if (edge) {
      const browser = spawn(edge, [page.href], { detached: true, stdio: 'ignore' })
      browser.on('error', () => console.log('请复制上方地址到浏览器。'))
      browser.unref()
    } else { console.log('请复制上方地址到浏览器。') }
    console.log('在此窗口按 Ctrl+C 关闭本地服务。')
    const {code, signal} = await closed
    if (code !== 0) throw Error('Act stopped: ' + (code ?? signal))
  }
} finally {
  stop()
  const timer = setTimeout(() => host.kill(), 15000)
  try { await closed } finally { clearTimeout(timer) }
}
