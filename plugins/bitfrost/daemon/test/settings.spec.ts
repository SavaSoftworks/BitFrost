// Copyright (C) 2026 Nick Germaine
// SPDX-License-Identifier: GPL-3.0-only

import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { FEATURES, findFeature, pendingFeatures, type Feature } from '../features.ts'
import { NEED_TERMINAL, setupFeatures as setupCurrentFeatures } from '../settings.ts'
import { settingsPlan } from '../settings-plan.ts'
import { fakeTerminal } from './fake-terminal.ts'
import { useTestSettings } from './fixtures/settings.ts'

// Existing CLI question tests exercise the original 0.9.1 questions.
const setupFeatures = (opts: Parameters<typeof setupCurrentFeatures>[0] = {}) => setupCurrentFeatures({ version: '0.9.1', ...opts })
const handback = findFeature('handback')!
const autoMode = findFeature('auto-mode')!
const DAEMON = fileURLToPath(new URL('../bitfrostd.ts', import.meta.url))
const answered = { handback: { enabled: false }, autoMode: {} }

test('TUI install defers new questions, persists the flag, and never opens a terminal', async (t) => {
  useTestSettings(t)
  const config = tempConfig(t, answered)
  const terminal = () => { assert.fail('a deferred install must not touch /dev/tty') }
  assert.equal(await setupCurrentFeatures({ file: config.file, version: '0.9.1', newOnly: true, defer: true, terminal }), 0)
  assert.equal(JSON.parse(fs.readFileSync(config.file, 'utf8')).settingsUpToDate, true)
  assert.equal(await setupCurrentFeatures({ file: config.file, version: '0.9.2', newOnly: true, defer: true, terminal }), 3)
  const pending = fs.readFileSync(config.file, 'utf8')
  assert.equal(JSON.parse(pending).settingsUpToDate, false)
  assert.equal(pendingFeatures(JSON.parse(pending)).length, 4)
  assert.equal(await setupCurrentFeatures({ file: config.file, newOnly: true, defer: true, terminal }), 3)
  assert.equal(fs.readFileSync(config.file, 'utf8'), pending)
})

test('CLI can complete deferred questions and marks settings up to date', { timeout: 2000 }, async (t) => {
  useTestSettings(t)
  const config = tempConfig(t, answered)
  const fake = fakeTerminal(t, ['\r', '\r', '\r', '\r'])
  assert.equal(await setupCurrentFeatures({ file: config.file, terminal: () => fake.terminal }), 0)
  const raw = JSON.parse(fs.readFileSync(config.file, 'utf8'))
  assert.equal(raw.settingsUpToDate, true)
  assert.deepEqual(pendingFeatures(raw), [])
  assert.equal(raw.previewAppearance.choice, 'Classic')
})

test('explicit setup succeeds for that feature while other new settings stay pending', { timeout: 2000 }, async (t) => {
  useTestSettings(t)
  const config = tempConfig(t, answered)
  const fake = fakeTerminal(t, ['n\r'])
  assert.equal(await setupCurrentFeatures({ features: [handback], file: config.file, terminal: () => fake.terminal }), 0)
  const raw = JSON.parse(fs.readFileSync(config.file, 'utf8'))
  assert.equal(raw.settingsUpToDate, false)
  assert.equal(pendingFeatures(raw).length, 4)
})

test('answered production settings clear a stale pending flag without asking any questions', async (t) => {
  const chosen = Object.fromEntries(FEATURES.map((f) => [f.key, f.defaults ?? {}]))
  const config = tempConfig(t, JSON.stringify({ ...chosen, settingsUpToDate: false }))
  assert.equal(await setupCurrentFeatures({ file: config.file, newOnly: true, defer: true, terminal: () => {
    assert.fail('no production settings are unanswered')
  } }), 0)
  assert.deepEqual(JSON.parse(fs.readFileSync(config.file, 'utf8')), { ...chosen, settingsUpToDate: true })
})

function tempConfig(t: TestContext, contents: string | Record<string, unknown> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bitfrost-settings-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  t.mock.method(console, 'log', () => {})
  t.mock.method(console, 'error', () => {})
  const file = path.join(dir, 'config.json')
  fs.writeFileSync(file, typeof contents === 'string' ? contents : JSON.stringify({ ...contents, settingsUpToDate: pendingFeatures(contents, '0.9.1').length === 0 }), { mode: 0o600 })
  return { dir, file, read: () => { const { settingsUpToDate, ...answers } = JSON.parse(fs.readFileSync(file, 'utf8')); return answers } }
}

test('setupFeatures declines once, skips the model, and --new is quiet thereafter', { timeout: 2000 }, async (t) => {
  const config = tempConfig(t, { providers: { codex: { enabled: true } } })
  const fake = fakeTerminal(t, ['n\r'])
  assert.equal(await setupFeatures({ file: config.file, terminal: () => fake.terminal }), 0)
  assert.deepEqual(config.read(), { providers: { codex: { enabled: true } }, handback: { enabled: false, effort: 'low' } })
  assert.doesNotMatch(fake.plainText(), /Which model/)
  assert.deepEqual(fake.rawModes, [true, false])
  assert.equal(fake.closed(), 1)
  const log = t.mock.method(console, 'log', () => {})
  const error = t.mock.method(console, 'error', () => {})
  assert.equal(await setupFeatures({ file: config.file, newOnly: true, terminal: () => {
    assert.fail('an answered setting must not open a terminal')
  } }), 0)
  assert.equal(log.mock.callCount(), 0)
  assert.equal(error.mock.callCount(), 0)
})

test('setupFeatures saves yes plus arrow-down as the chosen family, preserving keys and mode', { timeout: 2000 }, async (t) => {
  const other = { providers: { codex: { bin: '/custom/codex', models: ['gpt-*'] } }, allowedProfiles: ['/profile'], retention: { eventsDays: 8 }, custom: { keep: true } }
  const config = tempConfig(t, other)
  fs.chmodSync(config.file, 0o640)
  const fake = fakeTerminal(t, ['y\r', '\x1b[B\r'])
  assert.equal(await setupFeatures({ file: config.file, terminal: () => fake.terminal }), 0)
  assert.deepEqual(config.read(), { ...other, handback: { enabled: true, model: 'opus', effort: 'low' } })
  assert.equal(fs.statSync(config.file).mode & 0o777, 0o640)
  assert.deepEqual(fs.readdirSync(config.dir), ['config.json'])
  assert.deepEqual(fake.rawModes, [true, false, true, false])
  assert.equal(fake.closed(), 1)
})

test('setupFeatures re-reads before saving and keeps edits made while questions are open', { timeout: 2000 }, async (t) => {
  const config = tempConfig(t, { providers: { codex: { bin: '/old' } } })
  const edited = { providers: { codex: { bin: '/new' }, zcode: { enabled: false } }, retention: { messagesDays: 12 } }
  const fake = fakeTerminal(t, ['y\r', '\r'], (question) => {
    if (question === 1) fs.writeFileSync(config.file, JSON.stringify(edited))
  })
  assert.equal(await setupFeatures({ file: config.file, terminal: () => fake.terminal }), 0)
  assert.deepEqual(config.read(), { ...edited, handback: { enabled: true, model: 'sonnet', effort: 'low' } })
})

test('explicit features re-ask an already declined handback', { timeout: 2000 }, async (t) => {
  const config = tempConfig(t, { handback: { enabled: false }, providers: {} })
  const fake = fakeTerminal(t, ['y\r', '\r'])
  assert.equal(await setupFeatures({ features: [handback], file: config.file, terminal: () => fake.terminal }), 0)
  assert.deepEqual(config.read(), { handback: { enabled: true, model: 'sonnet', effort: 'low' }, providers: {} })
})

test('explicit Auto mode setup saves the chosen method and review defaults', { timeout: 2000 }, async (t) => {
  const config = tempConfig(t, { handback: { enabled: false } })
  const yolo = fakeTerminal(t, ['\x1b[B\r', '\x1b[B\r'])
  assert.equal(await setupCurrentFeatures({ features: [autoMode], file: config.file, terminal: () => yolo.terminal }), 0)
  assert.match(yolo.plainText(), /Which model reviews subagent actions\?/)
  assert.deepEqual(config.read().autoMode, { method: 'yolo', model: 'opus', effort: 'low' })
  const orchestrator = fakeTerminal(t, ['\x1b[A\r'])
  assert.equal(await setupCurrentFeatures({ features: [autoMode], file: config.file, terminal: () => orchestrator.terminal }), 0)
  assert.doesNotMatch(orchestrator.plainText(), /Which model reviews subagent actions\?/)
  assert.deepEqual(config.read().autoMode, { method: 'orchestrator', model: 'sonnet', effort: 'low' })
  assert.equal(JSON.parse(fs.readFileSync(config.file, 'utf8')).settingsUpToDate, true)
})

test('pending settings without a terminal return NEED_TERMINAL (3), quietly for --new', async (t) => {
  const config = tempConfig(t)
  const original = fs.readFileSync(config.file, 'utf8')
  const log = t.mock.method(console, 'log', () => {})
  const error = t.mock.method(console, 'error', () => {})
  assert.equal(NEED_TERMINAL, 3)
  assert.equal(await setupFeatures({ newOnly: true, file: config.file, terminal: () => null }), 3)
  assert.equal(log.mock.callCount(), 0)
  assert.equal(error.mock.callCount(), 0)
  assert.equal(await setupFeatures({ file: config.file, terminal: () => null }), 3)
  assert.equal(error.mock.callCount(), 1)
  assert.equal(fs.readFileSync(config.file, 'utf8'), original)
})

test('Ctrl+C or Ctrl+D at either question returns 130 and saves nothing for that feature', { timeout: 2000 }, async (t) => {
  const config = tempConfig(t, { providers: { codex: { enabled: true } }, handback: { enabled: false } })
  const original = fs.readFileSync(config.file, 'utf8')
  for (const key of ['\x03', '\x04']) {
    for (const replies of [[key], ['y\r', key]]) {
      const fake = fakeTerminal(t, replies)
      assert.equal(await setupFeatures({ features: [handback], file: config.file, terminal: () => fake.terminal }), 130)
      assert.equal(fs.readFileSync(config.file, 'utf8'), original)
      assert.equal(fake.closed(), 1)
      assert.equal(fake.rawModes.at(-1), false)
      assert.deepEqual(fs.readdirSync(config.dir), ['config.json'])
    }
  }
})

test('cancelling a later feature preserves earlier saved answers', { timeout: 2000 }, async (t) => {
  const config = tempConfig(t)
  const first: Feature = { ...handback, id: 'first', key: 'first', questions: [handback.questions[0]] }
  const fake = fakeTerminal(t, ['n\r', 'y\r', '\x03'])
  assert.equal(await setupFeatures({ features: [first, handback], file: config.file, terminal: () => fake.terminal }), 130)
  assert.deepEqual(config.read(), { first: { enabled: false, effort: 'low' } })
  assert.equal(fake.closed(), 1)
})

test('invalid JSON or a non-object returns 1 before opening a terminal and writes nothing', async (t) => {
  const config = tempConfig(t)
  for (const invalid of ['{"providers":', 'null', '[]', '"text"']) {
    fs.writeFileSync(config.file, invalid)
    assert.equal(await setupFeatures({ file: config.file, terminal: () => {
      assert.fail('invalid config must not open a terminal')
    } }), 1)
    assert.equal(fs.readFileSync(config.file, 'utf8'), invalid)
    assert.deepEqual(fs.readdirSync(config.dir), ['config.json'])
  }
})

test('a config made invalid while asking is not overwritten when saving', { timeout: 2000 }, async (t) => {
  const config = tempConfig(t)
  const invalid = '{"being-edited":'
  const fake = fakeTerminal(t, ['y\r', '\r'], (question) => {
    if (question === 1) fs.writeFileSync(config.file, invalid)
  })
  assert.equal(await setupFeatures({ file: config.file, terminal: () => fake.terminal }), 1)
  assert.equal(fs.readFileSync(config.file, 'utf8'), invalid)
  assert.equal(fake.closed(), 1)
  assert.deepEqual(fs.readdirSync(config.dir), ['config.json'])
})

test('a feature with no choice options remains pending and saves no partial answers', { timeout: 2000 }, async (t) => {
  const config = tempConfig(t)
  const feature: Feature = { ...handback, questions: handback.questions.map((q) => q.type === 'choice' ? { ...q, options: [] } : q) }
  const fake = fakeTerminal(t, ['y\r'])
  assert.equal(await setupFeatures({ features: [feature], file: config.file, terminal: () => fake.terminal }), 3)
  assert.deepEqual(config.read(), {})
  assert.equal(fake.closed(), 1)
})

test('setupFeatures creates a missing config and parent directories with private permissions', { timeout: 2000 }, async (t) => {
  const config = tempConfig(t)
  const file = path.join(config.dir, 'nested', 'bitfrost', 'config.json')
  const fake = fakeTerminal(t, ['\r'])
  assert.equal(await setupFeatures({ file, terminal: () => fake.terminal }), 0)
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { handback: { enabled: false, effort: 'low' }, settingsUpToDate: true })
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
})

function cli(dir: string, args: string[], input?: string) {
  return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', DAEMON, ...args], {
    detached: true, encoding: 'utf8', input, timeout: 10_000,
    env: {
      ...process.env, HOME: dir, NO_COLOR: '1',
      XDG_CONFIG_HOME: path.join(dir, 'config'), XDG_DATA_HOME: path.join(dir, 'data'), XDG_CACHE_HOME: path.join(dir, 'cache'),
      BITFROST_RUNTIME_DIR: path.join(dir, 'run'), BITFROST_DATA_DIR: path.join(dir, 'data', 'bitfrost'),
    },
  })
}

function jsonSetup(t: TestContext, raw: Record<string, unknown>) {
  const { dir } = tempConfig(t)
  const file = path.join(dir, 'config', 'bitfrost', 'config.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(raw))
  const run = (args: string[], input?: string) => {
    const result = cli(dir, ['setup', ...args], input)
    assert.ifError(result.error)
    assert.equal(result.signal, null)
    assert.equal(result.stderr, '')
    return { status: result.status, body: JSON.parse(result.stdout) }
  }
  return { file, run }
}

test('setup --plan reports no pending settings and does not save', (t) => {
  const { run, file } = jsonSetup(t, { ...answered, settingsUpToDate: false })
  const original = fs.readFileSync(file, 'utf8')
  const { status, body } = run(['--plan'])
  assert.equal(status, 0)
  assert.match(body.revision, /^[a-f0-9]{64}$/)
  assert.deepEqual(body, { revision: body.revision, steps: [] })
  assert.equal(fs.readFileSync(file, 'utf8'), original)
})

test('setup --plan distinguishes defaults, answers and conditional readiness', (t) => {
  const { run } = jsonSetup(t, { handback: { enabled: false } })
  const plan = (args: string[], input?: string) => {
    const { status, body } = run(['--plan', ...args], input)
    assert.equal(status, 0)
    return body.steps.map(({ key, value, answered, ready }: any) => [key, value, answered, ready])
  }
  assert.deepEqual(plan([]), [['method', 'review', false, true], ['model', 'sonnet', false, false]])
  assert.deepEqual(plan(['--answers', '{"autoMode":{"method":"yolo","model":"bad"}}']), [
    ['method', 'yolo', true, false], ['model', 'sonnet', false, true],
  ])
  assert.deepEqual(plan(['--answers', '-'], '{"autoMode":{"method":"orchestrator","model":"opus"}}'), [
    ['method', 'orchestrator', true, false],
  ])
})

test('a function condition waits for all earlier visible questions', async (t) => {
  const feature: Feature = {
    id: 'preview', key: 'preview', title: 'Preview', since: '0.1.0',
    questions: [
      { key: 'enabled', type: 'confirm', prompt: 'Enable preview?', default: true },
      { key: 'alerts', type: 'confirm', prompt: 'Show alerts?', default: false },
      { key: 'hidden', type: 'confirm', prompt: 'Turn off any alerts?', default: false, when: { key: 'enabled', equals: false } },
      { key: 'confirm', type: 'confirm', prompt: 'Confirm preview?', default: false,
        when: (answers) => Object.keys(answers).includes('enabled') && answers.enabled === true },
    ],
  }
  const original = [...FEATURES]
  FEATURES.push(feature)
  t.after(() => FEATURES.splice(0, FEATURES.length, ...original))

  const partial = await settingsPlan(answered, { preview: { enabled: true } }, false, true)
  assert.deepEqual(partial.steps.map((s) => [s.key, s.answered, s.ready]), [
    ['enabled', true, false], ['alerts', false, true], ['confirm', false, false],
  ])
  const ready = await settingsPlan(answered, { preview: { enabled: true, alerts: false } }, false, true)
  assert.deepEqual(ready.steps.map((s) => [s.key, s.answered, s.ready]), [
    ['enabled', true, false], ['alerts', true, false], ['confirm', false, true],
  ])
})

test('setup --plan prints JSON errors for malformed answers and invalid config', (t) => {
  const { run, file } = jsonSetup(t, answered)
  const malformed = run(['--plan', '--answers', '{'])
  assert.equal(malformed.status, 1)
  assert.deepEqual(Object.keys(malformed.body), ['error', 'code'])
  assert.equal(typeof malformed.body.error, 'string')
  assert.equal(malformed.body.code, 'bad_request')
  const missingArgument = run(['--plan', '--answers'])
  assert.equal(missingArgument.status, 1)
  assert.equal(missingArgument.body.code, 'bad_request')
  fs.writeFileSync(file, '{"updateCheck":"false"}')
  const invalid = run(['--plan'])
  assert.equal(invalid.status, 1)
  assert.equal(invalid.body.code, 'config_invalid')
  assert.match(invalid.body.error, /updateCheck must be a boolean/)
})

test('setup --apply saves strict answers from stdin and recomputes pending settings', (t) => {
  const settings = { autoMode: {}, retention: { eventsDays: 8 } }
  const { file, run } = jsonSetup(t, settings)
  const { body: { revision } } = run(['--plan'])
  assert.deepEqual(run(['--apply', '--revision', revision, '--answers', '-'], '{"handback":{"enabled":false,"model":"unused"}}'), {
    status: 0, body: { ok: true, saved: ['Official handback'], newSettings: [] },
  })
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
    ...settings, handback: { enabled: false, effort: 'low' }, settingsUpToDate: true,
  })
})

test('setup --apply rejects invalid answers and revision conflicts without writing', (t) => {
  const { file, run } = jsonSetup(t, { autoMode: {} })
  const { body: { revision } } = run(['--plan'])
  const original = fs.readFileSync(file, 'utf8')
  const invalid = run(['--apply', '--revision', revision, '--answers', '{"handback":{"enabled":true,"model":"bad"}}'])
  assert.deepEqual(invalid, { status: 1, body: { error: 'Official handback: choose a valid answer for Model', code: 'bad_request' } })
  assert.equal(fs.readFileSync(file, 'utf8'), original)
  fs.appendFileSync(file, '\n')
  const conflict = run(['--apply', '--revision', revision, '--answers', '{"handback":{"enabled":false}}'])
  assert.deepEqual(conflict, { status: 1, body: { error: 'Config changed; reopen Configure new settings', code: 'conflict', conflict: true } })
  assert.equal(fs.readFileSync(file, 'utf8'), original + '\n')
})

test('CLI setup --new exits 3 in a detached child with no terminal and a temporary XDG_CONFIG_HOME', (t) => {
  const config = tempConfig(t)
  const result = cli(config.dir, ['setup', '--new'])
  assert.ifError(result.error)
  assert.equal(result.signal, null)
  assert.equal(result.status, 3)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(config.dir, 'config', 'bitfrost', 'config.json'), 'utf8')), { settingsUpToDate: false })
})

test('CLI setup handles pending settings and re-asks answered features by name', (t) => {
  const config = tempConfig(t)
  const pending = cli(config.dir, ['setup'])
  assert.ifError(pending.error)
  assert.equal(pending.status, 3)
  const file = path.join(config.dir, 'config', 'bitfrost', 'config.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const original = JSON.stringify({ ...Object.fromEntries(FEATURES.map((f) => [f.key, {}])), handback: { enabled: false }, settingsUpToDate: true }) + '\n'
  fs.writeFileSync(file, original)
  for (const [args, expected] of [[['setup'], 0], [['setup', '--new'], 0], [['setup', 'handback'], 3], [['setup', 'auto-mode'], 3]] as const) {
    const result = cli(config.dir, [...args])
    assert.ifError(result.error)
    assert.equal(result.status, expected, args.join(' '))
    assert.equal(fs.readFileSync(file, 'utf8'), original)
  }
})

test('CLI setup zcode still runs provider setup in an isolated home', (t) => {
  const config = tempConfig(t)
  const result = cli(config.dir, ['setup', 'zcode'])
  assert.ifError(result.error)
  assert.equal(result.status, 0)
  const bridge = path.join(config.dir, 'data', 'bitfrost', 'zcode-plugin')
  const zcode = JSON.parse(fs.readFileSync(path.join(config.dir, '.zcode', 'cli', 'config.json'), 'utf8'))
  assert.deepEqual(zcode.plugins.dirs, [bridge])
  const sourceHook = fileURLToPath(new URL('../../zcode-plugin/hook.mjs', import.meta.url))
  assert.equal(fs.readFileSync(path.join(bridge, 'hook.mjs'), 'utf8'), fs.readFileSync(sourceHook, 'utf8'))
  assert.ok(!fs.existsSync(path.join(config.dir, 'config', 'bitfrost', 'config.json')))
})

test('saving keeps a group-writable mode the umask would narrow', { timeout: 2000 }, async (t) => {
  const config = tempConfig(t)
  fs.chmodSync(config.file, 0o660)
  const umask = process.umask(0o022)
  t.after(() => process.umask(umask))
  const fake = fakeTerminal(t, ['n\r'])
  assert.equal(await setupFeatures({ file: config.file, terminal: () => fake.terminal }), 0)
  assert.equal(fs.statSync(config.file).mode & 0o777, 0o660)
})

test('saving through a symlinked config writes the linked file and keeps the link', { timeout: 2000 }, async (t) => {
  const config = tempConfig(t, { allowedProfiles: ['/profile'] })
  const link = path.join(config.dir, 'linked.json')
  fs.symlinkSync(config.file, link)
  const fake = fakeTerminal(t, ['n\r'])
  assert.equal(await setupFeatures({ file: link, terminal: () => fake.terminal }), 0)
  assert.ok(fs.lstatSync(link).isSymbolicLink())
  assert.deepEqual(config.read(), { allowedProfiles: ['/profile'], handback: { enabled: false, effort: 'low' } })
})
