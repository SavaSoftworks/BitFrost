// Copyright (C) 2026 Nick Germaine
// SPDX-License-Identifier: GPL-3.0-only
//
// BitFrost is free software: you can share and change it under the GNU General
// Public License, version 3 only. It comes with no warranty. See LICENSE.

// Tests for AgyProvider. fake-agy.mjs stands in for the Antigravity CLI, playing either
// a real agy 1.3.5 run from fixtures/agy/ or scripted steps. The bridge plugin is
// installed into a temporary home and its hook runs for real against a small bridge.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn as nodeSpawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { AgyProvider, agyEndReason, agyProvider, bridgeCurrent, bridgeDir, bridgeLoaded, foldModels, installBridge, resolveAgy, uninstallBridge } from '../providers/agy.ts'
import { Session } from '../session.ts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const FAKE = path.join(HERE, 'fake-agy.mjs')
const FIXTURES = path.join(HERE, 'fixtures', 'agy')
const MODEL = 'gemini-3.8-flash'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(desc: string, ready: () => boolean) {
  const deadline = Date.now() + 10000
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${desc}`)
    await sleep(10)
  }
}

type Run = { provider: AgyProvider; dir: string; cwd: string; home: string; log: () => any[]; stop: () => Promise<void>; logs: string[] }

async function fake(t: any, scenario: any, { bridge = true, loaded }: { bridge?: boolean; loaded?: boolean } = {}): Promise<Run> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bfagy-'))
  const home = path.join(dir, 'home')
  const cwd = path.join(dir, 'work')
  fs.mkdirSync(cwd, { recursive: true })
  const pluginDir = bridgeDir(home)
  if (bridge) installBridge(pluginDir)
  const scenarioFile = path.join(dir, 'scenario.json')
  const logFile = path.join(dir, 'log.jsonl')
  fs.writeFileSync(scenarioFile, JSON.stringify({ models: path.join(FIXTURES, 'models.txt'), ...scenario }))
  process.env.BITFROST_AGY_SCENARIO = scenarioFile
  process.env.BITFROST_AGY_LOG = logFile
  process.env.BITFROST_AGY_PLUGIN_DIR = pluginDir
  const socket = path.join(dir, 'bridge.sock')
  const logs: string[] = []
  const oldLogs = path.join(dir, 'run', 'agy-auth')
  fs.mkdirSync(oldLogs, { recursive: true })
  fs.writeFileSync(path.join(oldLogs, 'old.log'), 'old sign-in log')
  const provider = new AgyProvider({ bin: process.execPath, args: [FAKE], log: (m) => logs.push(m), runDir: path.join(dir, 'run'), socket, bridgeLoaded: async () => loaded ?? bridge })
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', async () => {
      const reply = await provider.bridge(String(req.headers['x-bitfrost-token'] ?? ''), JSON.parse(body))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(reply ? JSON.stringify(reply) : '')
    })
  })
  await new Promise<void>((resolve) => server.listen(socket, resolve))
  const log = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])
  const stop = async () => {
    provider.dispose()
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await sleep(50)
    fs.rmSync(dir, { recursive: true, force: true })
  }
  t.after(stop)
  return { provider, dir, cwd, home, log, stop, logs }
}

async function spawn(run: Run, { effort = 'low', canAskUser = true, yolo = false, autoReview = false, prompt = 'Do the task.', developerInstructions }: { effort?: string; canAskUser?: boolean; yolo?: boolean; autoReview?: boolean; prompt?: string; developerInstructions?: string } = {}): Promise<Session> {
  const session = new Session({ id: '', harness: 'agy', agent: 'test', model: MODEL, cwd: run.cwd, state: 'idle' })
  await run.provider.spawnSession(session, { model: MODEL, effort, cwd: run.cwd, prompt, canAskUser, yolo, autoReview, developerInstructions })
  return session
}

const types = (s: Session) => s.events.filter((e) => !['user_input', 'input_consumed'].includes(e.type)).map((e) => e.type)
const all = (s: Session, type: string): any[] => s.events.filter((e) => e.type === type)
const find = (s: Session, type: string): any => s.events.find((e) => e.type === type)
const done = (s: Session, n = 1) => until(`${n} finished turn(s)`, () => all(s, 'turn_completed').length >= n)
const asked = (s: Session, type: string, n = 1) => until(`${type} ${n}`, () => all(s, type).length >= n).then(() => all(s, type)[n - 1])
const spawned = (run: Run) => run.log().filter((e) => e.args)
const hookOut = (run: Run, hook: string) => run.log().filter((e) => e.hook === hook).map((e) => (e.out ? JSON.parse(e.out) : null))

test('effort variants fold into one model, with each maker named and the list kept for a few minutes', async (t) => {
  const run = await fake(t, {})
  const models = await run.provider.listModels()
  assert.deepStrictEqual(models.map((m) => [m.model, m.provider, m.displayName, m.efforts, m.defaultEffort, m.isDefault]), [
    ['gemini-3.8-flash', 'Google', 'Gemini 3.8 Flash', ['low', 'medium', 'high'], 'medium', true],
    ['claude-sonnet-4-6', 'Anthropic', 'Claude Sonnet 4.6 (Thinking)', [], null, false],
    ['claude-opus-4-6-thinking', 'Anthropic', 'Claude Opus 4.6 (Thinking)', [], null, false],
    ['gpt-oss-120b', 'OpenAI', 'GPT-OSS 120B', ['medium'], 'medium', false],
  ])
  await run.provider.listModels()
  const again = new AgyProvider({ bin: process.execPath, args: [FAKE], log: () => {}, runDir: path.join(run.dir, 'run'), socket: '' })
  assert.strictEqual((await again.listModels()).length, 4)
  assert.strictEqual(run.log().filter((e) => e.models).length, 1)
  await again.listModels(true)
  assert.strictEqual(run.log().filter((e) => e.models).length, 2)

  // The chosen effort picks the model id Antigravity runs.
  const session = await spawn(run, { effort: 'high' })
  await done(session)
  assert.strictEqual(spawned(run)[0].args[spawned(run)[0].args.indexOf('--model') + 1], 'gemini-3.8-flash-high')
  assert.strictEqual(session.nativeRef.model, 'gemini-3.8-flash-high')
})

test('a listing that fails asks the user to sign in', async (t) => {
  const run = await fake(t, { modelsError: 'Please sign in to view available models. Launch the CLI without arguments to sign in.' })
  await assert.rejects(run.provider.listModels(), /not signed in\. Open Antigravity and sign in/)
  assert.deepStrictEqual(foldModels('Fetching available models...\n').models, [])
})

test('Antigravity lists models and runs without collecting sign-in logs', async (t) => {
  const run = await fake(t, { turns: [{ steps: [{ text: 'Done.' }] }] })
  assert.ok((await run.provider.listModels()).some((model) => model.model === MODEL))
  const session = await spawn(run)
  await done(session)
  const end = find(session, 'turn_completed')
  assert.deepStrictEqual([end.status, end.finalText], ['completed', 'Done.'])
  assert.equal(spawned(run)[0].args.includes('--log-file'), false)
  assert.equal(fs.existsSync(path.join(run.dir, 'run', 'agy-auth')), false)
})

test('Antigravity reports classified errors after a denial', async (t) => {
  const cases = [
    [{ error: 'Credits exhausted' }, 'quota_exhausted'],
    [{ error: 'Rate limited' }, 'rate_limited'],
    [{ error: 'Please sign in again' }, 'auth'],
    [{ exit: 2 }, 'crashed'],
    [{ error: 'Unexpected failure' }, 'permission_denied'],
  ] as const
  for (const [ending, reason] of cases) {
    await t.test(reason, async (t) => {
      const run = await fake(t, { turns: [{ steps: [{ tool: 'schedule', args: {} }, ending] }] })
      const session = await spawn(run)
      await done(session)
      const end = find(session, 'turn_completed')
      assert.equal(end.reason, reason)
      assert.match(end.error, /cannot use schedule/)
      if (reason !== 'permission_denied') assert.ok(end.error.includes('error' in ending ? ending.error : 'exit 2'))
    })
  }
})

test('Antigravity skips diffs for a FIFO and for oversized files', async (t) => {
  const edit = (file: string, write?: [string, string]) => ({ tool: 'write_to_file', args: { TargetFile: file }, write })
  const large = 'x'.repeat((1 << 20) + 1)
  const run = await fake(t, { turns: [{ steps: [edit('fifo'), edit('large'), edit('grows', ['grows', large])] }] })
  const fifo = spawnSync('mkfifo', [path.join(run.cwd, 'fifo')])
  assert.equal(fifo.status, 0, String(fifo.stderr))
  fs.writeFileSync(path.join(run.cwd, 'large'), large)
  fs.writeFileSync(path.join(run.cwd, 'grows'), 'small')
  const session = await spawn(run)
  await done(session)
  assert.equal(find(session, 'turn_completed').status, 'completed')
  assert.equal(all(session, 'file_change').length, 0)
  assert.equal(all(session, 'tool_completed').length, 3)
})

test('a signed-out run reports an authentication error', async (t) => {
  const run = await fake(t, { startupError: 'error: Please sign in to continue.' })
  const session = await spawn(run)
  await done(session)
  const end = find(session, 'turn_completed')
  assert.deepStrictEqual([end.status, end.reason], ['failed', 'auth'])
  assert.match(end.error, /Open Antigravity and sign in/)
})

test('a real run replays with approvals, a denial and its reason, diffs, and usage once per request', async (t) => {
  const fixture = path.join(FIXTURES, 'real-basic.jsonl')
  const run = await fake(t, { turns: [{ fixture, part: 0, writes: { 8: ['notes.txt', 'hi\n'], 10: ['notes.txt', 'bye\n'] } }, { fixture, part: 1 }] })
  fs.writeFileSync(path.join(run.cwd, 'f.txt'), 'a\nb\n')
  const session = await spawn(run, { developerInstructions: 'You are a delegated subagent.' })
  for (let n = 1; n <= 3; n++) {
    const a = await asked(session, 'approval_requested', n)
    if (a.title.includes('b.txt')) run.provider.resolveApproval(session, a.approvalId, 'deny', 'Not b.txt; use c.txt instead')
    else run.provider.resolveApproval(session, a.approvalId, 'allow')
  }
  await done(session)
  assert.deepStrictEqual(types(session), [
    'turn_started',
    'usage', 'command_started', 'approval_requested', 'approval_resolved', 'command_completed',
    'usage', 'command_started', 'approval_requested', 'approval_resolved', 'command_completed',
    'usage', 'command_started', 'approval_requested', 'approval_resolved', 'command_completed',
    'usage', 'file_change',
    'usage', 'file_change',
    'usage', 'tool_started', 'tool_completed',
    'text', 'usage',
    'turn_completed',
  ])
  const approvals = all(session, 'approval_requested')
  assert.deepStrictEqual(approvals.map((a) => [a.kind, a.title, a.tool, a.input.command]), [
    ['command', 'run `touch a.txt`', 'Bash', 'touch a.txt'],
    ['command', 'run `touch b.txt`', 'Bash', 'touch b.txt'],
    ['command', 'run `touch c.txt`', 'Bash', 'touch c.txt'],
  ])
  assert.strictEqual(approvals[0].itemId, 'b4f239ef-7d82-4f89-b06e-a0eb354e0b70:2')
  // The denial reason reaches the model as the tool's error.
  const commands = all(session, 'command_completed')
  assert.deepStrictEqual(commands.map((c) => c.status), ['completed', 'failed', 'completed'])
  assert.match(commands[1].output, /Not b\.txt; use c\.txt instead/)
  assert.deepStrictEqual(hookOut(run, 'PreToolUse')[1], { decision: 'deny', reason: 'Not b.txt; use c.txt instead' })
  assert.deepStrictEqual(all(session, 'file_change').map((f) => [path.basename(f.changes[0].path), f.changes[0].kind, f.changes[0].diff]), [
    ['notes.txt', 'add', '@@ -0,0 +1,1 @@\n+hi'],
    ['notes.txt', 'update', '@@ -1,1 +1,1 @@\n-hi\n+bye'],
  ])
  const read = find(session, 'tool_completed')
  assert.deepStrictEqual([read.name, read.input.file_path, read.ok, read.output], ['Read', path.join(run.cwd, 'f.txt'), true, '3 lines, 4 bytes'])
  // Cached input counts inside input tokens, and each request is reported once.
  const usage = all(session, 'usage')
  assert.deepStrictEqual(usage.map((u) => u.inputTokens), [11903, 12108, 12325, 12530, 12825, 13237, 13581])
  assert.deepStrictEqual(usage.map((u) => u.cachedInputTokens), [0, 0, 0, 10059, 0, 0, 0])
  assert.strictEqual(new Set(usage.map((u) => u.requestId)).size, usage.length)
  const end = find(session, 'turn_completed')
  assert.deepStrictEqual([end.status, end.reason], ['completed', 'end_turn'])
  assert.match(end.finalText, /^DONE\n\nFiles:/)
  assert.ok(end.finalText.includes(run.cwd))
  // The instructions lead the first message only, and the run is gated by the hook.
  assert.deepStrictEqual(run.log().filter((e) => e.input !== undefined).map((e) => e.input), ['You are a delegated subagent.\n\nDo the task.'])
  const args = spawned(run)[0].args
  assert.deepStrictEqual(args.slice(0, 8), ['-p=', '--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands', '--model', 'gemini-3.8-flash-low'])
  assert.ok(args.includes('--dangerously-skip-permissions'))
  assert.strictEqual(spawned(run)[0].env.token, (run.provider as any).states.get(session.info.id).proc.token)
  assert.strictEqual(session.nativeRef.conversationId, 'b4f239ef-7d82-4f89-b06e-a0eb354e0b70')

  // A second message runs on the same process.
  await session.deliver(run.provider, 'Now reply with just the word SECOND.')
  await done(session, 2)
  assert.strictEqual(all(session, 'turn_completed')[1].finalText, 'SECOND')
  assert.strictEqual(spawned(run).length, 1)
  assert.deepStrictEqual(run.log().filter((e) => e.input !== undefined).map((e) => e.input).slice(1), ['Now reply with just the word SECOND.'])
})

test('allow_session lets the same command through for the rest of the task', async (t) => {
  const cmd = { CommandLine: 'npm test', Cwd: '/elsewhere' }
  const run = await fake(t, { turns: [{ steps: [{ tool: 'run_command', args: cmd }, { tool: 'run_command', args: cmd }, { tool: 'run_command', args: { CommandLine: 'npm run build' } }, { text: 'Done.' }] }] })
  const session = await spawn(run)
  const first = await asked(session, 'approval_requested')
  assert.strictEqual(first.detail.split('\n').at(-1), 'In /elsewhere')
  run.provider.resolveApproval(session, first.approvalId, 'allow_session')
  const third = await asked(session, 'approval_requested', 2)
  assert.strictEqual(third.input.command, 'npm run build')
  run.provider.resolveApproval(session, third.approvalId, 'deny')
  await done(session)
  assert.deepStrictEqual(all(session, 'command_completed').map((c) => c.status), ['completed', 'completed', 'failed'])
  assert.deepStrictEqual(hookOut(run, 'PreToolUse'), [{ decision: 'allow' }, { decision: 'allow' }, { decision: 'deny', reason: 'The user denied permission.' }])
  assert.deepStrictEqual(all(session, 'approval_resolved').map((a) => a.decision), ['allow_session', 'deny'])
})

test('Antigravity settles deferred approvals across a stopped turn', async (t) => {
  for (const decision of ['allow', 'allow_session', 'deny'] as const) {
    await t.test(decision, async (t) => {
      const call = { tool: 'run_command', args: { CommandLine: 'printf retry' }, endOnDeny: true }
      const run = await fake(t, { turns: [{ steps: [call] }], resumed: [{ steps: [call, call, { text: 'Done.' }] }] })
      const session = await spawn(run)
      const first = await asked(session, 'approval_requested')
      assert.equal(run.provider.resolveApproval(session, first.approvalId, 'defer', 'Wait for the lead.'), true)
      await session.stop(run.provider, 'host', { preserveQueue: true })
      assert.equal(find(session, 'approval_resolved').decision, 'deny')
      assert.equal(find(session, 'turn_completed').status, 'interrupted')
      assert.equal(run.provider.settleDeferred(session, first.approvalId, decision), true)
      assert.equal(run.provider.settleDeferred(session, first.approvalId, decision), false)
      await session.deliver(run.provider, 'Retry.', 'queue')
      if (decision !== 'allow_session') {
        const retry = await asked(session, 'approval_requested', 2)
        assert.equal(all(session, 'command_completed').filter((e) => e.status === 'completed').length, decision === 'allow' ? 1 : 0)
        run.provider.resolveApproval(session, retry.approvalId, 'deny', 'The lead blocked this.')
      }
      await done(session, 2)
      const end = all(session, 'turn_completed').at(-1)
      if (decision === 'allow_session') {
        assert.equal(all(session, 'approval_requested').length, 1)
        assert.equal(end.status, 'completed')
      } else {
        assert.deepEqual([end.status, end.reason, end.error], ['failed', 'permission_denied', 'The lead blocked this.'])
      }
    })
  }
})

test('Antigravity discards an unused settled allow after its next turn', async (t) => {
  const call = { tool: 'run_command', args: { CommandLine: 'printf retry' }, endOnDeny: true }
  const run = await fake(t, { turns: [{ steps: [call] }, { steps: [{ text: 'Other work.' }] }, { steps: [call] }] })
  const session = await spawn(run)
  const first = await asked(session, 'approval_requested')
  assert.equal(run.provider.resolveApproval(session, first.approvalId, 'defer'), true)
  await done(session)
  assert.equal(run.provider.settleDeferred(session, first.approvalId, 'allow'), true)
  await session.deliver(run.provider, 'Do something else.', 'queue')
  await done(session, 2)
  await session.deliver(run.provider, 'Retry.', 'queue')
  const second = await asked(session, 'approval_requested', 2)
  run.provider.resolveApproval(session, second.approvalId, 'deny')
  await done(session, 3)
})

test('Antigravity YOLO keeps hard denies and questions at the bridge', async (t) => {
  const run = await fake(t, { turns: [{ steps: [
    { tool: 'run_command', args: { CommandLine: 'printf yolo' } },
    { tool: 'schedule', args: {} },
    { tool: 'ask_question', args: { questions: [{ question: 'Which color?' }] } },
    { text: 'Done.' },
  ] }] })
  const session = await spawn(run, { yolo: true })
  const question = await asked(session, 'question_asked')
  await run.provider.answerQuestion(session, question.questionId, { [question.questions[0].id]: ['Blue'] }, false)
  await done(session)
  assert.equal(session.nativeRef.yolo, true)
  assert.equal(all(session, 'approval_requested').length, 0)
  const [command, scheduled, answer] = hookOut(run, 'PreToolUse')
  assert.equal(command.decision, 'allow')
  assert.match(scheduled.reason, /scheduled outside BitFrost/)
  assert.match(answer.reason, /Blue/)
  assert.equal(find(session, 'turn_completed').status, 'completed')
})

const outsideCommand = { tool: 'run_command', args: { Cwd: '/elsewhere', CommandLine: 'touch note.txt' } }
const localEdit = { tool: 'write_to_file', args: { TargetFile: 'note.txt' }, write: ['note.txt', 'hello'] }

test('Review model mode delegates to Antigravity after local gates and questions', async (t) => {
  const run = await fake(t, { toolPermission: 'always-proceed', turns: [{ steps: [
    outsideCommand,
    { tool: 'invoke_subagent', args: {} },
    { tool: 'schedule', args: {} },
    { tool: 'ask_permission', args: {} },
    { tool: 'ask_question', args: { questions: [{ question: 'Which color?' }] } },
    { tool: 'view_file', args: { AbsolutePath: 'note.txt' } },
    localEdit,
  ] }] })
  const session = await spawn(run, { autoReview: true })
  const question = await asked(session, 'question_asked')
  await run.provider.answerQuestion(session, question.questionId, { [question.questions[0].id]: ['Blue'] }, false)
  await done(session)
  assert.equal(run.provider.capabilities.autoReview, true)
  assert.equal(session.nativeRef.autoReview, true)
  const { args } = spawned(run)[0]
  assert.ok(!args.includes('--dangerously-skip-permissions') && !args.includes('--mode'))
  assert.deepEqual(run.log().find((e) => e.hook === 'PreToolUse'), { hook: 'PreToolUse', code: 0, out: '', err: '' })
  const [, nested, scheduled, permission, answer, read, edit] = hookOut(run, 'PreToolUse')
  assert.match(nested.reason, /nested subagents/)
  assert.match(scheduled.reason, /scheduled outside BitFrost/)
  assert.match(permission.reason, /asks the user itself/)
  assert.match(answer.reason, /Blue/)
  assert.deepEqual([read.decision, edit.decision], ['allow', 'allow'])
  assert.equal(fs.readFileSync(path.join(run.cwd, 'note.txt'), 'utf8'), 'hello')
  assert.equal(all(session, 'approval_requested').length, 0)
  assert.equal(find(session, 'turn_completed').status, 'completed')
})

test('Review model mode reports headless refusals and preserves classified errors', async (t) => {
  const run = await fake(t, { turns: [
    { steps: [{ text: 'I will try.' }, outsideCommand] },
    { steps: [outsideCommand, { text: 'I can continue.' }] },
    { steps: [{ text: 'No new refusal.' }] },
    { steps: [outsideCommand, { error: 'Quota exhausted' }] },
  ] })
  const session = await spawn(run, { autoReview: true })
  await done(session)
  const refusal = "Antigravity's permission settings refused: RunCommand touch note.txt"
  const first = find(session, 'turn_completed')
  assert.deepEqual([first.status, first.reason, first.error], ['failed', 'permission_denied', refusal])
  await session.deliver(run.provider, 'Continue.')
  await done(session, 2)
  assert.equal(all(session, 'turn_completed')[1].status, 'completed')
  await session.deliver(run.provider, 'Continue again.')
  await done(session, 3)
  assert.equal(all(session, 'turn_completed')[2].status, 'completed')
  await session.deliver(run.provider, 'Try once more.')
  await done(session, 4)
  const last = all(session, 'turn_completed')[3]
  assert.deepEqual([last.status, last.reason, last.error], ['failed', 'quota_exhausted', `Quota exhausted\n${refusal}`])
  assert.equal(all(session, 'approval_requested').length, 0)
})

test('review refuses after buffered text and recovers before a later allowed pass', async (t) => {
  const run = await fake(t, { turns: [
    { steps: [{ ...outsideCommand, bufferedText: 'I will try.', doneOnDeny: true }] },
    { steps: [outsideCommand, { text: 'I recovered.' }, { ...outsideCommand, allow: true }] },
    { steps: [{ resetDenied: true }, { ...outsideCommand, refusal: 'x'.repeat(300) }] },
  ] })
  const session = await spawn(run, { autoReview: true })
  await done(session)
  assert.equal(find(session, 'turn_completed').reason, 'permission_denied')
  await session.deliver(run.provider, 'Continue.')
  await done(session, 2)
  assert.equal(all(session, 'turn_completed')[1].status, 'completed')
  await session.deliver(run.provider, 'Try again.')
  await done(session, 3)
  assert.equal(all(session, 'turn_completed')[2].error, "Antigravity's permission settings refused: " + 'x'.repeat(200))
})

test('a review refusal in the SIGINT result leaves the turn interrupted', async (t) => {
  const run = await fake(t, { turns: [{ steps: [outsideCommand, { text: 'I recovered.' }, { block: true }] }] })
  const session = await spawn(run, { autoReview: true })
  await asked(session, 'text')
  await session.stop(run.provider, 'host')
  const end = find(session, 'turn_completed')
  assert.deepEqual([end.status, end.reason], ['interrupted', 'interrupted'])
  assert.ok(run.log().some((e) => e.signal === 'SIGINT'))
})

test('review allows read-only commands and task status or list at the bridge', async (t) => {
  const run = await fake(t, { turns: [{ steps: [
    { tool: 'run_command', args: { CommandLine: 'ls -la' } },
    ...['status', 'list'].map((Action) => ({ tool: 'manage_task', args: { Action } })),
  ] }] })
  const session = await spawn(run, { autoReview: true })
  await done(session)
  assert.deepEqual(hookOut(run, 'PreToolUse'), Array(3).fill({ decision: 'allow' }))
  assert.equal(find(session, 'turn_completed').status, 'completed')
})

test('review emits a diff only for a passed edit that changed the file', async (t) => {
  const edit = { tool: 'write_to_file', args: { TargetFile: '../note.txt' }, write: ['../note.txt', 'new\n'], omitToolError: true }
  const newFile = { ...edit, args: { TargetFile: '../new.txt' }, write: ['../new.txt', 'new\n'] }
  const run = await fake(t, { turns: [
    { steps: [{ ...edit, allow: true }] },
    { steps: [edit, newFile] },
  ] })
  fs.writeFileSync(path.join(run.dir, 'note.txt'), 'old\n')
  const session = await spawn(run, { autoReview: true })
  await done(session)
  assert.match(find(session, 'file_change').changes[0].diff, /-old\n\+new/)
  await session.deliver(run.provider, 'Try again.')
  await done(session, 2)
  assert.equal(all(session, 'file_change').length, 1)
  assert.equal(all(session, 'tool_completed').length, 2)
  assert.equal(all(session, 'turn_completed')[1].reason, 'permission_denied')
  assert.ok(!fs.existsSync(path.join(run.dir, 'new.txt')))
})

test('setAutoMode saves before attach and leaves a YOLO ref alone', async (t) => {
  const run = await fake(t, {})
  const session = new Session({ id: '', harness: 'agy', agent: 'test', model: MODEL, cwd: run.cwd, state: 'idle' })
  session.setNativeRef({ conversationId: 'saved', yolo: true })
  run.provider.setAutoMode(session)
  assert.deepEqual(session.nativeRef, { conversationId: 'saved', yolo: true })
  session.setNativeRef({ conversationId: 'saved', yolo: false })
  run.provider.setAutoMode(session)
  assert.deepEqual(session.nativeRef, { conversationId: 'saved', yolo: false, autoReview: true })
})

test('a retired process cannot pass a tool call during a review turn', async (t) => {
  const run = await fake(t, { turns: [{ steps: [{ block: true }] }], resumed: [{ steps: [{ text: 'Ready.' }, { block: true }] }] })
  const session = await spawn(run)
  await until('the prompt', () => run.log().some((e) => e.input))
  await session.stop(run.provider, 'host')
  run.provider.setAutoMode(session)
  await session.deliver(run.provider, 'Start review.')
  await asked(session, 'text')
  const [first, next] = spawned(run)
  const hook = { hook: 'PreToolUse', input: { toolCall: { name: outsideCommand.tool, args: outsideCommand.args } } }
  assert.notEqual(first.env.token, next.env.token)
  assert.equal((await run.provider.bridge(first.env.token, hook))?.decision, 'deny')
  assert.equal((await run.provider.bridge(next.env.token, hook))?.decision, 'pass')
})

test('switching to Review model mode applies on the next run', async (t) => {
  const run = await fake(t, { toolPermission: 'always-proceed', turns: [{ steps: [outsideCommand, { text: 'Done.' }] }], resumed: [{ steps: [outsideCommand] }] })
  const session = await spawn(run)
  const approval = await asked(session, 'approval_requested')
  run.provider.setAutoMode(session)
  assert.equal(session.nativeRef.autoReview, true)
  run.provider.resolveApproval(session, approval.approvalId, 'allow')
  await done(session)
  await session.deliver(run.provider, 'Try again.')
  await done(session, 2)
  const [first, next] = spawned(run)
  assert.ok(first.args.includes('--dangerously-skip-permissions'))
  assert.ok(!next.args.includes('--dangerously-skip-permissions') && !next.args.includes('--mode'))
  assert.ok(next.args.includes('--conversation'))
  assert.deepEqual(hookOut(run, 'PreToolUse'), [{ decision: 'allow' }, null])
  assert.equal(all(session, 'approval_requested').length, 1)
})

test('subagent and scheduling tools are refused, reads and edits in the folder pass, and the rest is asked', async (t) => {
  const outside = path.join(os.tmpdir(), 'bfagy-outside.txt')
  const steps = [
    ...['invoke_subagent', 'define_subagent', 'manage_subagents', 'browser_subagent', 'send_message', 'run_workflow', 'schedule'].map((tool) => ({ tool, args: { Prompt: 'x' } })),
    { tool: 'ask_permission', args: { Reason: 'x' } },
    { tool: 'view_file', args: { AbsolutePath: '/etc/hostname' } },
    { tool: 'grep_search', args: { Query: 'x' } },
    { tool: 'run_command', args: { CommandLine: 'ls -la' } },
    { tool: 'manage_task', args: { Action: 'status', TaskId: 't1' } },
    { tool: 'write_to_file', args: { TargetFile: 'new.txt', CodeContent: 'hi' }, write: ['new.txt', 'hi'] },
    { tool: 'write_to_file', args: { TargetFile: outside, CodeContent: 'hi' } },
    { tool: 'read_url_content', args: { Url: 'https://example.com' } },
    { text: 'Done.' },
  ]
  const run = await fake(t, { turns: [{ steps }] })
  const session = await spawn(run)
  const write = await asked(session, 'approval_requested')
  assert.deepStrictEqual([write.kind, write.title, write.tool], ['file_change', `create ${outside}`, 'Write'])
  run.provider.resolveApproval(session, write.approvalId, 'deny', 'Stay in the folder.')
  const fetch = await asked(session, 'approval_requested', 2)
  assert.deepStrictEqual([fetch.kind, fetch.title, fetch.tool, fetch.input.url], ['permissions', 'fetch https://example.com', 'WebFetch', 'https://example.com'])
  run.provider.resolveApproval(session, fetch.approvalId, 'allow')
  await done(session)
  const replies = hookOut(run, 'PreToolUse')
  for (const r of replies.slice(0, 7)) assert.match(r.reason, /^BitFrost subagents cannot use \w+: nested subagents/)
  assert.match(replies[7].reason, /Call the tool you need directly/)
  assert.deepStrictEqual(replies.slice(8, 13), Array(5).fill({ decision: 'allow' }))
  assert.deepStrictEqual(replies.slice(13), [{ decision: 'deny', reason: 'Stay in the folder.' }, { decision: 'allow' }])
  assert.strictEqual(all(session, 'approval_requested').length, 2)
  const change = find(session, 'file_change')
  assert.deepStrictEqual([change.changes[0].path, change.changes[0].kind], [path.join(run.cwd, 'new.txt'), 'add'])
})

test('read_file maps to Read and preserves the output summary', async (t) => {
  const summary = '3 lines, 17 bytes'
  const run = await fake(t, { turns: [{ steps: [
    { tool: 'read_file', args: { Path: 'notes.txt' }, output: summary },
  ] }] })
  const session = await spawn(run)
  await done(session)
  assert.deepEqual(hookOut(run, 'PreToolUse'), [{ decision: 'allow' }])
  const read = find(session, 'tool_completed')
  assert.deepEqual([read.name, read.input, read.ok, read.output], ['Read', { file_path: path.join(run.cwd, 'notes.txt') }, true, summary])
})

test('edit_file uses hook arguments for Edit and records the actual diff', async (t) => {
  const run = await fake(t, { turns: [{ steps: [
    { tool: 'edit_file', args: { Path: 'notes.txt', Replacement: 'BETA', Target: 'beta' }, write: ['notes.txt', 'alpha\nBETA\ngamma\n'] },
  ] }] })
  const file = path.join(run.cwd, 'notes.txt')
  fs.writeFileSync(file, 'alpha\nbeta\ngamma\n')
  const session = await spawn(run)
  await done(session)
  assert.deepEqual(hookOut(run, 'PreToolUse'), [{ decision: 'allow' }])
  assert.equal(all(session, 'approval_requested').length, 0)
  const edit = find(session, 'tool_completed')
  assert.deepEqual([edit.name, edit.input, edit.ok], ['Edit', { file_path: file, old_string: 'beta', new_string: 'BETA' }, true])
  const change = find(session, 'file_change')
  assert.equal(change.itemId, edit.itemId)
  assert.deepEqual(change.changes, [{ path: file, kind: 'update', movePath: null, diff: '@@ -1,3 +1,3 @@\n alpha\n-beta\n+BETA\n gamma' }])
  assert.deepEqual(session.events.filter((e) => 'itemId' in e && e.itemId === edit.itemId).map((e) => e.type), [
    'tool_started', 'file_change', 'tool_completed',
  ])
})

test('edit_file with only stream parameters falls back to the runtime name', async (t) => {
  const run = await fake(t, { turns: [{ steps: [
    { tool: 'edit_file', args: { Path: 'notes.txt' }, skipToolHook: true },
  ] }] })
  const session = await spawn(run)
  await done(session)
  assert.deepEqual(hookOut(run, 'PreToolUse'), [])
  assert.equal(all(session, 'file_change').length, 0)
  const file = path.join(run.cwd, 'notes.txt')
  for (const type of ['tool_started', 'tool_completed']) {
    const event = find(session, type)
    assert.equal(event.name, 'edit_file')
    assert.deepEqual(event.input, { file_path: file, Path: file })
  }
  assert.equal(find(session, 'turn_completed').status, 'completed')
})

test('successive edit_file calls to the same file record separate diffs', async (t) => {
  const first = 'ALPHA\nbeta\n'
  const last = 'ALPHA\nBETA\n'
  const run = await fake(t, { turns: [{ steps: [
    { tool: 'edit_file', args: { Path: 'notes.txt', Replacement: 'ALPHA', Target: 'alpha' }, write: ['notes.txt', first] },
    { tool: 'edit_file', args: { Path: 'alias.txt', Replacement: 'BETA', Target: 'beta' }, write: ['alias.txt', last] },
  ] }] })
  const file = path.join(run.cwd, 'notes.txt')
  const alias = path.join(run.cwd, 'alias.txt')
  fs.writeFileSync(file, 'alpha\nbeta\n')
  fs.symlinkSync(file, alias)
  const release = Promise.withResolvers<void>()
  let secondGate = false
  let reads = 0
  let cwdReads = 0
  const open = fs.promises.open
  const realpath = fs.promises.realpath
  t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
    if (args[0] === file && ++reads === 2) await release.promise
    return open(...args)
  })
  t.mock.method(fs.promises, 'realpath', async (filePath: Parameters<typeof realpath>[0]) => {
    if (filePath === run.cwd) cwdReads++
    if (filePath === alias) secondGate = true
    return realpath(filePath)
  })
  const session = await spawn(run)
  try {
    await until('the second edit gate during the first snapshot', () => reads === 2 && secondGate)
    await sleep(50)
    assert.equal(fs.readFileSync(file, 'utf8'), first)
  } finally {
    release.resolve()
  }
  await done(session)
  assert.equal(cwdReads, 1)
  assert.equal(fs.readFileSync(file, 'utf8'), last)
  assert.deepEqual(all(session, 'file_change').map((e) => e.changes[0].diff), [
    '@@ -1,2 +1,2 @@\n-alpha\n+ALPHA\n beta',
    '@@ -1,2 +1,2 @@\n ALPHA\n-beta\n+BETA',
  ])
})

test('edit_file outside the task folder asks for approval', async (t) => {
  const run = await fake(t, { turns: [{ steps: [
    { tool: 'edit_file', args: { Path: '../notes.txt', Replacement: '$& BETA', Target: 'beta' }, write: ['../notes.txt', '$& BETA\nbeta\n'] },
  ] }] })
  const file = path.join(run.dir, 'notes.txt')
  fs.writeFileSync(file, 'beta\nbeta\n')
  const session = await spawn(run)
  const approval = await asked(session, 'approval_requested')
  assert.deepEqual([approval.kind, approval.title, approval.tool, approval.input], [
    'file_change', `edit ${file}`, 'Edit', { file_path: file, old_string: 'beta', new_string: '$& BETA' },
  ])
  assert.equal(approval.detail, `@@ -1,2 +1,2 @@\n-beta\n+$& BETA\n beta\nIn ${run.cwd}`)
  run.provider.resolveApproval(session, approval.approvalId, 'deny', 'Stay in the folder.')
  await done(session)
  assert.deepEqual(hookOut(run, 'PreToolUse'), [{ decision: 'deny', reason: 'Stay in the folder.' }])
  assert.equal(fs.readFileSync(file, 'utf8'), 'beta\nbeta\n')
  assert.equal(all(session, 'file_change').length, 0)
})

test('edit_file approval has no preview when the file is missing', async (t) => {
  const run = await fake(t, { turns: [{ steps: [
    { tool: 'edit_file', args: { Path: '../missing.txt', Replacement: 'BETA', Target: 'beta' } },
  ] }] })
  const session = await spawn(run)
  const approval = await asked(session, 'approval_requested')
  assert.equal(approval.detail, `In ${run.cwd}`)
  run.provider.resolveApproval(session, approval.approvalId, 'deny')
  await done(session)
})

test('run_command gives the Bash row its description from the hook', async (t) => {
  const description = 'List files in current folder'
  const output = 'Command exited with code 0.\n\nCommand output:\ntotal 4\r\n...'
  const run = await fake(t, { turns: [{ steps: [
    { tool: 'run_command', args: { CommandLine: 'ls -la', WaitMsBeforeAsync: 5000, toolSummary: description }, shown: { CommandLine: 'ls -la' }, output, doneOnly: true },
  ] }] })
  const session = await spawn(run)
  await done(session)
  const started = find(session, 'command_started')
  const completed = find(session, 'command_completed')
  assert.deepEqual([started.command, started.summary], ['ls -la', description])
  assert.deepEqual([completed.command, completed.summary, completed.output, completed.status], ['ls -la', description, output, 'completed'])
})

test('search_web maps to WebSearch', async (t) => {
  const query = 'Arch Linux release date'
  const run = await fake(t, { turns: [{ steps: [{ tool: 'search_web', args: { query } }] }] })
  const session = await spawn(run)
  const approval = await asked(session, 'approval_requested')
  assert.deepEqual([approval.tool, approval.input], ['WebSearch', { query }])
  run.provider.resolveApproval(session, approval.approvalId, 'allow')
  await done(session)
  const search = find(session, 'tool_completed')
  assert.deepEqual([search.name, search.input, search.ok], ['WebSearch', { query }, true])
})

test('the runtime write_file name allows local writes and records actual changes', async (t) => {
  const run = await fake(t, { turns: [{ steps: [
    { tool: 'write_file', args: { Path: 'new.txt', Content: 'hello\n' }, write: ['new.txt', 'hello\n'] },
    { tool: 'write_file', args: { Path: 'new.txt', Content: 'hello\n' } },
  ] }] })
  const session = await spawn(run)
  await done(session)
  assert.deepEqual(hookOut(run, 'PreToolUse'), [{ decision: 'allow' }, { decision: 'allow' }])
  assert.equal(all(session, 'approval_requested').length, 0)
  const file = path.join(run.cwd, 'new.txt')
  const changes = all(session, 'file_change')
  assert.equal(changes.length, 1)
  assert.equal(changes[0].changes[0].path, file)
  assert.equal(changes[0].changes[0].kind, 'add')
  assert.match(changes[0].changes[0].diff, /^\+hello$/m)
  const completed = find(session, 'tool_completed')
  assert.deepEqual([completed.name, completed.input, completed.ok], ['Write', { file_path: file, content: 'hello\n' }, true])
})

test('write_file outside the task folder asks for approval', async (t) => {
  const run = await fake(t, { turns: [{ steps: [
    { tool: 'write_file', args: { Path: '../note.txt', Content: 'hello\n' }, write: ['../note.txt', 'hello\n'] },
  ] }] })
  const session = await spawn(run)
  const approval = await asked(session, 'approval_requested')
  const file = path.join(run.dir, 'note.txt')
  assert.deepEqual([approval.kind, approval.title, approval.tool, approval.input], [
    'file_change', `create ${file}`, 'Write', { file_path: file, content: 'hello\n' },
  ])
  assert.match(approval.detail, /\+hello/)
  assert.equal(fs.existsSync(file), false)
  run.provider.resolveApproval(session, approval.approvalId, 'deny', 'Stay in the folder.')
  await done(session)
  assert.deepEqual(hookOut(run, 'PreToolUse'), [{ decision: 'deny', reason: 'Stay in the folder.' }])
  assert.equal(fs.existsSync(file), false)
  assert.equal(all(session, 'file_change').length, 0)
})

test('review passes an outside write_file to Antigravity', async (t) => {
  const run = await fake(t, { turns: [{ steps: [
    { tool: 'write_file', args: { Path: '../note.txt', Content: 'hello\n' }, write: ['../note.txt', 'hello\n'], allow: true },
  ] }] })
  const session = await spawn(run, { autoReview: true })
  await done(session)
  assert.deepEqual(hookOut(run, 'PreToolUse'), [null])
  assert.equal(all(session, 'approval_requested').length, 0)
  const change = find(session, 'file_change').changes[0]
  assert.equal(change.path, path.join(run.dir, 'note.txt'))
  assert.match(change.diff, /\+hello/)
})

test('dangling links, git, and a command grant in another folder are all asked about', async (t) => {
  const steps = [
    { tool: 'write_to_file', args: { TargetFile: 'link.txt', CodeContent: 'hi' } },
    { tool: 'run_command', args: { CommandLine: 'git status' } },
    { tool: 'run_command', args: { CommandLine: 'rm -rf build' } },
    { tool: 'run_command', args: { CommandLine: 'rm -rf build', Cwd: '/elsewhere' } },
    { text: 'Done.' },
  ]
  const run = await fake(t, { turns: [{ steps }] })
  fs.symlinkSync(path.join(run.dir, 'missing', 'new.txt'), path.join(run.cwd, 'link.txt'))
  const session = await spawn(run)
  const titles: string[] = []
  for (let n = 1; n <= 4; n++) {
    const a = await asked(session, 'approval_requested', n)
    titles.push(a.title)
    run.provider.resolveApproval(session, a.approvalId, n === 3 ? 'allow_session' : 'deny')
  }
  await done(session)
  assert.match(titles[0], /link\.txt/)
  assert.deepStrictEqual(titles.slice(1), ['run `git status`', 'run `rm -rf build`', 'run `rm -rf build`'])
})

test('a task that cannot ask refuses what needs approval and every question', async (t) => {
  const run = await fake(t, { turns: [{ steps: [{ tool: 'run_command', args: { CommandLine: 'rm -rf build' } }, { tool: 'ask_question', args: { questions: [{ question: 'Which?', options: ['a', 'b'] }] } }, { tool: 'run_command', args: { CommandLine: 'pwd' } }, { text: 'Done.' }] }] })
  const session = await spawn(run, { canAskUser: false })
  await done(session)
  assert.deepStrictEqual(hookOut(run, 'PreToolUse'), [
    { decision: 'deny', reason: 'This BitFrost task runs without asking, so actions that need approval are refused.' },
    { decision: 'deny', reason: 'No one can answer questions in this task; use your best judgment.' },
    { decision: 'allow' },
  ])
  assert.strictEqual(all(session, 'approval_requested').length + all(session, 'question_asked').length, 0)
})

test('ask_question goes to the user and the answer comes back as the hook reason', async (t) => {
  const q = { questions: [{ is_multi_select: false, options: ['red', 'green', 'blue'], question: 'Which color do you want?' }] }
  const run = await fake(t, { turns: [{ steps: [{ tool: 'ask_question', args: q }, { text: 'green' }] }] })
  const session = await spawn(run)
  const asking = await asked(session, 'question_asked')
  assert.deepStrictEqual(asking.questions, [{ id: 'q0', header: '', question: 'Which color do you want?', options: ['red', 'green', 'blue'].map((label) => ({ label, description: '' })), allowOther: true, secret: false }])
  assert.deepStrictEqual(run.provider.pendingQuestions(session), [asking.questionId])
  assert.strictEqual(await run.provider.answerQuestion(session, asking.questionId, { q0: ['green'] }, false), true)
  await done(session)
  assert.deepStrictEqual(hookOut(run, 'PreToolUse'), [{ decision: 'deny', reason: 'The user answered your question.\n\nWhich color do you want?\ngreen' }])
  assert.strictEqual(find(session, 'question_answered').how, 'answered')
  assert.strictEqual(find(session, 'turn_completed').finalText, 'green')
})

test('a deferred question stops the turn, and the answer resumes the conversation', async (t) => {
  const q = { questions: [{ options: [], question: 'Which branch?' }] }
  const run = await fake(t, { turns: [{ steps: [{ tool: 'ask_question', args: q }, { block: true }] }], resumed: [{ steps: [{ text: 'On main.' }] }] })
  const session = await spawn(run)
  const asking = await asked(session, 'question_asked')
  await run.provider.answerQuestion(session, asking.questionId, null, true)
  await done(session)
  assert.deepStrictEqual([find(session, 'turn_completed').status, find(session, 'question_answered').how], ['interrupted', 'deferred'])
  await session.deliver(run.provider, 'Use main.')
  await done(session, 2)
  assert.strictEqual(all(session, 'turn_completed')[1].finalText, 'On main.')
  assert.deepStrictEqual(spawned(run)[1].args.slice(-2), ['--conversation', 'conv-1'])
})

test('a message sent during a turn is injected before the next model request', async (t) => {
  const run = await fake(t, { turns: [{ steps: [{ tool: 'run_command', args: { CommandLine: 'make' } }, { text: 'DONE1 PINEAPPLE' }] }] })
  const session = await spawn(run)
  const a = await asked(session, 'approval_requested')
  const receipt = await session.deliver(run.provider, 'Also end your reply with the word PINEAPPLE.')
  assert.strictEqual(receipt.delivery, 'steered')
  run.provider.resolveApproval(session, a.approvalId, 'allow')
  await done(session)
  assert.deepStrictEqual(run.log().filter((e) => e.injected).map((e) => e.injected), ['Also end your reply with the word PINEAPPLE.'])
  assert.deepStrictEqual(run.log().filter((e) => e.input !== undefined).length, 1)
  assert.strictEqual(all(session, 'turn_completed').length, 1)
  const steered = session.events.find((e) => e.type === 'user_input' && e.delivery === 'steered') as any
  assert.ok(session.events.some((e) => e.type === 'input_consumed' && e.inputId === steered.inputId))
})

test('a message that arrives after the last model request runs next, in the same turn', async (t) => {
  const run = await fake(t, { turns: [{ steps: [{ text: 'ONE' }, { wait: 300 }] }, { steps: [{ text: 'TWO' }] }] })
  const session = await spawn(run)
  await until('the first reply', () => all(session, 'text').length === 1)
  assert.strictEqual((await session.deliver(run.provider, 'Now say TWO.')).delivery, 'steered')
  await done(session)
  await sleep(100)
  assert.strictEqual(all(session, 'turn_completed').length, 1)
  assert.strictEqual(find(session, 'turn_completed').finalText, 'TWO')
  assert.deepStrictEqual(run.log().filter((e) => e.input !== undefined).map((e) => e.input), ['Do the task.', 'Now say TWO.'])
  assert.strictEqual(run.log().filter((e) => e.injected).length, 0)
})

test('an interrupt ends the turn and the next message resumes the conversation in a new process', async (t) => {
  const run = await fake(t, { turns: [{ steps: [{ tool: 'run_command', args: { CommandLine: 'sleep 30' }, block: true }] }], resumed: [{ steps: [{ text: 'sleep 30' }] }] })
  const session = await spawn(run)
  const a = await asked(session, 'approval_requested')
  run.provider.resolveApproval(session, a.approvalId, 'allow')
  await until('the command to run', () => run.log().some((e) => e.hook === 'PreToolUse'))
  assert.strictEqual(await session.stop(run.provider, 'host'), 'graceful')
  const end = find(session, 'turn_completed')
  assert.deepStrictEqual([end.status, end.reason], ['interrupted', 'interrupted'])
  assert.ok(run.log().some((e) => e.signal === 'SIGINT'))
  await session.deliver(run.provider, 'What did I ask?')
  await done(session, 2)
  assert.deepStrictEqual([all(session, 'turn_completed')[1].status, all(session, 'turn_completed')[1].finalText], ['completed', 'sleep 30'])
  const [first, second] = spawned(run)
  assert.ok(!first.args.includes('--conversation'))
  assert.deepStrictEqual(second.args.slice(-2), ['--conversation', 'conv-1'])
  assert.throws(() => process.kill(first.pid, 0))
})

test('an app that ignores the interrupt is killed', async (t) => {
  const run = await fake(t, { ignoreInt: true, turns: [{ steps: [{ block: true }] }] })
  const session = await spawn(run)
  // Wait for the prompt.
  await until('the prompt', () => run.log().some((e) => e.input !== undefined))
  assert.strictEqual(await session.stop(run.provider, 'host', { graceMs: 200 }), 'forced')
  assert.strictEqual(find(session, 'turn_completed').reason, 'interrupted')
})

test('a different model than the one asked for stops the turn', async (t) => {
  const run = await fake(t, { ranModel: 'gemini-3.8-flash-high', turns: [{ steps: [{ tool: 'run_command', args: { CommandLine: 'touch x' }, block: true }] }] })
  const session = await spawn(run)
  await done(session)
  const end = find(session, 'turn_completed')
  assert.deepStrictEqual([end.status, end.reason], ['failed', 'wrong_model'])
  assert.strictEqual(end.error, 'Antigravity started gemini-3.8-flash-high instead of gemini-3.8-flash-low; stopped it')
  assert.strictEqual(all(session, 'approval_requested').length, 0)
})

test('a hook naming a different model is refused and stops the turn', async (t) => {
  const run = await fake(t, { hookModel: 'claude-opus-4-6-thinking', turns: [{ steps: [{ tool: 'run_command', args: { CommandLine: 'touch x' } }, { block: true }] }] })
  const session = await spawn(run)
  await done(session)
  assert.strictEqual(find(session, 'turn_completed').reason, 'wrong_model')
  assert.ok(hookOut(run, 'PreToolUse').every((r) => r?.decision === 'deny'))
  assert.strictEqual(all(session, 'approval_requested').length, 0)
})

test('attach restores Review model mode with the saved conversation after a helper restart', async (t) => {
  const run = await fake(t, { toolPermission: 'always-proceed', resumed: [{ steps: [outsideCommand, { text: 'Still here.' }] }] })
  const session = new Session({ id: 'agy_saved', harness: 'agy', agent: 'test', model: MODEL, effort: 'low', cwd: run.cwd, state: 'detached' })
  session.nativeRef = { conversationId: 'conv-saved', model: 'gemini-3.8-flash-low', canAsk: true, autoReview: true }
  await session.attach(run.provider)
  await session.deliver(run.provider, 'Are you there?')
  await done(session)
  assert.strictEqual(find(session, 'turn_completed').finalText, 'Still here.')
  const args = spawned(run)[0].args
  assert.ok(!args.includes('--dangerously-skip-permissions') && !args.includes('--mode'))
  assert.deepEqual(hookOut(run, 'PreToolUse'), [null])
  assert.equal(all(session, 'approval_requested').length, 0)
  assert.deepStrictEqual([args[args.indexOf('--model') + 1], ...args.slice(-2)], ['gemini-3.8-flash-low', '--conversation', 'conv-saved'])
  await assert.rejects(run.provider.attach!(new Session({ id: 'x', harness: 'agy', agent: 't', model: MODEL, cwd: run.cwd, state: 'detached' }), {}), /no conversation id/)
})

test('the process group is saved with the session, swept by its mark, and forgotten once it is gone', async (t) => {
  const { killOwnedGroup } = await import('../process.ts')
  const run = await fake(t, { turns: [{ steps: [{ text: 'Done.' }] }] })
  const session = await spawn(run)
  await done(session)
  const started = spawned(run)[0]
  const identity = session.nativeRef.process
  assert.deepStrictEqual([identity.pgid, identity.marker, identity.token], [started.pid, 'BITFROST_AGY_PROC', started.env.mark])
  // An unknown mark or token never matches.
  assert.equal(killOwnedGroup({ ...identity, marker: 'PATH' }), false)
  assert.equal(killOwnedGroup({ ...identity, token: 'another process' }), false)
  assert.equal(killOwnedGroup(identity), true)
  await until('the saved group is forgotten', () => !session.nativeRef.process)
})

test('a crash fails the turn with the reason Antigravity gave, and the next turn starts a new process', async (t) => {
  const run = await fake(t, { turns: [{ steps: [{ text: 'Working' }, { exit: 3, stderr: 'AGY_ERROR: {"short_error":"Your AI credits balance is too low to continue","retryable":false}' }] }], resumed: [{ steps: [{ text: 'Back.' }] }] })
  const session = await spawn(run)
  await done(session)
  const end = find(session, 'turn_completed')
  assert.deepStrictEqual([end.status, end.reason, end.finalText], ['failed', 'quota_exhausted', 'Working'])
  assert.match(end.error, /AI credits balance is too low/)
  await session.deliver(run.provider, 'Again.')
  await done(session, 2)
  assert.strictEqual(all(session, 'turn_completed')[1].finalText, 'Back.')
})

test('an error result fails the turn but keeps the process for the next one', async (t) => {
  const run = await fake(t, { turns: [{ steps: [{ error: 'RESOURCE_EXHAUSTED: 429 Too Many Requests' }] }, { steps: [{ text: 'Fine now.' }] }] })
  const session = await spawn(run)
  await done(session)
  assert.deepStrictEqual([find(session, 'turn_completed').status, find(session, 'turn_completed').reason], ['failed', 'rate_limited'])
  await session.deliver(run.provider, 'Retry.')
  await done(session, 2)
  assert.strictEqual(all(session, 'turn_completed')[1].finalText, 'Fine now.')
  assert.strictEqual(spawned(run).length, 1)
})

test('failures are sorted into end reasons', () => {
  assert.strictEqual(agyEndReason('Your AI credits balance is too low to continue'), 'quota_exhausted')
  assert.strictEqual(agyEndReason('RESOURCE_EXHAUSTED: 429'), 'rate_limited')
  assert.strictEqual(agyEndReason('Please sign in to continue'), 'auth')
  assert.strictEqual(agyEndReason('No valid authentication found (expired). Starting login...'), 'auth')
  assert.strictEqual(agyEndReason('the prompt exceeds the context window'), 'max_tokens')
  assert.strictEqual(agyEndReason('something odd'), 'error')
})

test('without the bridge plugin Antigravity keeps its permission prompts and says why it refused', async (t) => {
  const run = await fake(t, { turns: [{ steps: [{ tool: 'run_command', args: { CommandLine: 'touch x' } }, { text: 'Could not.' }] }] }, { bridge: false })
  const session = await spawn(run)
  await done(session)
  assert.ok(!spawned(run)[0].args.includes('--dangerously-skip-permissions'))
  const end = find(session, 'turn_completed')
  assert.deepStrictEqual([end.status, end.reason], ['failed', 'permission_denied'])
  assert.match(end.error, /bitfrostd setup agy/)
  assert.ok(run.logs.some((m) => /bridge plugin is not loaded/.test(m)))
})

test('review mode without the bridge reports a configuration error', async (t) => {
  const run = await fake(t, {}, { bridge: false })
  const session = await spawn(run, { autoReview: true })
  await done(session)
  const end = find(session, 'turn_completed')
  assert.deepEqual([end.status, end.reason], ['failed', 'error'])
  assert.match(end.error, /needs the BitFrost bridge plugin/)
  assert.equal(spawned(run).length, 0)
})

test('review mode kills a process whose bridge never verifies', async (t) => {
  const run = await fake(t, { turns: [{ steps: [{ text: 'Thinking.' }, { block: true }] }] }, { bridge: false, loaded: true })
  const session = await spawn(run, { autoReview: true })
  await done(session)
  const end = find(session, 'turn_completed')
  assert.deepEqual([end.status, end.reason], ['failed', 'error'])
  assert.match(end.error, /did not load the BitFrost bridge plugin/)
  assert.throws(() => process.kill(spawned(run)[0].pid, 0))
})

test('a run whose hooks never call BitFrost is stopped before it can act', async (t) => {
  const run = await fake(t, { turns: [{ steps: [{ text: 'Thinking.' }, { wait: 500 }, { tool: 'run_command', args: { CommandLine: 'touch x' }, write: ['x', ''] }, { text: 'Done.' }] }] }, { bridge: false, loaded: true })
  const session = await spawn(run)
  await done(session)
  assert.ok(spawned(run)[0].args.includes('--dangerously-skip-permissions'))
  const end = find(session, 'turn_completed')
  assert.deepStrictEqual([end.status, end.reason], ['failed', 'error'])
  assert.match(end.error, /did not load the BitFrost bridge plugin/)
  assert.ok(!fs.existsSync(path.join(run.cwd, 'x')))
  // Later runs keep the permission prompts on.
  await session.deliver(run.provider, 'Again.')
  await done(session, 2)
  assert.ok(!spawned(run)[1].args.includes('--dangerously-skip-permissions'))
})

test('the hook has no opinion outside BitFrost runs and blocks tool calls BitFrost cannot answer', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bfagy-hook-'))
  try {
    const plugin = bridgeDir(dir)
    installBridge(plugin)
    const hook = (event: string, env: Record<string, string>) => spawnSync('sh', ['-c', `'${plugin}/hook' ${event}`], { cwd: plugin, input: '{"toolCall":{"name":"run_command","args":{}}}', encoding: 'utf8', env: { PATH: process.env.PATH ?? '', ...env } })
    for (const event of ['PreToolUse', 'PreInvocation']) {
      const r = hook(event, {})
      assert.deepStrictEqual([r.status, r.stdout, r.stderr], [0, '', ''])
    }
    const away = { BITFROST_AGY_TOKEN: 't', BITFROST_NODE: process.execPath, BITFROST_SOCKET: path.join(dir, 'missing.sock') }
    const blocked = hook('PreToolUse', away)
    assert.deepStrictEqual([blocked.status, blocked.stdout, blocked.stderr], [2, '', 'BitFrost is not reachable'])
    const quiet = hook('PreInvocation', away)
    assert.deepStrictEqual([quiet.status, quiet.stdout], [0, ''])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('the hook blocks a tool call that BitFrost answers without a decision', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bfagy-hook-'))
  const socket = path.join(dir, 'bridge.sock')
  let reply = ''
  const server = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => { res.writeHead(200); res.end(reply) })
  })
  await new Promise<void>((resolve) => server.listen(socket, resolve))
  try {
    const plugin = bridgeDir(dir)
    installBridge(plugin)
    const env = { PATH: process.env.PATH ?? '', BITFROST_AGY_TOKEN: 't', BITFROST_NODE: process.execPath, BITFROST_SOCKET: socket }
    const hook = (event: string) => new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const child = nodeSpawn('sh', ['-c', `'${plugin}/hook' ${event}`], { cwd: plugin, env })
      let out = ''
      let err = ''
      child.stdout.on('data', (d) => (out += d))
      child.stderr.on('data', (d) => (err += d))
      child.on('close', (code) => resolve({ code, out, err }))
      child.stdin.end('{"toolCall":{"name":"run_command","args":{}}}')
    })
    assert.deepStrictEqual(await hook('PreToolUse'), { code: 2, out: '', err: 'BitFrost did not answer the tool call' })
    assert.deepStrictEqual(await hook('PreInvocation'), { code: 0, out: '', err: '' })
    for (const invalid of ['{}', '{"decision":"unknown"}']) {
      reply = invalid
      assert.deepStrictEqual(await hook('PreToolUse'), { code: 2, out: '', err: 'BitFrost did not authorize the tool call' })
    }
    reply = '{"decision":"pass"}'
    assert.deepStrictEqual(await hook('PreToolUse'), { code: 0, out: '', err: '' })
  } finally {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('setup installs the bridge into the plugins folder, and uninstall removes it', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bfagy-home-'))
  const saved = process.env.HOME
  process.env.HOME = home
  try {
    const dir = bridgeDir(home)
    assert.strictEqual(bridgeDir(), dir)
    assert.deepStrictEqual(agyProvider.uninstall!(true), [])
    assert.strictEqual(bridgeCurrent(dir), false)
    const quiet = console.log
    console.log = () => {}
    try { agyProvider.setup!({} as any) } finally { console.log = quiet }
    assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['hook', 'hook.mjs', 'hooks.json', 'plugin.json'])
    assert.strictEqual(fs.statSync(path.join(dir, 'hook')).mode & 0o777, 0o755)
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8')).name, 'bitfrost-bridge')
    const hooks = JSON.parse(fs.readFileSync(path.join(dir, 'hooks.json'), 'utf8'))['bitfrost-bridge']
    assert.strictEqual(hooks.PreToolUse[0].matcher, '*')
    assert.strictEqual(hooks.PreToolUse[0].hooks[0].command, `'${dir}/hook' PreToolUse`)
    assert.strictEqual(hooks.PreInvocation[0].command, `'${dir}/hook' PreInvocation`)
    assert.ok(hooks.PreToolUse[0].hooks[0].timeout >= 24 * 3600)
    assert.strictEqual(bridgeCurrent(dir), true)
    assert.ok(!fs.existsSync(path.join(home, '.gemini', 'config', '.bitfrost-bridge.new')))
    fs.appendFileSync(path.join(dir, 'hook.mjs'), '\n')
    assert.strictEqual(bridgeCurrent(dir), false)
    installBridge(dir)
    assert.strictEqual(bridgeCurrent(dir), true)

    // Antigravity's own plugin list must show it loaded with its hooks.
    const scenarioFile = path.join(home, 'scenario.json')
    process.env.BITFROST_AGY_SCENARIO = scenarioFile
    fs.writeFileSync(scenarioFile, JSON.stringify({ plugins: [{ name: 'bitfrost-bridge', enabled: true, path: dir, hooks: ['bitfrost-bridge'] }] }))
    assert.strictEqual(await bridgeLoaded(process.execPath, dir, undefined, [FAKE]), true)
    fs.writeFileSync(scenarioFile, JSON.stringify({ plugins: [{ name: 'bitfrost-bridge', enabled: false, path: dir, hooks: ['bitfrost-bridge'] }] }))
    assert.strictEqual(await bridgeLoaded(process.execPath, dir, undefined, [FAKE]), false)

    assert.deepStrictEqual(agyProvider.uninstall!(true), [{ label: 'BitFrost bridge plugin in Antigravity', path: dir }])
    assert.ok(fs.existsSync(dir))
    assert.deepStrictEqual(agyProvider.uninstall!(), [{ label: 'BitFrost bridge plugin in Antigravity', path: dir }])
    assert.ok(!fs.existsSync(dir))
    assert.deepStrictEqual(uninstallBridge(dir), [])
  } finally {
    process.env.HOME = saved
    delete process.env.BITFROST_AGY_SCENARIO
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('the app is found through the environment, the config, the PATH, then its install folder', () => {
  const env = (bin: string | null, config: any = {}) => ({ config, resolveBinary: () => bin }) as any
  const saved = process.env.BITFROST_AGY_BIN
  delete process.env.BITFROST_AGY_BIN
  try {
    assert.strictEqual(resolveAgy(env('/usr/bin/agy', { bin: '/opt/agy' })), '/opt/agy')
    assert.strictEqual(resolveAgy(env('/usr/bin/agy')), '/usr/bin/agy')
    assert.strictEqual(resolveAgy(env(null), process.execPath), process.execPath)
    assert.strictEqual(resolveAgy(env(null), '/nonexistent/agy'), null)
    process.env.BITFROST_AGY_BIN = '/env/agy'
    assert.strictEqual(resolveAgy(env('/usr/bin/agy')), '/env/agy')
  } finally {
    if (saved === undefined) delete process.env.BITFROST_AGY_BIN
    else process.env.BITFROST_AGY_BIN = saved
  }
})
