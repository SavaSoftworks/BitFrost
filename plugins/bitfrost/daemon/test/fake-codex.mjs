#!/usr/bin/env node
// Copyright (C) 2026 Nick Germaine
// SPDX-License-Identifier: GPL-3.0-only
//
// BitFrost is free software: you can share and change it under the GNU General
// Public License, version 3 only. It comes with no warranty. See LICENSE.

// Stands in for the codex app-server in tests: answers the adapter's calls,
// logs to BITFROST_TEST_LOG, replays fixtures/codex/approval.jsonl per turn.
import { appendFileSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const logFile = process.env.BITFROST_TEST_LOG
if (!logFile) {
  console.error('fake-codex: BITFROST_TEST_LOG is not set')
  process.exit(2)
}

const script = readFileSync(process.env.BITFROST_FAKE_CODEX_SCRIPT ?? path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'codex', 'approval.jsonl'), 'utf8')
  .split('\n')
  .filter((line) => line.trim())

// model/list answers one fake model plus any in BITFROST_FAKE_EXTRA_MODELS.
const MODELS = [
  {
    id: 'gpt-test',
    displayName: 'GPT-Test',
    description: 'A fake model.',
    supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
    defaultReasoningEffort: 'low',
    isDefault: true,
  },
  ...(process.env.BITFROST_FAKE_EXTRA_MODELS ?? '')
    .split(',')
    .filter(Boolean)
    .map((id) => ({ id, displayName: id, description: 'Another fake model.', supportedReasoningEfforts: [], defaultReasoningEffort: null, isDefault: false })),
]

let awaiting = null // id of the server request the script is blocked on
let threadId = null
let turnId = null
let pos = 0
let turnScript = script
let turnNumber = 0
let settings
const archived = new Set()
const loaded = new Set()

const write = (msg) => process.stdout.write(JSON.stringify(msg) + '\n')
const log = (entry) => appendFileSync(logFile, JSON.stringify(entry) + '\n')

function play() {
  while (pos < turnScript.length && awaiting === null) {
    const msg = JSON.parse(turnScript[pos++].replaceAll('thr1', threadId).replaceAll('turn1', turnId))
    if (msg.method?.endsWith('/requestApproval') && settings?.approvalPolicy === 'never' && process.env.BITFROST_FAKE_CODEX_YOLO) continue
    if (msg.id !== undefined) awaiting = msg.id
    write(msg)
  }
}

function retryScript(kind) {
  const params = { threadId: 'thr1', turnId: 'turn1' }
  const messages = [{ method: 'turn/started', params: { threadId: 'thr1', turn: { id: 'turn1' } } }]
  for (const id of turnNumber === 1 ? ['original'] : ['first', 'second']) {
    const request = { ...params, itemId: id }
    if (kind === 'fileChange') {
      const changes = [{ path: '/tmp/retry.txt', kind: { type: 'add' }, diff: '+retry' }]
      messages.push({ method: 'item/started', params: { ...params, item: { id, type: kind, changes } } })
      request.grantRoot = '/tmp'
    } else if (kind === 'permissions') {
      request.permissions = { network: { enabled: true } }
      request.cwd = '/tmp'
    } else {
      request.cwd = '/tmp'
      if (id === 'original') request.command = 'printf retry'
      else messages.push({ method: 'item/started', params: { ...params, item: { id, type: kind, command: 'printf retry', cwd: '/tmp' } } })
    }
    messages.push({ id, method: `item/${kind}/requestApproval`, params: request })
  }
  messages.push({ method: 'turn/completed', params: { threadId: 'thr1', turn: { id: 'turn1', status: 'completed' } } })
  return messages.map((msg) => JSON.stringify(msg))
}

process.stdin.on('close', () => process.exit(0))
process.stdout.on('error', () => process.exit(0))

createInterface({ input: process.stdin }).on('line', (line) => {
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }
  if (msg.method) {
    log({ method: msg.method, params: msg.params })
    if (msg.id === undefined) return
    if (msg.method === 'initialize') write({ id: msg.id, result: {} })
    else if (msg.method === 'model/list') write({ id: msg.id, result: { data: MODELS, nextCursor: null } })
    else if (msg.method === 'thread/start') {
      settings = msg.params
      threadId = `thr_${randomUUID()}`
      loaded.add(threadId)
      write({ id: msg.id, result: { thread: { id: threadId } } })
    } else if (msg.method === 'thread/resume') {
      if (archived.has(msg.params.threadId)) return write({ id: msg.id, error: { code: -32000, message: 'Cannot resume an archived thread' } })
      threadId = msg.params.threadId
      settings = msg.params
      loaded.add(threadId)
      write({ id: msg.id, result: { thread: { id: threadId } } })
    } else if (msg.method === 'thread/archive' || msg.method === 'thread/unarchive') {
      if (process.env.BITFROST_FAKE_ARCHIVE_ERROR === msg.method) return write({ id: msg.id, error: { code: -32000, message: 'Archive fixture failure' } })
      if (msg.method === 'thread/unarchive' && !archived.has(msg.params.threadId)) return write({ id: msg.id, error: { code: -32000, message: 'Thread is not archived' } })
      const finish = () => {
        if (msg.method === 'thread/archive') { archived.add(msg.params.threadId); loaded.delete(msg.params.threadId) }
        else archived.delete(msg.params.threadId)
        write({ id: msg.id, result: {} })
      }
      if (process.env.BITFROST_FAKE_ARCHIVE_DELAY) setTimeout(finish, Number(process.env.BITFROST_FAKE_ARCHIVE_DELAY))
      else finish()
    } else if (msg.method === 'turn/steer') {
      if (process.env.BITFROST_FAKE_STEER_RACE) {
        awaiting = null
        pos = script.length
        const ended = turnId
        const done = () => write({ method: 'turn/completed', params: { threadId, turn: { id: ended, status: 'completed' } } })
        if (process.env.BITFROST_FAKE_STEER_RACE === 'late') setTimeout(done, 200)
        else done()
        write({ id: msg.id, error: { code: -32602, message: 'Expected turn already completed' } })
      } else write({ id: msg.id, result: { turnId } })
    }
    else if (msg.method === 'turn/interrupt') {
      awaiting = null
      pos = script.length
      const finish = () => {
        write({ id: msg.id, result: {} })
        write({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'interrupted' } } })
      }
      if (process.env.BITFROST_FAKE_INTERRUPT_DELAY) setTimeout(finish, Number(process.env.BITFROST_FAKE_INTERRUPT_DELAY))
      else finish()
    }
    else if (msg.method === 'turn/start') {
      if (archived.has(msg.params.threadId)) return write({ id: msg.id, error: { code: -32000, message: 'Cannot start an archived thread' } })
      if (!loaded.has(msg.params.threadId)) return write({ id: msg.id, error: { code: -32000, message: 'Thread must be resumed' } })
      if (process.env.BITFROST_FAKE_START_ERROR) return write({ id: msg.id, error: { code: -32000, message: 'Turn start rejected' } })
      turnId = `turn_${randomUUID()}`
      write({ id: msg.id, result: { turn: { id: turnId } } })
      // Codex titles a new thread itself once its first turn starts.
      write({ method: 'thread/name/updated', params: { threadId: msg.params.threadId, threadName: 'Listing the directory' } })
      pos = 0
      turnNumber++
      const kind = process.env.BITFROST_FAKE_CODEX_RETRY
      if (kind) turnScript = retryScript(kind)
      if (process.env.BITFROST_FAKE_CODEX_TURNS) {
        turnScript = JSON.parse(process.env.BITFROST_FAKE_CODEX_TURNS)[turnNumber - 1].map((msg) => JSON.stringify(msg))
      }
      if (process.env.BITFROST_FAKE_CODEX_YOLO) {
        const question = { id: 'question-rpc', method: 'item/tool/requestUserInput', params: { threadId: 'thr1', itemId: 'question', questions: [{ id: 'color', question: 'Which color?' }] } }
        turnScript = [...script.slice(0, -1), JSON.stringify(question), script.at(-1)]
      }
      play()
    } else write({ id: msg.id, error: { code: -32601, message: `fake-codex: no ${msg.method}` } })
    return
  }
  log({ responseTo: msg.id, result: msg.result })
  if (msg.id === awaiting) {
    if (process.env.BITFROST_FAKE_CODEX_RETRY && (msg.result?.decision === 'decline' || Object.keys(msg.result?.permissions ?? { expected: true }).length === 0)) {
      awaiting = null
      pos = turnScript.length
      if (turnNumber > 1) {
        const kind = process.env.BITFROST_FAKE_CODEX_RETRY
        if (kind !== 'permissions') write({ method: 'item/completed', params: { threadId, turnId, item: { id: msg.id, type: kind, command: 'printf retry', status: 'declined' } } })
        write({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
      }
      return
    }
    if (process.env.BITFROST_FAKE_INTERRUPT_DELAY && msg.result?.decision === 'decline') { awaiting = null; pos = script.length; return }
    awaiting = null
    play()
  }
})
