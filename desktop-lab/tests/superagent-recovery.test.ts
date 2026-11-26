import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { digest } from '../src/demo/superagent/engine'
import { createService } from '../src/demo/superagent/service/worker'
import { Runtime, STORE_KEY, memoryStorage, type LockFn } from '../src/demo/superagent/store'

const INPUT_A_PRIME = fs.readFileSync(
  path.join(__dirname, '..', '..', 'fixtures', 'superagent-s1', 'input-a-prime-desktop.txt'),
  'utf8',
)
const SUGGESTION = '最多三条，按影响从高到低。'
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function mutex(): LockFn {
  let chain: Promise<unknown> = Promise.resolve()
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn)
    chain = run.catch(() => undefined)
    return run
  }
}

async function waitFor<T>(fn: () => Promise<T | false | null | undefined> | T | false | null | undefined, timeout = 20000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const value = await fn()
    if (value) return value
    await sleep(60)
  }
  throw new Error('waitFor timed out')
}

/**
 * Delivery and archiving are two separate commits. A positive recovery
 * preparation must wait for the archive receipt of that version and for the
 * code to be shown, not just for the local version to appear.
 */
async function waitArchived(runtime: Runtime, versions: number) {
  return waitFor(() => {
    const state = runtime.snapshot()
    const item = state.items[0]
    return item &&
      item.versions.length === versions &&
      item.archive?.phase === 'archived' &&
      item.archive.archivedVersion === versions &&
      item.recoveryCode
      ? state
      : null
  })
}

/** A delivery is earlier than its archive attempt; keep that fact asserted on its own. */
function assertDeliveredBeforeArchive(state: ReturnType<Runtime['snapshot']>, version: number) {
  const item = state.items[0]
  const delivered = item.versions.find((entry) => entry.version === version)
  assert.ok(delivered, `v${version} exists locally`)
  assert.ok(item.archive?.attemptAt, 'the archive attempt time is recorded')
  assert.ok(delivered!.at <= item.archive!.attemptAt!, `v${version} was delivered before its archive attempt`)
}

async function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sap-s4a-test-'))
  const runDir = path.join(root, 'runs')
  const archiveDir = path.join(root, 'archive')
  const handle = createService({ port: 0, runDir, archiveDir, guidanceMs: 0 })
  const port = await handle.listen()
  return { handle, baseUrl: `http://127.0.0.1:${port}`, runDir, archiveDir }
}

test('a recovered item allocates fresh run and message ids for a third version', async () => {
  const { handle, baseUrl, archiveDir } = await fixture()
  const storageA = memoryStorage()
  const runtimeA = new Runtime(storageA, { lock: mutex(), tabId: 's4a-a', serviceUrl: baseUrl })
  try {
    await runtimeA.init()
    await runtimeA.submit({ text: INPUT_A_PRIME })
    const deliveredA1 = await waitFor(() => {
      const state = runtimeA.snapshot()
      return state.items[0]?.versions.length === 1 ? state : null
    })
    assert.equal(deliveredA1.items[0].versions.length, 1, 'v1 is delivered before any archive receipt')
    await waitArchived(runtimeA, 1)
    await runtimeA.submit({ text: SUGGESTION })
    const deliveredA2 = await waitFor(() => {
      const state = runtimeA.snapshot()
      return state.items[0]?.versions.length === 2 ? state : null
    })
    assert.equal(deliveredA2.items[0].versions.length, 2, 'v2 is delivered before it is archived')
    const archivedA2 = await waitArchived(runtimeA, 2)
    assertDeliveredBeforeArchive(archivedA2, 2)
    const code = archivedA2.items[0].recoveryCode
    assert.ok(code)
    // Simulate an archive written by the first S4a build: no seq/revision fields.
    const archiveFile = fs.readdirSync(archiveDir).find((file) => file.endsWith('.json'))
    assert.ok(archiveFile)
    const archive = JSON.parse(fs.readFileSync(path.join(archiveDir, archiveFile!), 'utf8'))
    delete archive.seq
    delete archive.revision
    fs.writeFileSync(path.join(archiveDir, archiveFile!), JSON.stringify(archive, null, 2), 'utf8')
    const beforeIds = runtimeA.snapshot().messages.map((message) => message.id)
    assert.equal(new Set(beforeIds).size, beforeIds.length)

    const storageB = memoryStorage()
    const runtimeB = new Runtime(storageB, { lock: mutex(), tabId: 's4a-b', serviceUrl: baseUrl })
    await runtimeB.init()
    const recovered = await runtimeB.recoverItem(code!)
    assert.equal(recovered.ok, true)
    const afterRecover = runtimeB.snapshot()
    assert.equal(afterRecover.items[0].versions.length, 2)
    assert.equal(afterRecover.runs.length, 2)
    await runtimeB.submit({ text: '最多两条，按影响从高到低。' })
    const final = await waitFor(() => {
      const state = runtimeB.snapshot()
      return state.items[0]?.versions.length === 3 ? state : null
    })
    assert.equal(final.items[0].versions[2].included.length, 2)
    assert.equal(final.items[0].versions.length, 3, 'v3 is delivered before its archive receipt')
    const archivedB = await waitArchived(runtimeB, 3)
    assertDeliveredBeforeArchive(archivedB, 3)
    const runIds = final.runs.map((run) => run.id)
    assert.equal(new Set(runIds).size, runIds.length)
    const messageIds = final.messages.map((message) => message.id)
    assert.equal(new Set(messageIds).size, messageIds.length)
    assert.equal(final.runs.length, 3)
    runtimeB.dispose()

    const storageC = memoryStorage()
    const runtimeC = new Runtime(storageC, { lock: mutex(), tabId: 's4a-c', serviceUrl: baseUrl })
    await runtimeC.init()
    const again = await runtimeC.recoverItem(code!)
    assert.equal(again.ok, true)
    assert.equal(runtimeC.snapshot().items[0].versions.length, 3)
    assert.equal(runtimeC.snapshot().runs.length, 3)
    runtimeC.dispose()
  } finally {
    runtimeA.dispose()
    await handle.close()
  }
})

test('a local question item with the same id refuses recovery and keeps its pending conversation', async () => {
  const { handle, baseUrl } = await fixture()
  const storageA = memoryStorage()
  const runtimeA = new Runtime(storageA, { lock: mutex(), tabId: 's4a-question-a', serviceUrl: baseUrl })
  try {
    await runtimeA.init()
    await runtimeA.submit({ text: INPUT_A_PRIME })
    await waitFor(() => (runtimeA.snapshot().items[0]?.versions.length === 1 ? true : null))
    await waitArchived(runtimeA, 1)
    await runtimeA.submit({ text: SUGGESTION })
    await waitFor(() => (runtimeA.snapshot().items[0]?.versions.length === 2 ? true : null))
    await waitArchived(runtimeA, 2)
    const archiveId = runtimeA.snapshot().items[0].id
    const code = runtimeA.snapshot().items[0].recoveryCode
    assert.ok(code)

    const storageB = memoryStorage()
    const local = new Runtime(storageB, { lock: mutex(), tabId: 's4a-question-b' })
    await local.init()
    await local.submit({ text: '把试用反馈整理成改进清单' })
    await waitFor(() => (local.snapshot().items[0]?.question ? true : null))
    local.dispose()
    const raw = JSON.parse(storageB.getItem(STORE_KEY) ?? 'null')
    raw.items[0].id = archiveId
    for (const run of raw.runs) run.itemId = archiveId
    for (const message of raw.messages) message.itemId = archiveId
    storageB.setItem(STORE_KEY, JSON.stringify(raw))

    const runtimeB = new Runtime(storageB, { lock: mutex(), tabId: 's4a-question-c', serviceUrl: baseUrl })
    await runtimeB.init()
    const result = await runtimeB.recoverItem(code!)
    assert.equal(result.ok, false)
    assert.match(result.error ?? '', /空浏览器/)
    const state = runtimeB.snapshot()
    assert.equal(state.items.length, 1)
    assert.equal(state.items[0].versions.length, 0)
    assert.ok(state.items[0].question)
    assert.equal(state.runs.length, 1)
    assert.equal(state.runs[0].status, 'question')
    assert.ok(state.messages.some((message) => message.role === 'user'))
    runtimeB.dispose()
  } finally {
    runtimeA.dispose()
    await handle.close()
  }
})

test('two independent histories with the same item id each receive a recovery code', async () => {
  const { handle, baseUrl, archiveDir } = await fixture()
  const storageA = memoryStorage()
  const runtimeA = new Runtime(storageA, { lock: mutex(), tabId: 's4a-two-a', serviceUrl: baseUrl })
  try {
    await runtimeA.init()
    await runtimeA.submit({ text: INPUT_A_PRIME })
    await waitFor(() => (runtimeA.snapshot().items[0]?.versions.length === 1 ? true : null))
    await waitArchived(runtimeA, 1)
    await runtimeA.submit({ text: SUGGESTION })
    await waitFor(() => (runtimeA.snapshot().items[0]?.versions.length === 2 ? true : null))
    await waitArchived(runtimeA, 2)
    const archiveId = runtimeA.snapshot().items[0].id
    const codeA = runtimeA.snapshot().items[0].recoveryCode
    assert.ok(codeA)

    const storageB = memoryStorage()
    const local = new Runtime(storageB, { lock: mutex(), tabId: 's4a-two-b' })
    await local.init()
    await local.submit({ text: '把试用反馈整理成改进清单' })
    await waitFor(() => (local.snapshot().items[0]?.question ? true : null))
    local.dispose()
    const raw = JSON.parse(storageB.getItem(STORE_KEY) ?? 'null')
    raw.items[0].id = archiveId
    for (const run of raw.runs) run.itemId = archiveId
    for (const message of raw.messages) message.itemId = archiveId
    storageB.setItem(STORE_KEY, JSON.stringify(raw))

    const runtimeB = new Runtime(storageB, { lock: mutex(), tabId: 's4a-two-c', serviceUrl: baseUrl })
    await runtimeB.init()
    await runtimeB.submit({ text: INPUT_A_PRIME })
    const b = await waitArchived(runtimeB, 1)
    const codeB = b.items[0].recoveryCode
    assert.ok(codeB)
    assert.notEqual(codeB, codeA)
    assert.equal(fs.readdirSync(archiveDir).filter((file) => file.endsWith('.json')).length, 2)

    const storageC = memoryStorage()
    const runtimeC = new Runtime(storageC, { lock: mutex(), tabId: 's4a-two-d', serviceUrl: baseUrl })
    await runtimeC.init()
    const recoveredB = await runtimeC.recoverItem(codeB!)
    assert.equal(recoveredB.ok, true)
    assert.equal(runtimeC.snapshot().items[0].versions.length, 1)
    runtimeC.dispose()

    const storageD = memoryStorage()
    const runtimeD = new Runtime(storageD, { lock: mutex(), tabId: 's4a-two-e', serviceUrl: baseUrl })
    await runtimeD.init()
    const recoveredA = await runtimeD.recoverItem(codeA!)
    assert.equal(recoveredA.ok, true)
    assert.equal(runtimeD.snapshot().items[0].versions.length, 2)
    runtimeD.dispose()

    const storageE = memoryStorage()
    const runtimeE = new Runtime(storageE, { lock: mutex(), tabId: 's4a-two-f', serviceUrl: baseUrl })
    await runtimeE.init()
    const [raceA, raceB] = await Promise.all([runtimeE.recoverItem(codeA!), runtimeE.recoverItem(codeB!)])
    assert.equal([raceA.ok, raceB.ok].filter(Boolean).length, 1)
    const raced = runtimeE.snapshot()
    assert.ok([1, 2].includes(raced.items[0].versions.length))
    assert.equal(raced.items[0].recoveryCode, raceA.ok ? codeA : codeB)
    if (raceA.ok) {
      // A's archive contains only service runs.
      assert.equal(raced.runs.every((run) => Boolean(run.serviceRunId)), true)
    } else {
      // B's archive also carries the local question run from before the service submission;
      // that run has no serviceRunId by construction.
      assert.ok(raced.runs.some((run) => !run.serviceRunId))
      assert.ok(raced.runs.some((run) => Boolean(run.serviceRunId)))
    }
    runtimeE.dispose()
    runtimeB.dispose()
  } finally {
    runtimeA.dispose()
    await handle.close()
  }
})

test('a legacy archive file without archiveId is still recoverable', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sap-s4a-legacy-'))
  const runDir = path.join(root, 'runs')
  const archiveDir = path.join(root, 'archive')
  fs.mkdirSync(archiveDir, { recursive: true })
  const code = 'S4A-LEGACY-TEST'
  const legacy = {
    itemId: 'W-LEGACY-01',
    codeHash: digest(code),
    archivedAt: new Date().toISOString(),
    item: { id: 'W-LEGACY-01', title: 'legacy', runIds: [], versions: [] },
    versions: [{ version: 1, included: [], markdown: 'legacy markdown' }],
    runs: [],
    messages: [],
    requests: {},
  }
  fs.writeFileSync(path.join(archiveDir, 'W-LEGACY-01.json'), JSON.stringify(legacy, null, 2), 'utf8')
  const handle = createService({ port: 0, runDir, archiveDir, guidanceMs: 0 })
  const port = await handle.listen()
  const runtime = new Runtime(memoryStorage(), { lock: mutex(), tabId: 's4a-legacy', serviceUrl: `http://127.0.0.1:${port}` })
  try {
    await runtime.init()
    const result = await runtime.recoverItem(code)
    assert.equal(result.ok, true)
    assert.equal(result.itemId, 'W-LEGACY-01')
    assert.equal(result.versions, 1)
    assert.equal(runtime.snapshot().items[0].versions[0].markdown, 'legacy markdown')
  } finally {
    runtime.dispose()
    await handle.close()
  }
})

test('an item id collision refuses recovery and preserves the local history', async () => {
  const { handle, baseUrl } = await fixture()
  const storageA = memoryStorage()
  const runtimeA = new Runtime(storageA, { lock: mutex(), tabId: 's4a-collision-a', serviceUrl: baseUrl })
  try {
    await runtimeA.init()
    await runtimeA.submit({ text: INPUT_A_PRIME })
    await waitFor(() => (runtimeA.snapshot().items[0]?.versions.length === 1 ? true : null))
    await waitArchived(runtimeA, 1)
    const code = runtimeA.snapshot().items[0].recoveryCode
    assert.ok(code)

    const storageB = memoryStorage()
    const runtimeB = new Runtime(storageB, { lock: mutex(), tabId: 's4a-collision-b', serviceUrl: baseUrl })
    await runtimeB.init()
    assert.equal((await runtimeB.recoverItem(code!)).ok, true)
    const raw = JSON.parse(storageB.getItem(STORE_KEY) ?? 'null')
    raw.items[0].versions[0].markdown = 'local different history'
    storageB.setItem(STORE_KEY, JSON.stringify(raw))
    runtimeB.dispose()
    const runtimeC = new Runtime(storageB, { lock: mutex(), tabId: 's4a-collision-c', serviceUrl: baseUrl })
    await runtimeC.init()
    const collision = await runtimeC.recoverItem(code!)
    assert.equal(collision.ok, false)
    assert.match(collision.error ?? '', /没有覆盖/)
    assert.equal(runtimeC.snapshot().items[0].versions[0].markdown, 'local different history')
    runtimeC.dispose()
  } finally {
    runtimeA.dispose()
    await handle.close()
  }
})
