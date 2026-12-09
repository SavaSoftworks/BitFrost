// Copyright (C) 2026 Nick Germaine
// SPDX-License-Identifier: GPL-3.0-only
//
// BitFrost is free software: you can share and change it under the GNU General
// Public License, version 3 only. It comes with no warranty. See LICENSE.

// Tests for config.json checking, the helper's lock file, and the agent
// descriptions registry.ts writes.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { configKey, loadConfig, takeLock, validateConfig } from '../config.ts'
import { buildAgents, describe } from '../registry.ts'
import { pendingFeatures } from '../features.ts'
const otherSettings = pendingFeatures({ handback: {} }).map((f) => f.id)
const autoModeDefaults = { method: 'review', model: 'claude-sonnet-5-5', effort: 'low' } as const

const KNOWN = ['codex', 'zcode', 'opencode']

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bitfrost-config-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('a well-formed config has no errors or warnings', () => {
  const cfg = {
    allowedProfiles: ['~/.claude'],
    providers: { codex: { bin: '/usr/bin/codex', enabled: true }, zcode: { dir: '/opt/ZCode' }, opencode: { enabled: true, models: ['deepseek/*'] } },
  }
  assert.deepStrictEqual(validateConfig(cfg, KNOWN), { errors: [], warnings: [] })
  assert.deepStrictEqual(validateConfig({}, KNOWN), { errors: [], warnings: [] })
  assert.deepStrictEqual(validateConfig({ updateCheck: false }, KNOWN), { errors: [], warnings: [] })
})

test('each wrong shape is an error', () => {
  const cases: [unknown, RegExp][] = [
    [[], /JSON object/],
    [null, /JSON object/],
    [{ allowedProfiles: '~/.claude' }, /allowedProfiles must be a list of strings/],
    [{ allowedProfiles: [1] }, /allowedProfiles must be a list of strings/],
    [{ providers: [] }, /providers must be an object/],
    [{ providers: { codex: true } }, /providers\.codex must be an object/],
    [{ providers: { codex: { enabled: 'yes' } } }, /providers\.codex\.enabled must be true or false/],
    [{ providers: { opencode: { models: 'deepseek/*' } } }, /providers\.opencode\.models must be a list of strings/],
    [{ providers: { codex: { bin: 42 } } }, /providers\.codex\.bin must be a string/],
    [{ providers: { zcode: { dir: ['/opt'] } } }, /providers\.zcode\.dir must be a string/],
    [{ codexBin: false }, /codexBin must be a string/],
    [{ settingsUpToDate: 'yes' }, /settingsUpToDate must be a boolean/],
    [{ updateCheck: 'false' }, /updateCheck must be a boolean/],
    [{ updateCheck: null }, /updateCheck must be a boolean/],
  ]
  for (const [cfg, expected] of cases) {
    const { errors } = validateConfig(cfg, KNOWN)
    assert.strictEqual(errors.length, 1, JSON.stringify(cfg))
    assert.match(errors[0], expected)
  }
})

test('unknown provider ids and keys are warnings, not errors', () => {
  const r = validateConfig({ allowedProfile: [], providers: { opencod: { enabled: true } } }, KNOWN)
  assert.deepStrictEqual(r.errors, [])
  assert.strictEqual(r.warnings.length, 2)
  assert.match(r.warnings.join('\n'), /unknown key allowedProfile/)
  assert.match(r.warnings.join('\n'), /unknown provider opencod/)
})

test('loadConfig: a missing file is the defaults, a broken one an error naming the file', (t) => {
  const dir = tempDir(t)
  const file = path.join(dir, 'config.json')

  const missing = loadConfig(file)
  assert.strictEqual(missing.error, null)
  assert.strictEqual(missing.updateCheck, true)
  assert.deepStrictEqual(missing.providers, {})
  assert.strictEqual(missing.allowedProfiles.length, 1)

  fs.writeFileSync(file, '{"providers": ')
  const broken = loadConfig(file)
  assert.ok(broken.error?.startsWith(`${file} is invalid: `), broken.error ?? '')
  assert.deepStrictEqual(broken.providers, {})

  fs.writeFileSync(file, JSON.stringify({ providers: { codex: { enabled: 'no' } } }))
  assert.match(loadConfig(file).error ?? '', /providers\.codex\.enabled must be true or false/)

  fs.writeFileSync(file, JSON.stringify({ allowedProfiles: [dir], providers: { codex: { bin: '/x' } }, codexBin: '/old', updateCheck: false }))
  const good = loadConfig(file)
  assert.strictEqual(good.error, null)
  assert.strictEqual(good.updateCheck, false)
  assert.deepStrictEqual(good.allowedProfiles, [fs.realpathSync(dir)])
  assert.deepStrictEqual(good.providers.codex, { bin: '/x' }) // the newer key wins
})

test('configKey follows the providers part of the config only', () => {
  const base = { allowedProfiles: [], providers: { codex: { enabled: true } }, autoMode: autoModeDefaults, updateCheck: true, error: null, warnings: [] }
  assert.strictEqual(configKey(base), configKey({ ...base, allowedProfiles: ['/elsewhere'] }))
  assert.notStrictEqual(configKey(base), configKey({ ...base, providers: { codex: { enabled: true, models: ['gpt-*'] } } }))
})

test('takeLock: one holder at a time, and a lock left empty or by a dead helper is taken over', (t) => {
  const dir = tempDir(t)
  const lock = path.join(dir, 'bitfrostd.lock')

  assert.strictEqual(takeLock(lock), true)
  assert.strictEqual(fs.readFileSync(lock, 'utf8'), String(process.pid))
  assert.strictEqual(takeLock(lock), true) // already ours
  assert.deepStrictEqual(fs.readdirSync(dir), ['bitfrostd.lock']) // no temp file left behind

  fs.writeFileSync(lock, String(process.ppid))
  assert.strictEqual(takeLock(lock), false)
  assert.strictEqual(fs.readFileSync(lock, 'utf8'), String(process.ppid))

  // Empty, garbage, 0, -1 and a dead pid are all stale; kill(0, 0) would signal our own group.
  const dead = spawnSync(process.execPath, ['-e', '']).pid!
  for (const left of ['', 'garbage', '0', '-1', String(dead)]) {
    fs.writeFileSync(lock, left)
    assert.strictEqual(takeLock(lock), true, `lock holding ${JSON.stringify(left)}`)
    assert.strictEqual(fs.readFileSync(lock, 'utf8'), String(process.pid))
  }
})

test('describe leaves out the alias sentence when a model has no aliases', () => {
  const [agent] = buildAgents([
    { harness: 'codex', harnessName: 'Codex', provider: 'OpenAI', model: 'gpt-x', displayName: 'GPT-X', description: 'A model.', efforts: [], defaultEffort: null, isDefault: true },
  ])
  assert.ok(agent.aliases.length > 0)
  assert.match(describe(agent, [agent]), /Users may call it "/)

  const bare = { ...agent, aliases: [] }
  const text = describe(bare, [bare])
  assert.doesNotMatch(text, /Users may call it/)
  assert.doesNotMatch(text, /\s\./)
  assert.strictEqual(text, "GPT-X, OpenAI's model gpt-x, running in the real Codex app on this machine. A model. Works in the task's directory and can read, edit and run commands there.")
})


test('a model through another app is offered, but its own app keeps the name and aliases', () => {
  const m = (harness: string, provider: string, model: string, displayName: string) => ({ harness, harnessName: harness, provider, model, displayName, description: '', efforts: [], defaultEffort: null, isDefault: false })
  const own = new Map([['zcode', 'Z.ai'], ['gemini', 'Google']])
  // Listed first, as opencode and Oh My Pi come before Gemini CLI.
  const agents = buildAgents([
    m('opencode', 'Z.ai', 'opencode-go/glm-5.3', 'GLM-5.3'),
    m('omp', 'Google', 'gemini-3-pro', 'Gemini 3 Pro'),
    m('zcode', 'Z.ai', 'GLM-5.3', 'GLM-5.3'),
    m('gemini', 'Google', 'gemini-3-pro', 'Gemini 3 Pro'),
  ], own)
  const [viaOpencode, viaOmp, zcode, gemini] = agents
  assert.deepStrictEqual([viaOpencode.name, viaOmp.name, zcode.name, gemini.name], ['opencode-go-glm-5-3', 'gemini-3-pro-omp', 'glm-5-3', 'gemini-3-pro'])
  assert.ok(zcode.aliases.includes('glm') && zcode.aliases.includes('glm5.3'), zcode.aliases.join())
  assert.ok(gemini.aliases.includes('gemini pro') && gemini.aliases.includes('gemini3 pro'), gemini.aliases.join())
  assert.deepStrictEqual([viaOpencode.aliases, viaOmp.aliases], [[], []])
  const all = agents.flatMap((a) => a.aliases)
  assert.strictEqual(new Set(all).size, all.length, 'no alias names two models')
})

test('Claude models through other apps get no short names, so sonnet and opus keep meaning Claude Code models', () => {
  const m = (harness: string, provider: string, model: string, displayName: string) => ({ harness, harnessName: harness, provider, model, displayName, description: '', efforts: [], defaultEffort: null, isDefault: false })
  const agents = buildAgents([m('agy', 'Anthropic', 'claude-sonnet-4-6', 'Claude Sonnet 4.6 (Thinking)'), m('agy', 'Google', 'gemini-3.8-flash', 'Gemini 3.8 Flash')], new Map([['agy', 'Google']]))
  assert.deepStrictEqual([agents[0].name, agents[0].aliases], ['claude-sonnet-4-6', []])
  assert.ok(agents[1].aliases.length > 0)
  assert.match(describe(agents[0], agents), /^Claude Sonnet 4\.6 \(Thinking\), Anthropic's model claude-sonnet-4-6, running in the real agy app/)
})

test('retention defaults, overrides and invalid shapes are checked', (t) => {
  const file = path.join(tempDir(t),'config.json')
  assert.deepEqual(loadConfig(file).retention,{ eventsDays:30,messagesDays:180 })
  fs.writeFileSync(file,JSON.stringify({ retention:{ eventsDays:2,messagesDays:10 } }))
  assert.deepEqual(loadConfig(file).retention,{ eventsDays:2,messagesDays:10 })
  for (const value of [[],{ eventsDays:-1 },{ messagesDays:'forever' }]) assert.ok(validateConfig({ retention:value }).errors.length)
  assert.deepEqual(validateConfig({ retention:{ eventsDays:0,messagesDays:180 } }).warnings,[])
})

test('handback accepts off/on settings, custom models, every effort and null without warnings', () => {
  const settings: Record<string, unknown>[] = [{}, { enabled: false }, { enabled: true, model: 'sonnet' }, { enabled: true, model: 'custom-model-id' }]
  for (const effort of ['low', 'medium', 'high', 'xhigh', 'max', null]) settings.push({ enabled: true, model: 'opus', effort })
  for (const handback of settings) {
    assert.deepEqual(validateConfig({ handback }, KNOWN), { errors: [], warnings: [] }, JSON.stringify(handback))
  }
  assert.deepEqual(validateConfig({ handback: { enabled: false }, typo: true }, KNOWN), { errors: [], warnings: ['unknown key typo'] })
})

test('handback rejects invalid objects, enabled/model types, missing enabled models and efforts', () => {
  const cases: [unknown, RegExp][] = [
    [null, /handback must be an object/], [[], /handback must be an object/], [true, /handback must be an object/],
    [{ enabled: 'yes' }, /handback\.enabled must be true or false/], [{ enabled: null }, /handback\.enabled must be true or false/],
    [{ model: '' }, /handback\.model must be a model name/], [{ model: 42 }, /handback\.model must be a model name/],
    [{ model: null }, /handback\.model must be a model name/], [{ enabled: true }, /handback\.model is needed/],
    [{ enabled: true, model: '' }, /handback\.model is needed/],
    [{ effort: 'auto' }, /handback\.effort must be one of low, medium, high, xhigh, max/],
    [{ effort: 1 }, /handback\.effort must be one of/], [{ effort: false }, /handback\.effort must be one of/],
  ]
  for (const [handback, expected] of cases) {
    const checked = validateConfig({ handback }, KNOWN)
    assert.match(checked.errors.join('; '), expected, JSON.stringify(handback))
    assert.deepEqual(checked.warnings, [])
  }
})

test('loadConfig resolves each handback family, passes custom ids through, and normalizes effort', (t) => {
  const file = path.join(tempDir(t), 'config.json')
  const models = [
    ['haiku', 'claude-haiku-5-5'], ['sonnet', 'claude-sonnet-5-5'],
    ['opus', 'claude-opus-5-5'], ['fable', 'claude-fable-5-2'],
    ['custom-model-id', 'custom-model-id'], ['claude-sonnet-5-5', 'claude-sonnet-5-5'],
  ]
  for (const [model, resolved] of models) {
    fs.writeFileSync(file, JSON.stringify({ handback: { enabled: true, model, effort: 'low' } }))
    const cfg = loadConfig(file)
    assert.equal(cfg.error, null)
    assert.deepEqual(cfg.warnings, [])
    assert.deepEqual(cfg.handback, { model: resolved, effort: 'low' })
    assert.deepEqual(cfg.newSettings, otherSettings)
  }
  for (const effort of [undefined, null, 'medium', 'high', 'xhigh', 'max']) {
    fs.writeFileSync(file, JSON.stringify({ handback: { enabled: true, model: 'sonnet', effort } }))
    assert.deepEqual(loadConfig(file).handback, { model: 'claude-sonnet-5-5', effort: effort ?? null })
  }
})

test('loadConfig reports pending handback only when its key is missing and config is valid', (t) => {
  const file = path.join(tempDir(t), 'config.json')
  assert.deepEqual(loadConfig(file).newSettings, ['handback', ...otherSettings])
  assert.equal(loadConfig(file).handback, null)
  for (const handback of [undefined, {}, { enabled: false }, { enabled: false, model: 'opus', effort: 'max' }]) {
    fs.writeFileSync(file, JSON.stringify({ handback }))
    const cfg = loadConfig(file)
    assert.equal(cfg.error, null)
    assert.equal(cfg.handback, null)
    assert.deepEqual(cfg.newSettings, handback === undefined ? ['handback', ...otherSettings] : otherSettings)
  }
  for (const invalid of ['{"handback":', '{"handback":{"enabled":true}}', '{"providers":{"codex":{"enabled":"no"}}}']) {
    fs.writeFileSync(file, invalid)
    const cfg = loadConfig(file)
    assert.ok(cfg.error?.startsWith(`${file} is invalid:`))
    assert.equal(cfg.handback, null)
    assert.deepEqual(cfg.newSettings, [])
  }
  fs.writeFileSync(file, '{"typo":true}')
  const warned = loadConfig(file)
  assert.equal(warned.error, null)
  assert.deepEqual(warned.warnings, [`${file}: unknown key typo`])
  assert.deepEqual(warned.newSettings, ['handback', ...otherSettings])
})

test('Auto mode accepts partial settings, every method and every effort', () => {
  for (const method of ['review', 'yolo', 'orchestrator']) {
    assert.deepEqual(validateConfig({ autoMode: { method } }, KNOWN), { errors: [], warnings: [] })
  }
  for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) {
    assert.deepEqual(validateConfig({ autoMode: { effort } }, KNOWN), { errors: [], warnings: [] })
  }
  for (const autoMode of [{}, { model: 'sonnet' }, { model: 'custom-model-id' }]) {
    assert.deepEqual(validateConfig({ autoMode }, KNOWN), { errors: [], warnings: [] })
  }
})

test('Auto mode rejects invalid settings', () => {
  for (const autoMode of [null, [], true, 'review']) {
    assert.deepEqual(validateConfig({ autoMode }, KNOWN), { errors: ['autoMode must be an object'], warnings: [] })
  }
  for (const method of ['auto', '', null, true]) {
    assert.deepEqual(validateConfig({ autoMode: { method } }, KNOWN).errors, ['autoMode.method must be one of review, yolo, orchestrator'])
  }
  for (const model of [null, '', '  ', 42]) {
    assert.deepEqual(validateConfig({ autoMode: { model } }, KNOWN).errors, ['autoMode.model must be a model name'])
  }
  for (const effort of ['auto', 1, false]) {
    assert.deepEqual(validateConfig({ autoMode: { effort } }, KNOWN).errors, ['autoMode.effort must be one of low, medium, high, xhigh, max'])
  }
})

test('Auto mode preserves null review effort and defaults absent effort to low', (t) => {
  const file = path.join(tempDir(t), 'config.json')
  const config = { autoMode: { effort: null } }
  assert.deepEqual(validateConfig(config, KNOWN), { errors: [], warnings: [] })
  fs.writeFileSync(file, JSON.stringify(config))
  const loaded = loadConfig(file)
  assert.equal(loaded.error, null)
  assert.equal(loaded.autoMode.effort, null)
  fs.writeFileSync(file, JSON.stringify({ autoMode: {} }))
  assert.equal(loadConfig(file).autoMode.effort, 'low')
})

test('loadConfig resolves Auto mode defaults and custom settings', (t) => {
  const file = path.join(tempDir(t), 'config.json')
  assert.deepEqual(loadConfig(file).autoMode, autoModeDefaults)
  const cases = [
    [undefined, autoModeDefaults],
    [{}, autoModeDefaults],
    [{ method: 'orchestrator' }, { ...autoModeDefaults, method: 'orchestrator' }],
    [{ model: 'haiku' }, { ...autoModeDefaults, model: 'claude-haiku-5-5' }],
    [{ model: ' haiku ' }, { ...autoModeDefaults, model: 'claude-haiku-5-5' }],
    [{ effort: 'high' }, { ...autoModeDefaults, effort: 'high' }],
    [{ method: 'yolo', model: 'custom-model-id', effort: 'max' }, { method: 'yolo', model: 'custom-model-id', effort: 'max' }],
  ]
  for (const [autoMode, expected] of cases) {
    fs.writeFileSync(file, JSON.stringify({ autoMode }))
    const cfg = loadConfig(file)
    assert.equal(cfg.error, null)
    assert.deepEqual(cfg.autoMode, expected)
    assert.equal(cfg.newSettings?.includes('auto-mode'), autoMode === undefined)
  }
  for (const invalid of ['{"autoMode":', '{"autoMode":{"method":"other"}}', '{"autoMode":{"method":"yolo"},"providers":[]}']) {
    fs.writeFileSync(file, invalid)
    const cfg = loadConfig(file)
    assert.ok(cfg.error?.startsWith(`${file} is invalid`))
    assert.deepEqual(cfg.autoMode, autoModeDefaults)
  }
})
