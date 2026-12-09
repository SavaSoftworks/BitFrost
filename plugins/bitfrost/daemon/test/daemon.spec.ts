// Copyright (C) 2026 Nick Germaine
// SPDX-License-Identifier: GPL-3.0-only
//
// BitFrost is free software: you can share and change it under the GNU General
// Public License, version 3 only. It comes with no warranty. See LICENSE.

// End-to-end tests for bitfrostd: a real helper with its folders in a temp
// dir, only Codex on, played by fake-codex.mjs; all calls go over the socket.
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { pendingFeatures } from '../features.ts'
import { FIRST_CHECK_MS } from '../update-check.ts'
import { VERSION } from '../version.ts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DAEMON = path.join(HERE, '..', 'bitfrostd.ts')
const FAKE = path.join(HERE, 'fake-codex.mjs')

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bitfrost-daemon-test-'))
const runDir = path.join(root, 'run')
const configFile = path.join(root, 'config', 'bitfrost', 'config.json')
const profile = path.join(root, 'profile')
const work = path.join(root, 'work')
const sentLog = path.join(root, 'codex-sent.jsonl')
const socket = path.join(runDir, 'bitfrostd.sock')
const command = path.join(root, 'data', 'bitfrost', 'current', 'plugins', 'bitfrost', 'bin', 'bitfrostd')
const autoModeDefaults = { method: 'review', model: 'claude-sonnet-5-5', effort: 'low' }
let daemon: ChildProcess | null = null
let leaseId = ''
let releaseRequests = 0
let gatedReleaseRequests = 0
let finishRelease: (() => void) | undefined
const releaseServer = http.createServer((req, res) => {
  const finish = () => { res.writeHead(302, { location: '/releases/tag/v0.9.2' }).end() }
  if (req.method === 'HEAD' && req.url === '/gated/releases/latest') {
    gatedReleaseRequests++
    return finish()
  }
  if (req.method !== 'HEAD' || req.url !== '/releases/latest') return res.writeHead(404).end()
  releaseRequests++
  if (releaseRequests === 1) finishRelease = finish
  else finish()
})

const goodConfig = (codex: Record<string, unknown> = {}) => ({
  allowedProfiles: [profile],
  providers: { codex: { bin: FAKE, ...codex }, zcode: { enabled: false } },
})
const writeConfig = (body: unknown) => fs.writeFileSync(configFile, typeof body === 'string' ? body : JSON.stringify(body))

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

type Reply = { status: number; body: any }

// Sent by hand: the helper answers 413 from the header and hangs up, which can
// cut off a client still writing a real 17 MB body (EPIPE on a busy machine).
function oversized(urlPath: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const conn = net.connect(socket)
    let data = ''
    conn.setEncoding('utf8')
    conn.on('data', (c) => (data += c))
    conn.on('error', () => {})
    conn.on('close', () => {
      const m = /^HTTP\/1\.1 (\d{3})/.exec(data)
      if (m) resolve(Number(m[1]))
      else reject(new Error(`no reply to an oversized body: ${JSON.stringify(data)}`))
    })
    conn.write(`POST ${urlPath} HTTP/1.1\r\nhost: localhost\r\ncontent-type: application/json\r\ncontent-length: ${17 * 1024 * 1024}\r\n\r\n{"host":"`)
  })
}

function call(method: string, urlPath: string, body?: unknown, headers: Record<string, string> = {}, socketPath = socket): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
    // No pooled connections: one may still point at a helper that has exited.
    const req = http.request({ socketPath, path: urlPath, method, agent: false, headers: { 'content-type': 'application/json', ...headers } }, (res) => {
      let data = ''
      res.setEncoding('utf8')
      res.on('data', (c) => (data += c))
      res.on('end', () => {
        let parsed: any = data
        try {
          parsed = data ? JSON.parse(data) : null
        } catch {}
        resolve({ status: res.statusCode ?? 0, body: parsed })
      })
    })
    req.on('error', reject)
    req.end(payload)
  })
}

async function until<T>(desc: string, check: () => Promise<T | null | undefined | false>, ms = 10_000): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const v = await check().catch(() => null)
    if (v) return v
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${desc}`)
    await sleep(50)
  }
}

const daemonLog = () => {
  try {
    return fs.readFileSync(path.join(runDir, 'bitfrostd.log'), 'utf8')
  } catch {
    return ''
  }
}

async function newLease(hostSessionId: string): Promise<string> {
  const r = await call('POST', '/leases', { host: 'test', profile, hostSessionId })
  assert.strictEqual(r.status, 200, JSON.stringify(r.body))
  return r.body.leaseId
}

async function startSession(lease: string, extra: Record<string, unknown> = {}): Promise<{ id: string; approval: any }> {
  const r = await call('POST', '/sessions', { leaseId: lease, agent: 'gpt-test', cwd: work, prompt: 'list the directory', canAskUser: true, ...extra })
  assert.strictEqual(r.status, 200, JSON.stringify(r.body))
  const id = r.body.id
  const approval = await until('the approval request', async () => (await call('GET', `/sessions/${id}/approvals`)).body.approvals[0])
  return { id, approval }
}

function daemonEnv(): NodeJS.ProcessEnv {
  const address = releaseServer.address() as net.AddressInfo
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    BITFROST_RUNTIME_DIR: runDir,
    BITFROST_DATA_DIR: path.join(root, 'persistent'),
    XDG_CONFIG_HOME: path.join(root, 'config'),
    XDG_CACHE_HOME: path.join(root, 'cache'),
    XDG_DATA_HOME: path.join(root, 'data'),
    BITFROST_TEST_LOG: sentLog,
    BITFROST_RELEASES_URL: `http://127.0.0.1:${address.port}`,
    BITFROST_NO_UPDATE_CHECK: '0',
    BITFROST_PRETEND_VERSION: '0.9.0',
  }
  for (const key of ['BITFROST_CODEX_BIN', 'BITFROST_ZCODE_DIR', 'BITFROST_RECORD_DIR', 'BITFROST_UPDATE_FROM', 'XDG_RUNTIME_DIR']) delete env[key]
  return env
}

before(async () => {
  for (const dir of [path.dirname(configFile), path.dirname(command), profile, work]) fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(command, '', { mode: 0o755 })
  writeConfig({ ...goodConfig(), updateCheck: false })
  await new Promise<void>((resolve, reject) => releaseServer.once('error', reject).listen(0, '127.0.0.1', resolve))
  daemon = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', DAEMON, 'serve'], { env: daemonEnv(), stdio: ['ignore', 'ignore', 'pipe'] })
  let stderr = ''
  daemon.stderr!.on('data', (d) => (stderr += d))
  try {
    await until('the helper to answer', async () => (await call('GET', '/health')).status === 200)
  } catch (error) {
    throw new Error(`${(error as Error).message}\n${stderr}${daemonLog()}`, { cause: error })
  }
})

after(async () => {
  releaseServer.closeAllConnections()
  releaseServer.close()
  if (daemon && daemon.exitCode === null) {
    const exited = new Promise((r) => daemon!.once('exit', r))
    daemon.kill('SIGTERM')
    await Promise.race([exited, sleep(3000)])
    if (daemon.exitCode === null) daemon.kill('SIGKILL')
  }
  fs.rmSync(root, { recursive: true, force: true })
})

test('health answers, with no config error', async () => {
  const r = await call('GET', '/health')
  assert.strictEqual(r.status, 200)
  assert.strictEqual(r.body.ok, true)
  assert.strictEqual(r.body.configError, null)
  assert.strictEqual(r.body.busy, false)
  assert.deepStrictEqual(r.body.autoMode, autoModeDefaults)
  assert.equal(r.body.command, command)
})

test('a disabled startup skips fetches and enabling checks promptly leaves health responsive', { timeout: 10_000 }, async () => {
  const lease = await newLease('updates')
  try {
    await sleep(FIRST_CHECK_MS + 100)
    assert.equal(releaseRequests, 0)
    assert.equal((await call('GET', '/health')).body.update, null)
    assert.equal((await call('POST', `/leases/${lease}`)).body.update, null)
    writeConfig('{"updateCheck":')
    assert.equal((await call('GET', '/health')).body.update, null)

    writeConfig(goodConfig())
    const unchecked = { current: '0.9.0', latest: null, available: false, checkedAt: null, error: null }
    assert.deepEqual((await call('GET', '/health')).body.update, unchecked)
    const finish = await until('the release HEAD request', async () => finishRelease, FIRST_CHECK_MS + 1000)
    try {
      assert.deepEqual((await call('GET', '/health')).body.update, unchecked)
    } finally {
      finish()
    }
    const health = await until('the release result', async () => {
      const { body } = await call('GET', '/health')
      return body.update?.checkedAt ? body : null
    })
    assert.deepEqual(health.update, { current: '0.9.0', latest: '0.9.2', available: true, checkedAt: health.update.checkedAt, error: null })
    const { body: renewal } = await call('POST', `/leases/${lease}`)
    assert.deepEqual(renewal, { ok: true, agentsAt: renewal.agentsAt, update: health.update, version: VERSION, newSettings: health.newSettings })
    assert.deepEqual(renewal.newSettings, pendingFeatures({}).map((f) => f.id))

    writeConfig({ ...goodConfig(), handback: { enabled: false }, autoMode: {} })
    assert.deepEqual((await call('POST', `/leases/${lease}`)).body.newSettings, [])
  } finally {
    writeConfig(goodConfig())
    await call('DELETE', `/leases/${lease}`)
  }
})

test('the explicit update gate prevents any fetch even with a local release source', async (t) => {
  const gatedRun = path.join(root, 'gated-run')
  const env = daemonEnv()
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', DAEMON, 'serve'], { stdio: 'ignore', env: {
    ...env,
    BITFROST_RUNTIME_DIR: gatedRun,
    BITFROST_DATA_DIR: path.join(root, 'gated-data'),
    XDG_CACHE_HOME: path.join(root, 'gated-cache'),
    BITFROST_RELEASES_URL: `${env.BITFROST_RELEASES_URL}/gated`,
    BITFROST_NO_UPDATE_CHECK: '1',
  } })
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode) return
    const exited = new Promise((resolve) => child.once('exit', resolve))
    child.kill('SIGTERM')
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000).unref()
    await exited
    clearTimeout(timer)
  })
  const gatedCall = (method: string, route: string, body?: unknown) => call(method, route, body, {}, path.join(gatedRun, 'bitfrostd.sock'))
  const health = await until('the gated helper to answer', async () => (await gatedCall('GET', '/health')).body)
  assert.equal(health.update, null)
  const { body: { leaseId } } = await gatedCall('POST', '/leases', { host: 'test', profile, hostSessionId: 'gated' })
  assert.equal((await gatedCall('POST', `/leases/${leaseId}`)).body.update, null)
  await sleep(FIRST_CHECK_MS + 100)
  assert.equal(gatedReleaseRequests, 0)
})

test('a lease is given only to an allowed profile', async () => {
  const refused = await call('POST', '/leases', { host: 'test', profile: os.tmpdir(), hostSessionId: 'other' })
  assert.strictEqual(refused.status, 403)
  leaseId = await newLease('host-1')
  assert.strictEqual((await call('POST', `/leases/${leaseId}`)).status, 200)
  assert.strictEqual((await call('POST', '/leases/nope')).status, 404)
})

test('the fake Codex model is listed as an agent', async () => {
  const r = await call('GET', '/agents')
  assert.strictEqual(r.status, 200)
  assert.deepStrictEqual(r.body.agents.map((a: any) => a.name), ['gpt-test'])
  assert.match(r.body.agents[0].description, /GPT-Test, OpenAI's model gpt-test/)
  assert.match(r.body.nameTable, /bitfrost:gpt-test/)
})

test('status shows the provider, the lease and no sessions', async () => {
  const r = await call('GET', '/status')
  assert.strictEqual(r.status, 200)
  const s = r.body
  assert.strictEqual(s.socket, socket)
  assert.strictEqual(s.config, configFile)
  assert.strictEqual(s.configError, null)
  assert.strictEqual(typeof s.version, 'string')
  assert.strictEqual(typeof s.pid, 'number')
  assert.deepStrictEqual(s.providers, [{ id: 'codex', location: FAKE, models: 1 }])
  assert.ok(s.registryAt > 0)
  assert.strictEqual(s.leases.length, 1)
  assert.strictEqual(s.leases[0].id, leaseId)
  assert.strictEqual(s.leases[0].profile, fs.realpathSync(profile))
  assert.ok(s.leases[0].expiresInMs > 0)
  assert.deepStrictEqual(s.sessions, [])
})

test('a session runs one turn with an approval, then DELETE lets it go', async () => {
  const { id, approval } = await startSession(leaseId)
  assert.strictEqual(approval.tool, 'Bash')
  assert.strictEqual((await call('GET', '/health')).body.busy, true)

  const answer = await call('POST', `/sessions/${id}/approvals/${approval.approvalId}`, { decision: 'allow', by: 'user' })
  assert.strictEqual(answer.status, 200)
  const events = await until('the turn to complete', async () => {
    const r = await call('GET', `/sessions/${id}/events?after=0&waitMs=500`)
    return r.body.events.some((e: any) => e.type === 'turn_completed') && r.body.events
  })
  assert.strictEqual(events.at(-1).status, 'completed')
  assert.strictEqual(events.at(-1).finalText, 'It listed the directory: 2 entries.')

  const listed = await call('GET', '/sessions')
  assert.deepStrictEqual(listed.body.sessions, [{ id, agent: 'gpt-test', harness: 'codex', model: 'gpt-test', state: 'idle', leaseId }])
  assert.deepStrictEqual((await call('GET', '/status')).body.sessions, listed.body.sessions)

  assert.strictEqual((await call('DELETE', `/sessions/${id}`)).status, 200)
  assert.strictEqual((await call('GET', `/sessions/${id}`)).body.state, 'detached')
  assert.strictEqual((await call('DELETE', `/sessions/${id}`)).status, 404)
  assert.deepStrictEqual((await call('GET', '/sessions')).body.sessions, [])
  assert.match(daemonLog(), new RegExp(`session ${id}: let go \\(deleted\\)`))
})

test('a session passes YOLO to the provider', async () => {
  const r = await call('POST', '/sessions', { leaseId, agent: 'gpt-test', cwd: work, prompt: 'list the directory', canAskUser: true, yolo: true })
  assert.strictEqual(r.status, 200, JSON.stringify(r.body))
  try {
    const sent = fs.readFileSync(sentLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const start = sent.findLast((m) => m.method === 'thread/start')
    assert.equal(start?.params.approvalPolicy, 'never')
  } finally {
    await call('DELETE', `/sessions/${r.body.id}`)
  }
})

test('auto records the parent mode and enables the native reviewer for review and legacy requests', async () => {
  for (const body of [undefined, {}, { method: 'review' }, { method: 'yolo' }, { method: 'orchestrator' }]) {
    const { id } = await startSession(leaseId, { parentMode: 'default' })
    const session = `/sessions/${id}`
    try {
      const switched = await call('POST', `${session}/auto`, body)
      assert.deepEqual(switched, { status: 200, body: { ok: true } })
      assert.equal((await call('GET', session)).body.parentMode, 'auto')
      assert.equal((await call('POST', `${session}/interrupt`)).status, 200)
      assert.equal((await call('POST', `${session}/input`, { text: 'Start another turn.' })).body.delivery, 'started')
      const sent = fs.readFileSync(sentLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
      const start = sent.findLast((m) => m.method === 'turn/start' && m.params.threadId === id)
      assert.ok(start)
      const method = body?.method ?? 'review'
      assert.equal(start.params.approvalsReviewer, method === 'review' ? 'auto_review' : undefined, method)
    } finally {
      await call('POST', `${session}/interrupt`)
      await call('DELETE', session)
    }
  }
})

test('auto rejects invalid methods and preserves the parent mode', async () => {
  const { id } = await startSession(leaseId, { parentMode: 'default' })
  const session = `/sessions/${id}`
  try {
    for (const body of [{ method: 'bogus' }, { method: 42 }, { method: null }]) {
      assert.deepEqual(await call('POST', `${session}/auto`, body), {
        status: 400,
        body: { error: 'method must be one of review, yolo, orchestrator' },
      })
      assert.equal((await call('GET', session)).body.parentMode, 'default')
    }
  } finally {
    await call('POST', `${session}/interrupt`)
    await call('DELETE', session)
  }
})

test('deferring an approval stops the turn, preserves queued input and allows a deferred decision', async () => {
  const { id, approval } = await startSession(leaseId)
  const session = `/sessions/${id}`
  const approvals = `${session}/approvals`
  const pending = `${approvals}/${approval.approvalId}`
  const deferred = `${session}/deferred/${approval.approvalId}`
  try {
    const queued = await call('POST', `${session}/input`, { text: 'Next turn.', mode: 'queue' })
    assert.equal(queued.body.delivery, 'queued')
    assert.deepEqual(await call('POST', `${approvals}/missing`, { decision: 'defer' }), { status: 404, body: { error: 'no such pending request' } })
    const postponed = await call('POST', pending, { decision: 'defer', reason: 'The orchestrator will decide.' })
    assert.deepEqual(postponed, { status: 200, body: { ok: true } })
    assert.equal((await call('POST', pending, { decision: 'defer' })).status, 404)
    const next = await until('the queued turn approval', async () => {
      const active = (await call('GET', approvals)).body.approvals
      return active.find((a: any) => a.approvalId !== approval.approvalId)
    })
    const events = (await call('GET', `${session}/events`)).body.events
    assert.equal(events.find((e: any) => e.type === 'approval_resolved' && e.approvalId === approval.approvalId)?.decision, 'deny')
    assert.deepEqual(events.filter((e: any) => e.type === 'interrupt_requested').map((e: any) => e.source), ['host'])
    assert.ok(events.some((e: any) => e.type === 'input_consumed' && e.inputId === queued.body.inputId))
    assert.deepEqual(await call('POST', deferred, { decision: 'defer' }), { status: 400, body: { error: 'decision must be allow, allow_session or deny' } })
    assert.deepEqual(await call('POST', deferred, { decision: 'allow' }), { status: 200, body: { ok: true } })
    assert.deepEqual(await call('POST', deferred, { decision: 'deny' }), { status: 404, body: { error: 'no such deferred request' } })
    assert.deepEqual(await call('POST', `${approvals}/${next.approvalId}`, { decision: 'allow' }), { status: 200, body: { ok: true } })
    await until('the deferred approval log', async () => daemonLog().includes(`deferred approval ${approval.approvalId} -> allow`))
  } finally {
    await call('POST', `${session}/interrupt`)
    await call('DELETE', session)
  }
})

test('releasing a lease stops its running session and lets it go', async () => {
  const lease = await newLease('host-2')
  const { id } = await startSession(lease)
  assert.strictEqual((await call('DELETE', `/leases/${lease}`)).status, 200)
  assert.strictEqual((await call('GET', `/sessions/${id}`)).body.state, 'detached')
  await until('the helper to be idle', async () => (await call('GET', '/health')).body.busy === false)
  const sent = fs.readFileSync(sentLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.ok(sent.some((m) => m.result?.decision === 'decline'))
  assert.strictEqual((await call('DELETE', `/leases/${lease}`)).status, 404)
})

test('summary and messages endpoints report persisted turns, tools, input and full details', async () => {
  const { id,approval } = await startSession(leaseId,{ effort:'high',title:'Review',claudeSession:'lead',claudeAgent:'worker',parentMode:'auto' })
  const active = await call('GET',`/sessions/${id}/summary`)
  assert.equal(active.status,200)
  assert.equal(active.body.session.title,'Review')
  assert.equal(active.body.session.effort,'high')
  assert.equal(active.body.inbox.items.length,0)
  assert.equal(active.body.inbox.counts.consumed,1)
  await call('POST',`/sessions/${id}/approvals/${approval.approvalId}`,{ decision:'allow' })
  await until('completion',async () => (await call('GET',`/sessions/${id}`)).body.state === 'idle')
  const summary = (await call('GET',`/sessions/${id}/summary?turns=2`)).body
  assert.equal(summary.turns[0].reason,'end_turn')
  assert.equal(summary.latestText.text,'It listed the directory: 2 entries.')
  assert.deepEqual(summary.usage,{ inputTokens:1200,outputTokens:45,cachedTokens:300,requests:1 })
  assert.equal(summary.recentTools[0].name,'Bash')
  const first = (await call('GET',`/sessions/${id}/messages?all=1&limit=1`)).body
  assert.equal(first.truncated,true)
  const rest = (await call('GET',`/sessions/${id}/messages?all=1&since=${first.nextSince}`)).body
  assert.equal(rest.truncated,false)
  const command = rest.turns[0].messages.find((m: any) => m.kind === 'command')
  const detail = (await call('GET',`/sessions/${id}/messages/${command.itemId}`)).body.message
  assert.match(detail.detail.output,/^total 4\n/)
  assert.equal(detail.status,'ok')
  assert.equal((await call('GET',`/sessions/${id}/messages/missing`)).status,404)
  assert.equal((await call('GET',`/sessions/${id}/summary?turns=-1`)).status,400)
  assert.equal((await call('GET',`/sessions/${id}/messages?limit=0`)).status,400)
  const info = (await call('GET',`/sessions/${id}`)).body
  assert.equal(info.claudeSession,'lead')
  assert.equal(info.claudeAgent,'worker')
  assert.equal(info.parentMode,'auto')
  await call('DELETE',`/sessions/${id}`)
  assert.equal((await call('GET',`/sessions/${id}/messages?all=1`)).body.turns[0].finalText,'It listed the directory: 2 entries.')
})

test('HTTP input receipts queue without steering, continue polling, and stop confirms completion', async () => {
  const { id,approval } = await startSession(leaseId)
  const steered = await call('POST',`/sessions/${id}/input`,{ text:'extra guidance' })
  assert.equal(steered.body.delivery,'steered')
  const queued = await call('POST',`/sessions/${id}/input`,{ text:'next turn',mode:'queue',sender:'user' })
  assert.equal(queued.body.delivery,'queued')
  assert.equal((await call('GET',`/sessions/${id}/summary`)).body.inbox.queued,1)
  await call('POST',`/sessions/${id}/approvals/${approval.approvalId}`,{ decision:'allow' })
  const nextApproval = await until('next approval',async () => {
    const approvals = (await call('GET',`/sessions/${id}/approvals`)).body.approvals
    return approvals.find((a: any) => a.approvalId !== approval.approvalId)
  })
  assert.ok(nextApproval)
  const events = (await call('GET',`/sessions/${id}/events`)).body.events
  assert.equal(events.find((e: any) => e.type === 'turn_completed').continues,true)
  assert.ok(events.some((e: any) => e.type === 'input_consumed' && e.inputId === queued.body.inputId))
  const stopped = await call('POST',`/sessions/${id}/interrupt`)
  assert.deepEqual(stopped.body,{ ok:true,how:'graceful' })
  assert.equal((await call('GET',`/sessions/${id}`)).body.state,'idle')
  assert.deepEqual((await call('POST',`/sessions/${id}/interrupt`)).body,{ ok:true,how:'idle' })
  assert.equal((await call('POST',`/sessions/${id}/input`,{ mode:'bad' })).status,400)
  await call('DELETE',`/sessions/${id}`)
})

test('a config change shows in /agents without ?refresh=1', async () => {
  writeConfig(goodConfig({ models: ['nothing-*'] }))
  const empty = await call('GET', '/agents')
  assert.deepStrictEqual(empty.body.agents, [])
  assert.strictEqual(empty.body.nameTable, '')
  assert.match(empty.body.hint, /providers\.<app>\.models/)

  writeConfig(goodConfig())
  const back = await call('GET', '/agents')
  assert.deepStrictEqual(back.body.agents.map((a: any) => a.name), ['gpt-test'])
})

test('a lease renewal says when the model list changed and rebuilds a stale one', async () => {
  const lease = await newLease('host-renew')
  const listed = await call('GET', '/agents')
  assert.strictEqual((await call('POST', `/leases/${lease}`)).body.agentsAt, listed.body.at)

  // Renewals alone notice the change, with no GET /agents.
  writeConfig(goodConfig({ models: ['nothing-*'] }))
  await until('a renewal to report a new list', async () => (await call('POST', `/leases/${lease}`)).body.agentsAt > listed.body.at)
  assert.deepStrictEqual((await call('GET', '/agents')).body.agents, [])

  writeConfig(goodConfig())
  assert.deepStrictEqual((await call('GET', '/agents')).body.agents.map((a: any) => a.name), ['gpt-test'])
  assert.strictEqual((await call('DELETE', `/leases/${lease}`)).status, 200)
})

test('an invalid config.json refuses leases with 503 and shows in /health', async () => {
  for (const [body, reason] of [
    ['{"providers": ', /is invalid: /],
    [{ allowedProfiles: [profile], providers: { codex: { enabled: 'yes' } } }, /providers\.codex\.enabled must be true or false/],
  ] as const) {
    writeConfig(body)
    const health = await call('GET', '/health')
    assert.ok(health.body.configError.startsWith(`${configFile} is invalid: `), health.body.configError)
    assert.match(health.body.configError, reason)
    const lease = await call('POST', '/leases', { host: 'test', profile, hostSessionId: 'host-3' })
    assert.strictEqual(lease.status, 503)
    assert.strictEqual(lease.body.error, health.body.configError)
    assert.strictEqual((await call('GET', '/status')).body.configError, health.body.configError)
    // The last good config stays in use meanwhile.
    assert.deepStrictEqual((await call('GET', '/agents')).body.agents.map((a: any) => a.name), ['gpt-test'])
  }
  assert.strictEqual(daemonLog().match(/config: .*providers\.codex\.enabled must be/g)?.length, 1)

  writeConfig(goodConfig())
  assert.strictEqual((await call('GET', '/health')).body.configError, null)
  leaseId = await newLease('host-1')
})


test('/health reports handback and Auto mode and uses defaults while the config is invalid', async () => {
  writeConfig({ ...goodConfig(), handback: { enabled: true, model: 'sonnet', effort: 'low' }, autoMode: { method: 'yolo', model: 'fable', effort: 'xhigh' } })
  const on = (await call('GET', '/health')).body
  assert.deepStrictEqual(on.handback, { model: 'claude-sonnet-5-5', effort: 'low' })
  assert.deepStrictEqual(on.autoMode, { method: 'yolo', model: 'claude-fable-5-2', effort: 'xhigh' })
  assert.deepStrictEqual(on.newSettings, pendingFeatures({ handback: {}, autoMode: {} }).map((f) => f.id))
  // Leases keep the last good config, but an opt-in setting reads as off.
  writeConfig('{"handback": ')
  const broken = (await call('GET', '/health')).body
  assert.ok(broken.configError)
  assert.strictEqual(broken.update, null)
  assert.strictEqual(broken.handback, null)
  assert.deepStrictEqual(broken.autoMode, autoModeDefaults)
  writeConfig({ ...goodConfig(), autoMode: { method: 'orchestrator' } })
  assert.deepStrictEqual((await call('GET', '/health')).body.autoMode, { ...autoModeDefaults, method: 'orchestrator' })
  writeConfig(goodConfig())
  const unset = (await call('GET', '/health')).body
  assert.strictEqual(unset.handback, null)
  assert.deepStrictEqual(unset.autoMode, autoModeDefaults)
  assert.deepStrictEqual(unset.newSettings, pendingFeatures({}).map((f) => f.id))
})

test('health immediately sees config replacement, a symlink target edit and file removal', async () => {
  const target = `${configFile}.target`
  const link = `${configFile}.next`
  try {
    fs.writeFileSync(target, JSON.stringify({ ...goodConfig(), updateCheck: false, autoMode: {} }))
    fs.symlinkSync(target, link)
    fs.renameSync(link, configFile)
    const { body: replaced } = await call('GET', '/health')
    assert.equal(replaced.update, null)
    assert.deepEqual(replaced.newSettings, pendingFeatures({ autoMode: {} }).map((f) => f.id))

    writeConfig(JSON.stringify({ ...goodConfig(), handback: { enabled: false }, autoMode: {} }))
    assert.deepEqual((await call('GET', '/health')).body.newSettings, [])

    fs.unlinkSync(configFile)
    assert.deepEqual((await call('GET', '/health')).body.newSettings, pendingFeatures({}).map((f) => f.id))
  } finally {
    fs.rmSync(configFile, { force: true })
    writeConfig(goodConfig())
  }
})
test('bad request bodies get 400, and oversized ones 413', async () => {
  const bad = await call('POST', '/leases', '{not json')
  assert.strictEqual(bad.status, 400)
  assert.strictEqual(await oversized('/leases'), 413)
  assert.strictEqual((await call('GET', '/health')).status, 200)
})

test('an app updated on disk is restarted and its new models listed', async () => {
  const bin = path.join(root, 'codex')
  const install = (extra: string) =>
    fs.writeFileSync(bin, `#!/bin/sh\nBITFROST_FAKE_EXTRA_MODELS='${extra}' exec '${process.execPath}' '${FAKE}' "$@"\n`, { mode: 0o755 })
  install('')
  writeConfig(goodConfig({ bin }))
  assert.deepStrictEqual((await call('GET', '/agents')).body.agents.map((a: any) => a.name), ['gpt-test'])

  install('gpt-newer')
  await until(
    'the new model to be listed',
    async () => (await call('GET', '/agents')).body.agents.some((a: any) => a.name === 'gpt-newer'),
    15_000,
  )
  assert.match(daemonLog(), /provider codex: its app changed on disk; restarting it/)

  writeConfig(goodConfig())
})

test('a stopped session rehydrates from BITFROST_DATA_DIR and resumes the same Codex thread after restart', async () => {
  writeConfig(goodConfig())
  await call('GET','/agents')
  const lease = await newLease('restore')
  const { id } = await startSession(lease,{ effort:'high' })
  assert.equal((await call('POST',`/sessions/${id}/interrupt`)).body.how,'graceful')
  const beforeSeq = (await call('GET',`/sessions/${id}/summary`)).body.lastSeq
  const old = daemon!
  const exited = new Promise((r) => old.once('exit',r))
  old.kill('SIGTERM')
  await exited
  daemon = spawn(process.execPath,['--disable-warning=ExperimentalWarning',DAEMON,'serve'],{ env:daemonEnv(),stdio:'ignore' })
  await until('restarted daemon',async () => (await call('GET','/health')).status === 200)
  const restored = (await call('GET',`/sessions/${id}/summary`)).body
  assert.equal(restored.session.state,'detached')
  assert.equal(restored.lastSeq,beforeSeq)
  assert.equal((await call('GET',`/sessions/${id}/events?after=${beforeSeq-1}`)).body.events.length,1)
  const renewed = await newLease('restore')
  assert.equal((await call('POST',`/sessions/${id}/attach`,{ leaseId:'missing' })).status,403)
  assert.equal((await call('POST','/sessions/nope/attach',{ leaseId:renewed })).status,404)
  const attached = await call('POST',`/sessions/${id}/attach`,{ leaseId:renewed,claudeSession:'restored-lead' })
  assert.deepEqual(attached.body,{ ok:true,state:'detached',lastSeq:beforeSeq,agent:'gpt-test',model:'gpt-test',effort:'high' })
  assert.equal((await call('POST',`/sessions/${id}/input`,{ text:'continue' })).body.delivery,'started')
  await until('resumed approval',async () => (await call('GET',`/sessions/${id}/approvals`)).body.approvals[0])
  const sent = fs.readFileSync(sentLog,'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.ok(sent.some((m) => m.method === 'thread/resume' && m.params.threadId === id))
  assert.equal((await call('GET',`/sessions/${id}`)).body.claudeSession,'restored-lead')
  await call('POST',`/sessions/${id}/interrupt`)
  await call('DELETE',`/sessions/${id}`)
})

test('an unfinished persisted turn ends with daemon_restart after a hard daemon restart', async () => {
  const lease = await newLease('hard-restore')
  const { id } = await startSession(lease)
  const old = daemon!
  const exited = new Promise((r) => old.once('exit',r))
  old.kill('SIGKILL')
  await exited
  daemon = spawn(process.execPath,['--disable-warning=ExperimentalWarning',DAEMON,'serve'],{ env:daemonEnv(),stdio:'ignore' })
  await until('recovered daemon',async () => (await call('GET','/health')).status === 200)
  const summary = (await call('GET',`/sessions/${id}/summary`)).body
  assert.equal(summary.session.state,'detached')
  assert.deepEqual([summary.turns[0].status,summary.turns[0].reason],['interrupted','daemon_restart'])
  assert.ok(summary.turns[0].endedAt)
  assert.equal((await call('GET',`/sessions/${id}/messages`)).body.turns[0].reason,'daemon_restart')
})

test('/providers lists every app, with its mode and whether it runs', async () => {
  const r = await call('GET', '/providers')
  assert.strictEqual(r.status, 200)
  const byId = Object.fromEntries(r.body.providers.map((p: any) => [p.id, p]))
  // Dedicated harnesses come first, then apps serving many companies, each alphabetical.
  assert.deepStrictEqual(r.body.providers.map((p: any) => [p.id, p.firstClass]), [['agy', true], ['codex', true], ['grok', true], ['zcode', true], ['crush', false], ['gemini', false], ['omp', false], ['opencode', false]])
  assert.deepStrictEqual([byId.codex.running, byId.codex.enabled, byId.codex.detected, byId.codex.mode, byId.codex.location], [true, true, true, 'deny', FAKE])
  assert.deepStrictEqual([byId.zcode.running, byId.zcode.enabled, byId.zcode.mode], [false, false, 'deny'])
  assert.deepStrictEqual([byId.opencode.running, byId.opencode.enabled, byId.opencode.optIn, byId.opencode.mode], [false, false, true, 'allow'])
})

test('/providers/:id/models shows every model and why one is not offered', async () => {
  const on = await call('GET', '/providers/codex/models')
  assert.strictEqual(on.status, 200)
  const [m] = on.body.models
  assert.deepStrictEqual([m.model, m.enabled, m.offered, m.reason, m.agent], ['gpt-test', true, true, null, 'gpt-test'])
  assert.strictEqual(on.body.pending, false)

  const logFrom = daemonLog().length
  writeConfig(goodConfig({ disabled: ['gpt-test'], models: ['gpt-*'] }))
  const off = (await call('GET', '/providers/codex/models')).body.models[0]
  assert.deepStrictEqual([off.enabled, off.offered, off.reason], [false, false, 'disabled'])
  assert.deepStrictEqual((await call('GET', '/agents')).body.agents, [])
  // A changed model list must not restart the app.
  assert.doesNotMatch(daemonLog().slice(logFrom), /provider codex: config changed/)

  writeConfig(goodConfig())
  assert.deepStrictEqual((await call('GET', '/agents')).body.agents.map((a: any) => a.name), ['gpt-test'])
  const zcode = (await call('GET', '/providers/zcode/models')).body
  assert.deepStrictEqual(zcode.models, [])
  assert.match(zcode.error, /ZCode/)
  assert.strictEqual((await call('GET', '/providers/nope/models')).status, 404)
})

test('/stats/models gives one model its hourly rows, and only changes after a stamp', async () => {
  const r = await call('GET', '/stats/models?provider=codex&model=gpt-test')
  assert.strictEqual(r.status, 200)
  assert.ok(r.body.rows.length >= 1 && r.body.stamp > 0, JSON.stringify(r.body))
  const turns = r.body.rows.reduce((n: number, x: any) => n + x.turns, 0)
  assert.ok(turns >= 1)
  assert.deepStrictEqual((await call('GET', `/stats/models?provider=codex&model=gpt-test&since=${r.body.stamp}`)).body.rows, [])
  assert.strictEqual((await call('GET', '/stats/models?provider=codex')).status, 400)
  assert.strictEqual((await call('GET', '/stats/models?provider=nope&model=x')).status, 404)
  assert.strictEqual((await call('POST', '/viewers/screen')).body.ok, true)
  assert.strictEqual((await call('DELETE', '/viewers/screen')).status, 200)
  assert.strictEqual((await call('GET', '/viewers/screen')).status, 404)
})

test('/subagents pages earlier subagents newest first, watches only given rows, and /status says when the helper started', async () => {
  const r = await call('GET', '/subagents?recent=3')
  assert.strictEqual(r.status, 200)
  assert.ok(Array.isArray(r.body.running))
  assert.ok(r.body.recent.length > 0 && r.body.recent.length <= 3)
  const first = r.body.recent[0]
  assert.deepStrictEqual([first.harness, first.harnessName, first.model, first.running], ['codex', 'Codex', 'gpt-test', false])
  assert.ok(first.turns >= 1 && first.changedAt > 0, JSON.stringify(first))
  assert.ok(r.body.recent.every((x: any, i: number, all: any[]) => i === 0 || all[i - 1].createdAt >= x.createdAt))
  assert.strictEqual((await call('GET', '/subagents?recent=-5')).body.recent.length, 1)
  const page = await call('GET', '/subagents/page?limit=1')
  assert.strictEqual(page.body.rows.length, 1)
  assert.ok(page.body.total >= r.body.recent.length, JSON.stringify(page.body.total))
  const at = `${page.body.rows[0].createdAt}:${page.body.rows[0].id}`
  const next = await call('GET', `/subagents/page?before=${encodeURIComponent(at)}&limit=500`)
  assert.ok(next.body.rows.every((x: any) => x.id !== page.body.rows[0].id))
  assert.strictEqual(next.body.more, false)
  const seen = await call('GET', `/subagents/changed?ids=${first.id}&since=0`)
  assert.deepStrictEqual(seen.body.rows.map((x: any) => x.id), [first.id])
  const quiet = await call('GET', `/subagents/changed?ids=${first.id}&since=${seen.body.stamp}&top=${encodeURIComponent(`${first.createdAt}:${first.id}`)}`)
  assert.deepStrictEqual([quiet.body.rows, quiet.body.newer], [[], []])
  assert.ok((await call('GET', '/status')).body.startedAt <= Date.now())
})

// Last: it replaces the helper this file started with one of its own.
test('restart replaces an idle helper with a new one', async () => {
  const before = (await call('GET', '/health')).body
  fs.chmodSync(command, 0o644)
  const restartedAt = Date.now()
  const env = { ...daemonEnv(), BITFROST_PRETEND_VERSION: '1.0.0' }
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', DAEMON, 'restart'], { env, encoding: 'utf8', timeout: 20_000 })
  assert.strictEqual(r.status, 0, r.stderr)
  assert.match(r.stdout, /restarted, pid \d+/)
  const after = await until('the restarted helper to load the release cache', async () => {
    const body = (await call('GET', '/health')).body
    return body.update?.checkedAt ? body : null
  })
  assert.notStrictEqual(after.pid, before.pid)
  assert.ok(after.update.checkedAt <= restartedAt)
  assert.deepEqual(after.update, { ...before.update, current: '1.0.0', available: false, checkedAt: after.update.checkedAt })
  assert.equal(after.command, null)
  await until('the old helper to exit', async () => daemon!.exitCode !== null)
  await call('POST', '/shutdown')
})
