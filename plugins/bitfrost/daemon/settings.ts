// Copyright (C) 2026 Nick Germaine
// SPDX-License-Identifier: GPL-3.0-only
//
// BitFrost is free software: you can share and change it under the GNU General
// Public License, version 3 only. It comes with no warranty. See LICENSE.

// bitfrost setup for features: asks their questions and saves the answers in config.json.
import fs from 'node:fs'
import { parseArgs } from 'node:util'
import { CONFIG, validateConfig } from './config.ts'
import { EditError, readRaw, revision, save, writeRaw } from './configedit.ts'
import { VERSION } from './version.ts'
import { askFeature, optionsFor, pendingFeatures, type Answers, type Feature } from './features.ts'
import { asker, Cancelled, openTerminal, type Terminal } from './prompt.ts'
import { done, fail, note, step, warn } from './ui.ts'
import { configureSettings, settingsPlan } from './settings-plan.ts'

// Exit code when there are questions but no terminal to ask them on. The installer lists them as a next step.
export const NEED_TERMINAL = 3

export async function setupJson(mode: '--plan' | '--apply', args: string[], file = CONFIG): Promise<number> {
  try {
    const { values } = parseArgs({ args, options: { answers: { type: 'string' }, revision: { type: 'string' } } })
    if (mode === '--plan' && values.revision !== undefined) throw new Error('--revision requires --apply')
    if (mode === '--apply' && (values.revision === undefined || values.answers === undefined)) throw new Error('--apply needs --revision and --answers')
    const draft = values.answers === undefined ? {} : JSON.parse(values.answers === '-' ? fs.readFileSync(0, 'utf8') : values.answers)
    if (mode === '--apply') {
      const { saved, newSettings } = await configureSettings(file, values.revision!, draft)
      console.log(JSON.stringify({ ok: true, saved, newSettings }))
    } else {
      const rev = revision(file)
      const raw = readRaw(file)
      if (typeof raw === 'string') throw new EditError('config_invalid', `${file} is invalid: ${raw}`)
      const { errors } = validateConfig(raw)
      if (errors.length) throw new EditError('config_invalid', `${file} is invalid: ${errors.join('; ')}`)
      const { steps } = await settingsPlan(raw, draft, false, true)
      console.log(JSON.stringify({ revision: rev, steps }))
    }
    return 0
  } catch (e) {
    const code = e instanceof EditError ? e.code : 'bad_request'
    console.log(JSON.stringify({ error: (e as Error).message, code, ...(code === 'conflict' ? { conflict: true } : {}) }))
    return 1
  }
}

async function describe(f: Feature, answers: Answers, config: Record<string, any>): Promise<string> {
  const parts: string[] = []
  for (const q of f.questions) {
    if (!(q.key in answers)) continue
    if (q.type === 'confirm') parts.push(answers[q.key] ? 'on' : 'off')
    else parts.push((await optionsFor(q, { config, answers })).find((o) => o.value === answers[q.key])?.label ?? String(answers[q.key]))
  }
  return parts.join(', ')
}

// Asks about the given features, or the unanswered ones when none are given.
// newOnly is the installer's call: quiet when there's nothing to ask.
export async function setupFeatures(opts: { features?: Feature[]; newOnly?: boolean; file?: string; terminal?: () => Terminal | null; defer?: boolean; version?: string } = {}): Promise<number> {
  const file = opts.file ?? CONFIG
  const version = opts.version ?? VERSION
  const reconcile = () => {
    const current = readRaw(file)
    if (typeof current === 'string') return
    const upToDate = pendingFeatures(current, version).length === 0
    if (current.settingsUpToDate !== upToDate) writeRaw(file, { ...current, settingsUpToDate: upToDate })
  }
  const raw = readRaw(file)
  if (typeof raw === 'string') {
    fail('setup', `${file} is invalid (${raw}); fix it, then run bitfrost setup again`)
    return 1
  }
  const list = opts.features ?? pendingFeatures(raw, version)
  reconcile()
  if (!list.length) {
    if (!opts.newOnly) note('Every setting is chosen. To change one, run bitfrost setup <name>.')
    return 0
  }
  // TUI installs must not open /dev/tty while the screen owns raw input.
  if (opts.defer ?? (opts.newOnly && process.env.BITFROST_DEFER_SETTINGS === '1')) return NEED_TERMINAL
  const term = (opts.terminal ?? openTerminal)()
  if (!term) {
    if (!opts.newOnly) fail('setup', 'this needs a terminal to ask its questions on')
    return NEED_TERMINAL
  }
  if (opts.newOnly) step('New settings')
  let unanswered = false
  try {
    for (const f of list) {
      const answers = await askFeature(f, raw, asker(term))
      if (!answers) {
        unanswered = true
        warn(`${f.title} has nothing to choose from yet; run bitfrost setup ${f.id} later`)
        continue
      }
      const why = save(file, f.key, answers)
      if (why) {
        fail('setup', `could not save ${f.title} in ${file}: ${why}`)
        return 1
      }
      raw[f.key] = answers
      reconcile()
      console.log()
      done(f.title, await describe(f, answers, raw))
    }
  } catch (e) {
    if (e instanceof Cancelled) {
      console.log()
      warn('Stopped. Unanswered settings stay off; run bitfrost setup to choose them.')
      return 130
    }
    throw e
  } finally {
    term.close()
  }
  return unanswered ? NEED_TERMINAL : 0
}
