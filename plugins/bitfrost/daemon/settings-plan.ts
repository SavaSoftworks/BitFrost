// Copyright (C) 2026 Nick Germaine
// SPDX-License-Identifier: GPL-3.0-only

// A draft is resolved through the same registry as CLI setup. Nothing is written
// until the recap is confirmed; conditions and dynamic options are re-evaluated.
import { EditError, edit, readRaw, revision, type Raw } from './configedit.ts'
import { FEATURES, optionsFor, pendingFeatures, shows, type Answers } from './features.ts'

const object = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v)

type Step = {
  feature: string; key: string; title: string; label: string; prompt: string; help?: string
  options: { value: unknown; label: string; hint?: string }[]; value: unknown
  answered?: boolean; ready?: boolean
}

export async function settingsPlan(raw: Raw, draft: unknown = {}, strict = false, progress = false) {
  if (!object(draft)) throw new EditError('bad_request', 'settings answers must be an object')
  const features = pendingFeatures(raw)
  if (strict && Object.keys(draft).some((key) => !features.some((f) => f.key === key))) {
    throw new EditError('bad_request', 'settings changed; reopen Configure new settings')
  }
  const answers: Record<string, Answers> = {}
  const steps: Step[] = []
  const config = { ...raw }
  for (const f of features) {
    const supplied = draft[f.key] ?? {}
    if (!object(supplied)) throw new EditError('bad_request', `${f.title}: answers must be an object`)
    if (strict && Object.keys(supplied).some((key) => !f.questions.some((q) => q.key === key) && !(key in (f.defaults ?? {})))) {
      throw new EditError('bad_request', `${f.title}: unknown answer`)
    }
    const chosen: Answers = {}
    const answeredKeys = progress ? new Set<string>() : undefined
    let earlierAnswered = true
    for (const q of f.questions) {
      if (!shows(q.when, chosen)) continue
      const options = q.type === 'confirm'
        ? [{ value: false, label: q.states?.[0] ?? 'No' }, { value: true, label: q.states?.[1] ?? 'Yes' }]
        : await optionsFor(q, { config, answers: chosen })
      if (!options.length) throw new EditError('bad_request', `${f.title}: no options available yet`)
      let value = supplied[q.key]
      const answered = options.some((o) => o.value === value)
      if (!answered) {
        if (strict) throw new EditError('bad_request', `${f.title}: choose a valid answer for ${q.label ?? q.prompt}`)
        value = options.some((o) => o.value === q.default) ? q.default : options[0].value
      }
      const ready = !answered && (!q.when || (typeof q.when === 'function' ? earlierAnswered : answeredKeys?.has(q.when.key) === true))
      if (answered) answeredKeys?.add(q.key)
      else earlierAnswered = false
      chosen[q.key] = value
      steps.push({ feature: f.key, key: q.key, title: f.title,
        label: !q.label || q.label === f.title ? f.title : `${f.title}: ${q.label}`,
        prompt: q.prompt, help: q.help, options, value,
        ...(progress ? { answered, ready } : {}) })
    }
    answers[f.key] = { ...f.defaults, ...chosen }
    config[f.key] = answers[f.key]
  }
  return { answers, steps }
}

export async function configureSettings(file: string, expected: string, draft: unknown) {
  if (expected !== revision(file)) throw new EditError('conflict', 'Config changed; reopen Configure new settings')
  const raw = readRaw(file)
  if (typeof raw === 'string') throw new EditError('config_invalid', `${file} is invalid: ${raw}`)
  const { answers } = await settingsPlan(raw, draft, true)
  let newSettings: string[] = []
  const result = edit(file, expected, (current) => {
    Object.assign(current, answers)
    newSettings = pendingFeatures(current).map((f) => f.id)
    current.settingsUpToDate = newSettings.length === 0
  })
  const saved = FEATURES.filter((f) => Object.hasOwn(answers, f.key)).map((f) => f.title)
  return { ...result, saved, newSettings }
}
