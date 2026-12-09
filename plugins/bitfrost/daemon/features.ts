// Copyright (C) 2026 Nick Germaine
// SPDX-License-Identifier: GPL-3.0-only
//
// BitFrost is free software: you can share and change it under the GNU General
// Public License, version 3 only. It comes with no warranty. See LICENSE.

// Settings that ask before they turn on. Each feature owns one top-level config
// key, and is asked about while that key is missing, so installs, updates,
// --from and --force all ask exactly what a user hasn't answered yet.
import { VERSION, newer } from './version.ts'

export type Option = { value: string; label: string; hint?: string }
export type Answers = Record<string, unknown>
// What a question's option list or condition gets to look at.
export type AskContext = { config: Record<string, any>; answers: Answers }

// Plain conditions also control visibility in the config screen.
export type When = ((answers: Answers) => boolean) | { key: string; equals: unknown } | { key: string; in: unknown[] }
// label is the short name the config screen shows; states names a confirm's off and on.
type Base = { key: string; prompt: string; label?: string; states?: [string, string]; help?: string; when?: When }
export type Question =
  | (Base & { type: 'confirm'; default: boolean })
  | (Base & { type: 'choice'; default?: string; slider?: boolean; options: Option[] | ((ctx: AskContext) => Option[] | Promise<Option[]>) })

export type Feature = {
  id: string // also the name for bitfrost setup <id>
  key: string // its top-level key in config.json
  since: string
  title: string
  questions: Question[]
  // Shown in the config screen but not asked by setup.
  more?: Question[]
  // Written with the answers, for settings that aren't asked.
  defaults?: Answers
}

// The newest Claude model of each family. Config keeps the family name, so a
// release with a newer model moves everyone on that family to it.
export const CLAUDE_MODELS = [
  { family: 'haiku', label: 'Haiku 5.5', id: 'claude-haiku-5-5' },
  { family: 'sonnet', label: 'Sonnet 5.5', id: 'claude-sonnet-5-5' },
  { family: 'opus', label: 'Opus 5.5', id: 'claude-opus-5-5' },
  { family: 'fable', label: 'Fable 5.2', id: 'claude-fable-5-2' },
]
// A family name to its model id. Anything else is taken as an id already.
export const claudeModelId = (model: string) => CLAUDE_MODELS.find((m) => m.family === model)?.id ?? model

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
const effortOptions = EFFORTS.map((value) => ({ value, label: value }))

export const claudeModels = (): Option[] => CLAUDE_MODELS.map((m) => ({ value: m.family, label: m.label }))

const autoModeOptions = [
  { value: 'review', label: 'Review model', hint: 'Claude reviews permission requests. Codex and Antigravity use their own permission settings.' },
  { value: 'yolo', label: 'YOLO mode', hint: 'Harnesses that support it run without asking. The rest use the review model.' },
  { value: 'orchestrator', label: 'Ask the orchestrator', hint: 'The subagent pauses and the Claude session that started it decides. Claude Code\'s auto mode checks that decision.' },
] as const
export const AUTO_MODE_METHODS = autoModeOptions.map((o) => o.value)
export const AUTO_MODE_DEFAULTS = { method: 'review', model: 'sonnet', effort: 'low' } as const
const usesReviewModel = { key: 'method', in: ['review', 'yolo'] }

export const FEATURES: Feature[] = [
  {
    id: 'handback',
    key: 'handback',
    since: '0.9.1',
    title: 'Official handback',
    questions: [
      {
        key: 'enabled',
        type: 'confirm',
        prompt: 'Enable official subagent handback?',
        label: 'Status',
        states: ['Disabled', 'Enabled'],
        help: 'This uses an Anthropic model to process the handback, so its safety classifiers run on it.',
        default: false,
      },
      {
        key: 'model',
        type: 'choice',
        prompt: 'Which model should handle subagent handback calls?',
        label: 'Model',
        when: { key: 'enabled', equals: true },
        options: claudeModels,
        default: 'sonnet',
      },
    ],
    more: [
      {
        key: 'effort',
        type: 'choice',
        slider: true,
        prompt: 'Handback reasoning effort',
        label: 'Effort',
        help: 'How hard the handback model thinks. Low is enough for passing a report back.',
        when: { key: 'enabled', equals: true },
        options: effortOptions,
        default: 'low',
      },
    ],
    defaults: { effort: 'low' },
  },
  {
    id: 'auto-mode',
    key: 'autoMode',
    since: '0.9.3',
    title: 'Auto mode',
    questions: [
      {
        key: 'method',
        type: 'choice',
        prompt: 'How should subagents get permission in auto mode?',
        label: 'Method',
        options: [...autoModeOptions],
        default: AUTO_MODE_DEFAULTS.method,
      },
      {
        key: 'model',
        type: 'choice',
        prompt: 'Which model reviews subagent actions?',
        label: 'Review model',
        when: usesReviewModel,
        options: claudeModels,
        default: AUTO_MODE_DEFAULTS.model,
      },
    ],
    more: [
      {
        key: 'effort',
        type: 'choice',
        slider: true,
        prompt: 'Review reasoning effort',
        label: 'Review effort',
        help: 'How hard the review model thinks. Low is enough for most actions.',
        when: usesReviewModel,
        options: effortOptions,
        default: AUTO_MODE_DEFAULTS.effort,
      },
    ],
    defaults: { model: AUTO_MODE_DEFAULTS.model, effort: AUTO_MODE_DEFAULTS.effort },
  },
]

export const shows = (when: When | undefined, answers: Answers) => {
  if (!when) return true
  if (typeof when === 'function') return when(answers)
  const answer = answers[when.key]
  return 'in' in when ? when.in.includes(answer) : answer === when.equals
}

export const availableFeatures = (version = VERSION) => FEATURES.filter((f) => !newer(f.since, version))
export const findFeature = (id: string) => availableFeatures().find((f) => f.id === id)

// Features whose key the config doesn't have yet.
export const pendingFeatures = (config: unknown, version = VERSION): Feature[] => {
  const c = config && typeof config === 'object' && !Array.isArray(config) ? (config as Record<string, unknown>) : {}
  return availableFeatures(version).filter((f) => !(f.key in c))
}

export async function optionsFor(q: Question, ctx: AskContext): Promise<Option[]> {
  if (q.type !== 'choice') return []
  return typeof q.options === 'function' ? await q.options(ctx) : q.options
}

// Asks a feature's questions in order through ask, which returns null when it can't.
// Returns the value to store under the feature's key, or null when nothing was answered.
export async function askFeature(
  f: Feature,
  config: Record<string, any>,
  ask: (q: Question, options: Option[]) => Promise<unknown>,
): Promise<Answers | null> {
  const answers: Answers = {}
  for (const q of f.questions) {
    if (!shows(q.when, answers)) continue
    const options = await optionsFor(q, { config, answers })
    // A choice with nothing to pick leaves the feature for later.
    if (q.type === 'choice' && !options.length) return null
    const value = await ask(q, options)
    if (value === null || value === undefined) return null
    answers[q.key] = value
  }
  return { ...answers, ...Object.fromEntries(Object.entries(f.defaults ?? {}).filter(([k]) => !(k in answers))) }
}
