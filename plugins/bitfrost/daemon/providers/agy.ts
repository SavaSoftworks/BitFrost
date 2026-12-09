// Copyright (C) 2026 Nick Germaine
// SPDX-License-Identifier: GPL-3.0-only
//
// BitFrost is free software: you can share and change it under the GNU General
// Public License, version 3 only. It comes with no warranty. See LICENSE.

// Antigravity runs in print mode. In Review model mode its own permission settings apply.
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import type { AgentEventBody, ApprovalDecision, Decision, EndReason, Question } from '../events.ts'
import type { HarnessModel, Provider, ProviderCapabilities, ProviderEnv, ProviderFactory, SpawnRequest } from '../provider.ts'
import type { Session } from '../session.ts'
import { killOwnedGroup, processIdentity, type ProcessIdentity } from '../process.ts'
import { ApprovalGrants, blankTool, classifyProviderError, claudeTool, describeAction, grantKeyOf, objectOf, unifiedDiff, vendorOf, type ToolCall } from './acp-shapes.ts'
import { killGroup, readOnlyCommand } from './crush.ts'

type Json = any

const PLUGIN_NAME = 'bitfrost-bridge'
const MODELS_TTL_MS = 5 * 60_000
const IDLE_MS = 10 * 60_000
const STOP_GRACE_MS = 5_000
const DIFF_BYTES = 32 * 1024
const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']

const READ_ONLY = new Set(['view_file', 'read_file', 'list_dir', 'grep_search', 'find_by_name', 'codebase_search', 'view_file_outline', 'view_code_item', 'view_content_chunk', 'command_status', 'list_permissions', 'list_resources', 'list_plugin_accounts', 'wait', 'wait_5_seconds', 'finish'])
const FILE_TOOLS = new Set(['write_to_file', 'write_file', 'edit_file', 'replace_file_content', 'multi_replace_file_content', 'sed_file', 'notebook_edit'])
// No nested subagents, agent messaging, workflows, or runs scheduled outside BitFrost.
const DISALLOWED = new Set(['invoke_subagent', 'define_subagent', 'manage_subagents', 'browser_subagent', 'send_message', 'manage_inbox', 'run_workflow', 'schedule'])
const PERMISSION_TOOLS = new Set(['ask_permission', 'ask_custom_permission'])
const PATH_KEYS = ['TargetFile', 'AbsolutePath', 'FilePath', 'NotebookPath', 'File', 'Path', 'DirectoryPath', 'SearchPath', 'SearchDirectory']

export type AgyOptions = {
  bin: string
  args?: string[]
  log: (msg: string) => void
  record?: ((line: string) => void) | null
  runDir: string
  socket: string
  // Whether Antigravity will load the bridge plugin; without it permission prompts stay on.
  bridgeLoaded?: () => Promise<boolean>
  node?: string
  idleMs?: number
}

type Proc = { child: ChildProcess; token: string; identity: ProcessIdentity | null; skip: boolean; autoReview: boolean; verified: boolean; stopping: boolean; stderr: string; exited: boolean; gone: Promise<void>; done: () => void; idle: NodeJS.Timeout | null; denied: number }

type Turn = {
  id: string
  proc: Proc | null
  autoReview: boolean
  passedStep: number
  refusedStep: number
  refusedCalls: number
  progressStep: number
  reviewDenial: string | null
  lines: number
  interrupted: boolean
  wrongModel: string | null
  failure: { reason: EndReason; error: string } | null
  denied: string | null
  texts: Map<string, string>
  finalText: string
  started: Set<string>
  calls: Map<string, Call>
  edits: Map<string, Promise<void>>
  realCwd?: Promise<string | null>
}

type Call = { name: string; args: Json; file?: string; editPath?: string; old?: string | null; passed?: boolean }

type State = {
  session: Session
  cwd: string
  model: string
  canAsk: boolean
  yolo: boolean
  autoReview: boolean
  intro: string | null
  conversationId: string | null
  proc: Proc | null
  launching: Promise<Proc> | null
  dying: Promise<void> | null
  turn: Turn | null
  steer: string[]
  carry: string[]
  approvals: ApprovalGrants
  dead: boolean
}

type Pending =
  | { kind: 'approval'; session: Session; grantKey: string; resolve: (reply: Json) => void }
  | { kind: 'question'; session: Session; questions: Question[]; resolve: (reply: Json) => void }

type Listing = { at: number; models: HarnessModel[]; variants: Record<string, Record<string, string>> }

const allow = () => ({ decision: 'allow' })
const pass = () => ({ decision: 'pass' })
const deny = (reason: string) => ({ decision: 'deny', reason })
class MissingReviewBridge extends Error {}
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)

// Antigravity handles sign-in. BitFrost reports authentication errors from the CLI.
const SIGN_IN = 'Open Antigravity and sign in.'

function groupAlive(pgid: number): boolean {
  try { process.kill(-pgid, 0); return true } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM' }
}

function killLeftovers(child: ChildProcess) {
  try { if (child.pid) process.kill(-child.pid, 'SIGKILL') } catch {}
}

// The next turn starts a new process, once this one has gone, and resumes the conversation.
function retire(st: State, proc: Proc, signal: NodeJS.Signals) {
  proc.stopping = true
  if (proc.idle) clearTimeout(proc.idle)
  if (st.proc === proc) st.proc = null
  st.dying = proc.gone
  killGroup(proc.child, signal)
  if (signal !== 'SIGKILL') setTimeout(() => { if (!proc.exited) killGroup(proc.child, 'SIGKILL') }, STOP_GRACE_MS).unref()
}

export function foldModels(listing: string): Omit<Listing, 'at'> {
  const groups = new Map<string, { name: string; ids: Map<string, string> }>()
  for (const line of listing.split('\n')) {
    const [id, name] = line.split('\t').map((s) => s.trim())
    if (!id || name === undefined || /\s/.test(id)) continue
    const m = id.match(/^(.+)-(minimal|low|medium|high|xhigh|max)$/)
    const base = m ? m[1] : id
    const g = groups.get(base) ?? { name: m ? name.replace(/\s*\([^)]*\)\s*$/, '') : name, ids: new Map() }
    g.ids.set(m ? m[2] : '', id)
    groups.set(base, g)
  }
  const models: HarnessModel[] = []
  const variants: Listing['variants'] = {}
  for (const [base, g] of groups) {
    const efforts = EFFORTS.filter((e) => g.ids.has(e))
    variants[base] = Object.fromEntries(g.ids)
    models.push({
      harness: 'agy',
      provider: vendorOf(base),
      model: base,
      displayName: g.name || base,
      description: 'Through Antigravity.',
      efforts,
      defaultEffort: g.ids.has('') || !efforts.length ? null : efforts.includes('medium') ? 'medium' : efforts[0],
      isDefault: !models.length,
    })
  }
  return { models, variants }
}

export function agyEndReason(text: string): EndReason {
  if (/\bcredits?\b|quota/i.test(text)) return 'quota_exhausted'
  if (/rate.?limit|RESOURCE_EXHAUSTED|\b429\b|too many requests/i.test(text)) return 'rate_limited'
  if (/sign(?:ed)?[ -]?in|log[ -]?in|authenticat|unauthori[sz]ed|UNAUTHENTICATED|\b401\b|\b403\b/i.test(text)) return 'auth'
  if (/context (?:window|length)|token limit|max(?:imum)? (?:output )?tokens|prompt is too long/i.test(text)) return 'max_tokens'
  return classifyProviderError(text)
}

function stderrError(stderr: string): string | null {
  const lines = stderr.split('\n').map((l) => l.trim()).filter(Boolean)
  for (const line of lines.reverse()) {
    const m = line.match(/^AGY_ERROR:\s*(\{.*\})$/)
    if (m) {
      try {
        const e = JSON.parse(m[1])
        return String(e.short_error ?? e.message ?? m[1])
      } catch { return m[1] }
    }
  }
  return lines.find((l) => /^error:/i.test(l))?.replace(/^error:\s*/i, '') ?? (lines.length ? lines.slice(0, 3).reverse().join(' ') : null)
}

function pathArg(args: Json, cwd: string): string | undefined {
  for (const key of PATH_KEYS) if (str(args[key])) return path.resolve(cwd, args[key])
  return undefined
}

async function realPath(file: string): Promise<string | null> {
  try { return await fs.promises.realpath(file) } catch (e) {
    if (!['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) return null
    if ((await fs.promises.lstat(file).catch(() => null))?.isSymbolicLink()) return null
    const parent = path.dirname(file)
    if (parent === file) return null
    const real = await realPath(parent)
    return real ? path.join(real, path.basename(file)) : null
  }
}

function insideWorkspace(file: string | null, cwd: string | null): boolean {
  if (!file || !cwd) return false
  const rel = path.relative(cwd, file)
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

async function readEditSnapshot(file: string): Promise<string | null | undefined> {
  try {
    const handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.size > DIFF_BYTES) return undefined
      const buffer = Buffer.allocUnsafe(stat.size + 1)
      const { bytesRead } = await handle.read(buffer)
      if (bytesRead > stat.size) return undefined
      return buffer.toString('utf8', 0, bytesRead)
    } finally {
      await handle.close()
    }
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined
  }
}

function toolCallOf(name: string, args: Json, cwd: string, old?: string | null): ToolCall {
  const a = Object.fromEntries(Object.entries(objectOf(args)).filter(([k]) => k !== 'toolAction' && k !== 'toolSummary'))
  const file = pathArg(a, cwd)
  const t = (kind: string, rawInput: Json, content: Json[] = []) => ({ ...blankTool(), kind, name, title: kind === 'other' ? name : '', rawInput, content })
  switch (name) {
    case 'run_command':
      return t('execute', { command: String(a.CommandLine ?? ''), ...(str(args.toolSummary) ? { description: args.toolSummary } : {}) })
    case 'view_file':
    case 'read_file':
      return t('read', { file_path: file })
    case 'write_to_file':
    case 'write_file': {
      // write_to_file sends CodeContent; the runtime write_file sends Content.
      const content = typeof a.CodeContent === 'string' ? a.CodeContent : typeof a.Content === 'string' ? a.Content : undefined
      return t('edit', { file_path: file, ...(content !== undefined ? { content } : {}) },
        file && old !== undefined && content !== undefined ? [{ type: 'diff', path: file, oldText: old, newText: content }] : [])
    }
    case 'replace_file_content':
    case 'edit_file': {
      const [target, replacement] = name === 'edit_file' ? [a.Target, a.Replacement] : [a.TargetContent, a.ReplacementContent]
      if (typeof target !== 'string' || typeof replacement !== 'string') return t('edit', { file_path: file, ...a })
      const updated = name === 'edit_file' && typeof old === 'string' ? old.replace(target, () => replacement) : undefined
      return t('edit', { file_path: file, old_string: target, new_string: replacement },
        file && updated !== undefined && updated !== old ? [{ type: 'diff', path: file, oldText: old, newText: updated }] : [])
    }
    case 'read_url_content':
      return t('fetch', { url: str(a.Url) ?? str(a.url) ?? '' })
    case 'search_web':
      return t('fetch', { query: str(a.query) ?? str(a.Query) ?? '' })
  }
  if (FILE_TOOLS.has(name)) return t('edit', { ...a, ...(file ? { file_path: file } : {}) })
  return t('other', a)
}

function shapeOf(name: string, args: Json, cwd: string): { name: string; input: Json } {
  if (name === 'list_dir') {
    const where = pathArg(args, cwd)
    return { name: 'Bash', input: { command: where ? `ls '${where.replace(/'/g, `'\\''`)}'` : 'ls', description: 'List files' } }
  }
  const t = toolCallOf(name, args, cwd)
  if ((name === 'write_to_file' || name === 'write_file') && t.rawInput.file_path) return { name: 'Write', input: t.rawInput }
  return claudeTool(t.kind, name, t.rawInput) ?? { name, input: t.rawInput }
}

function batch(texts: string[]): string {
  return texts.length === 1 ? texts[0] : `The lead sent these messages while you were working, oldest first:\n${texts.map((t, i) => `${i + 1}. ${t}`).join('\n\n')}`
}

export class AgyProvider implements Provider {
  readonly id = 'agy'
  readonly displayName = 'Antigravity'
  readonly vendor = 'Google'
  readonly capabilities: ProviderCapabilities = { steer: true, autoReview: true, questions: true, yolo: true, gates: 'all' }
  readonly location: string
  readonly watch: string[]
  private opts: AgyOptions
  private log: (msg: string) => void
  private cacheFile: string
  private listing: Listing | null = null
  private fetching: Promise<Listing> | null = null
  private states = new Map<string, State>()
  private byToken = new Map<string, State>()
  private pending = new Map<string, Pending>()
  // Set once the bridge failed to load, so later runs keep permission prompts on.
  private unsafe = false
  constructor(opts: AgyOptions) {
    this.opts = opts
    this.log = opts.log
    this.location = opts.bin
    this.watch = [opts.bin]
    this.cacheFile = path.join(opts.runDir, 'agy-models.json')
    void fs.promises.rm(path.join(opts.runDir, 'agy-auth'), { recursive: true, force: true })
      .catch((e) => this.log(`agy: could not remove old sign-in logs: ${e.message}`))
  }

  async listModels(force = false): Promise<HarnessModel[]> {
    return (await this.models(force)).models
  }

  private async models(force = false): Promise<Listing> {
    if (!this.listing) {
      try { this.listing = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8')) } catch {}
    }
    if (!force && this.listing && Date.now() - this.listing.at < MODELS_TTL_MS) return this.listing
    this.fetching ??= this.fetchModels().finally(() => (this.fetching = null))
    return this.fetching
  }

  private fetchModels(): Promise<Listing> {
    return new Promise((resolve, reject) => {
      execFile(this.opts.bin, [...(this.opts.args ?? []), 'models'], { timeout: 60_000, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
        const folded = foldModels(String(stdout ?? ''))
        if (!folded.models.length) {
          const said = `${stdout ?? ''}\n${stderr ?? ''}\n${err?.message ?? ''}`
          const why = agyEndReason(said) === 'auth' ? `Antigravity is not signed in. ${SIGN_IN}` : `Antigravity listed no models: ${said.trim().split('\n').slice(-2).join(' ').slice(0, 300)}`
          return reject(new Error(why))
        }
        this.listing = { at: Date.now(), ...folded }
        try {
          fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true, mode: 0o700 })
          fs.writeFileSync(this.cacheFile, JSON.stringify(this.listing), { mode: 0o600 })
        } catch (e) { this.log(`agy: could not cache the model list: ${(e as Error).message}`) }
        resolve(this.listing)
      })
    })
  }

  private async variantOf(model: string, effort: string | undefined): Promise<string> {
    let v: Record<string, string> | undefined
    try { v = (await this.models()).variants[model] } catch {}
    if (!v) return effort && EFFORTS.includes(effort) && !model.endsWith(`-${effort}`) ? `${model}-${effort}` : model
    if (effort && v[effort]) return v[effort]
    if (effort) this.log(`agy: ${model} has no effort ${effort}; using its default`)
    const listed = this.listing?.models.find((m) => m.model === model)
    return v[''] ?? v[listed?.defaultEffort ?? ''] ?? Object.values(v)[0]
  }

  async spawnSession(session: Session, req: SpawnRequest): Promise<string> {
    const model = await this.variantOf(req.model, req.effort)
    session.info.id = `agy_${randomUUID()}`
    session.info.effort = req.effort ?? null
    const st = this.track(session, req.cwd, model, !!req.canAskUser, !!req.yolo, !!req.autoReview, req.developerInstructions ?? null, null)
    session.setNativeRef({ conversationId: null, model, canAsk: st.canAsk, yolo: st.yolo, autoReview: st.autoReview })
    session.acceptInput(req.prompt, 'started')
    this.runTurn(st, req.prompt)
    return session.info.id
  }

  private track(session: Session, cwd: string, model: string, canAsk: boolean, yolo: boolean, autoReview: boolean, intro: string | null, conversationId: string | null): State {
    const st: State = { session, cwd, model, canAsk, yolo, autoReview: autoReview && !yolo, intro, conversationId, proc: null, launching: null, dying: null, turn: null, steer: [], carry: [], approvals: new ApprovalGrants(), dead: false }
    this.states.set(session.info.id, st)
    return st
  }

  async sendInput(session: Session, text: string): Promise<'started' | 'steered' | 'queued'> {
    const st = this.states.get(session.info.id)
    if (!st || st.dead) throw new Error("Antigravity can't reopen this session")
    if (st.turn) {
      if (st.turn.interrupted || st.turn.wrongModel) { session.queueInput(this, text); return 'queued' }
      // The next model request picks it up through the PreInvocation hook.
      st.steer.push(text)
      return 'steered'
    }
    this.runTurn(st, text)
    return 'started'
  }

  async attach(session: Session, ref: Json) {
    if (!ref?.conversationId) throw new Error("Antigravity can't reopen this session: no conversation id was saved")
    const model = str(ref.model) ?? await this.variantOf(session.info.model, session.info.effort ?? undefined)
    if (ref.process) killOwnedGroup(ref.process, this.log)
    this.track(session, session.info.cwd, model, !!ref.canAsk, !!ref.yolo, !!ref.autoReview, null, String(ref.conversationId))
  }

  setAutoMode(session: Session) {
    if (session.nativeRef?.yolo) return
    const st = this.states.get(session.info.id)
    if (st?.session === session) st.autoReview = true
    session.setNativeRef({ ...session.nativeRef, autoReview: true })
  }

  kill(session: Session) {
    const st = this.states.get(session.info.id)
    const proc = st?.turn?.proc ?? st?.proc
    return proc ? killGroup(proc.child, 'SIGKILL') : false
  }

  isBusy(session: Session) { return !!this.states.get(session.info.id)?.turn }

  async interrupt(session: Session): Promise<void> {
    this.dropPending(session, 'Stopped.')
    const st = this.states.get(session.info.id)
    const turn = st?.turn
    if (!st || !turn || turn.interrupted) return
    turn.interrupted = true
    const proc = turn.proc ?? st.proc
    // SIGINT ends the turn cleanly and the process with it.
    if (proc) retire(st, proc, 'SIGINT')
  }

  dispose() {
    for (const st of [...this.states.values()]) this.close(st, 'BitFrost stopped.')
  }

  disposeSession(session: Session) {
    const st = this.states.get(session.info.id)
    if (st) this.close(st, 'The task was stopped.')
    else session.dropInputs()
  }

  private close(st: State, why: string) {
    st.dead = true
    st.session.dropInputs()
    this.dropPending(st.session, why)
    if (st.turn) st.turn.interrupted = true
    const proc = st.proc
    if (!proc) killOwnedGroup(st.session.nativeRef?.process, this.log)
    if (proc && st.turn) retire(st, proc, 'SIGTERM')
    else if (proc) {
      proc.child.stdin?.end()
      setTimeout(() => { if (!proc.exited) killGroup(proc.child, 'SIGKILL') }, STOP_GRACE_MS).unref()
    }
    if (this.states.get(st.session.info.id) === st) this.states.delete(st.session.info.id)
  }

  private runTurn(st: State, text: string) {
    if (st.proc && st.proc.autoReview !== st.autoReview) retire(st, st.proc, 'SIGTERM')
    const turn: Turn = { id: `agy_${randomUUID()}`, proc: null, autoReview: st.autoReview, passedStep: -1, refusedStep: -1, refusedCalls: 0, progressStep: -1, reviewDenial: null, lines: 0, interrupted: false, wrongModel: null, failure: null, denied: null, texts: new Map(), finalText: '', started: new Set(), calls: new Map(), edits: new Map() }
    st.turn = turn
    st.approvals.turnStarted()
    if (st.proc?.idle) { clearTimeout(st.proc.idle); st.proc.idle = null }
    st.session.push({ type: 'turn_started', turnId: turn.id })
    // Antigravity has no system prompt option, so the instructions lead the first message.
    const prompt = [st.intro, ...st.carry.splice(0), text].filter(Boolean).join('\n\n')
    st.intro = null
    void this.write(st, turn, prompt)
  }

  private async write(st: State, turn: Turn, text: string) {
    try {
      const proc = st.proc ?? await (st.launching ??= this.launch(st, turn.autoReview).finally(() => (st.launching = null)))
      if (st.turn !== turn) return
      if (turn.interrupted) return this.finish(st, turn, 'interrupted', 'interrupted')
      if (proc.exited) throw new Error(stderrError(proc.stderr) ?? 'it exited at once')
      turn.proc = proc
      turn.lines++
      proc.child.stdin!.write(JSON.stringify({ event: 'user', message: { content: text } }) + '\n')
    } catch (e) {
      if (turn.interrupted) this.finish(st, turn, 'interrupted', 'interrupted')
      else {
        const said = (e as Error).message
        const classified = agyEndReason(said)
        const reason = classified === 'error' && !(e instanceof MissingReviewBridge) ? 'crashed' : classified
        this.finish(st, turn, 'failed', reason, `Antigravity could not run: ${said}${reason === 'auth' ? ` ${SIGN_IN}` : ''}`)
      }
    }
  }

  private async launch(st: State, autoReview: boolean): Promise<Proc> {
    const check = this.opts.bridgeLoaded ?? (() => Promise.resolve(false))
    const bridged = !this.unsafe && await check().catch(() => false)
    if (!bridged && autoReview) throw new MissingReviewBridge('Review model mode needs the BitFrost bridge plugin. Run bitfrostd setup agy')
    if (!bridged && st.yolo) throw new Error('YOLO mode needs the BitFrost bridge plugin. Run bitfrostd setup agy')
    if (!bridged) this.log('agy: the BitFrost bridge plugin is not loaded in Antigravity, so it will refuse every action that needs permission (run: bitfrostd setup agy)')
    const skip = bridged && !autoReview
    await st.dying
    if (st.dead) throw new Error('the task was stopped')
    const args = ['-p=', '--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands', '--model', st.model]
    if (skip) args.push('--dangerously-skip-permissions')
    if (st.conversationId) args.push('--conversation', st.conversationId)
    const mark = randomUUID()
    const token = randomUUID()
    const child = spawn(this.opts.bin, [...(this.opts.args ?? []), ...args], {
      cwd: st.cwd,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, BITFROST_SOCKET: this.opts.socket, BITFROST_AGY_TOKEN: token, BITFROST_AGY_PROC: mark, BITFROST_NODE: this.opts.node ?? process.execPath },
    })
    let done = () => {}
    const gone = new Promise<void>((resolve) => (done = resolve))
    // A restarted helper finds the group through the saved session and stops what is left of it.
    const identity = child.pid ? processIdentity(child.pid, mark, 'BITFROST_AGY_PROC') : null
    if (identity) st.session.setNativeRef({ ...st.session.nativeRef, process: identity })
    const proc: Proc = { child, token, identity, skip, autoReview, verified: false, stopping: false, stderr: '', exited: false, gone, done, idle: null, denied: 0 }
    st.proc = proc
    this.byToken.set(token, st)
    child.stdin!.on('error', (e) => this.log(`agy stdin: ${e.message}`))
    child.stderr!.on('data', (d) => {
      proc.stderr = (proc.stderr + String(d)).slice(-4000)
      this.log(`agy stderr: ${String(d).trimEnd().slice(0, 1000)}`)
    })
    createInterface({ input: child.stdout! }).on('line', (line) => {
      this.opts.record?.(line)
      let ev: Json
      try { ev = JSON.parse(line) } catch { return }
      try { this.onLine(st, proc, ev) } catch (e) { this.log(`agy: could not handle ${ev?.event}: ${(e as Error).stack}`) }
    })
    let exitTimer: NodeJS.Timeout | null = null
    const ended = (code: number | null, signal: NodeJS.Signals | null) => {
      if (exitTimer) clearTimeout(exitTimer)
      this.onExit(st, proc, code, signal)
    }
    child.on('error', (e) => {
      proc.stderr += `\n${e.message}`
      ended(null, null)
    })
    // A command left running can hold the pipes open, so wait only briefly for them after exit.
    child.on('exit', (code, signal) => {
      exitTimer = setTimeout(() => {
        child.stdout?.destroy()
        child.stderr?.destroy()
        ended(code, signal)
      }, 1000)
      exitTimer.unref()
    })
    child.on('close', ended)
    return proc
  }

  private async onExit(st: State, proc: Proc, code: number | null, signal: NodeJS.Signals | null) {
    if (proc.exited) return
    proc.exited = true
    this.byToken.delete(proc.token)
    proc.done()
    if (proc.idle) clearTimeout(proc.idle)
    if (st.proc === proc) st.proc = null
    if (proc.stopping) killLeftovers(proc.child)
    if (proc.identity && st.session.nativeRef?.process?.token === proc.identity.token && !groupAlive(proc.identity.pgid)) {
      const { process: _, ...ref } = st.session.nativeRef
      st.session.setNativeRef(ref)
    }
    const turn = st.turn
    if (!turn || turn.proc !== proc) return
    if (turn.edits.size) await Promise.all(turn.edits.values())
    if (st.turn !== turn) return
    this.dropPending(st.session, 'Antigravity stopped.')
    const said = stderrError(proc.stderr) ?? `exit ${code ?? signal}`
    const reason = agyEndReason(said)
    if (turn.wrongModel || turn.failure) return this.finish(st, turn, 'failed')
    if (turn.interrupted && reason === 'error') return this.finish(st, turn, 'interrupted', 'interrupted')
    this.log(`agy exited mid-turn code=${code} signal=${signal}: ${proc.stderr.trim().slice(-500)}`)
    this.finish(st, turn, 'failed', reason === 'error' ? 'crashed' : reason, `Antigravity stopped: ${said}${reason === 'auth' ? ` ${SIGN_IN}` : ''}`)
  }

  private onLine(st: State, proc: Proc, ev: Json) {
    const conv = str(ev.conversation_id) ?? str(ev.step_update?.conversation_id) ?? str(ev.result?.conversation_id)
    if (conv && st.conversationId !== conv && st.proc === proc) {
      st.conversationId = conv
      st.session.setNativeRef({ ...st.session.nativeRef, conversationId: conv })
    }
    const turn = st.turn
    if (!turn || turn.proc !== proc) return
    if (ev.event === 'init') {
      const ran = str(ev.init?.model)
      if (ran && ran !== st.model) this.wrongModel(st, turn, ran)
    } else if (ev.event === 'step_update') this.onStep(st, proc, turn, ev.step_update ?? {})
    else if (ev.event === 'result') this.onResult(st, proc, turn, ev.result ?? {})
  }

  private onStep(st: State, proc: Proc, turn: Turn, s: Json) {
    if (turn.wrongModel || turn.failure) return
    // The PreInvocation hook runs before every model request, so a request without it means no gate.
    if ((proc.skip || proc.autoReview) && !proc.verified && (s.step_type === 'agent_response' || s.step_type === 'tool')) {
      this.unsafe = true
      turn.failure = { reason: 'error', error: 'Antigravity did not load the BitFrost bridge plugin, so BitFrost stopped it before it could act unchecked. Run: bitfrostd setup agy' }
      retire(st, proc, 'SIGKILL')
      return
    }
    const id = `${s.conversation_id ?? st.conversationId}:${s.step_index}`
    const emit = (body: AgentEventBody) => st.session.push(body)
    if (s.step_type === 'agent_response') {
      const delta = typeof s.text_delta === 'string' ? s.text_delta : ''
      if (delta.trim()) {
        turn.denied = null
        turn.reviewDenial = null
        turn.progressStep = Math.max(turn.progressStep, Number(s.step_index))
      }
      const text = (turn.texts.get(id) ?? '') + delta
      turn.texts.set(id, text)
      st.session.live = { activity: 'responding', partialText: text || turn.finalText || null, updatedAt: Date.now() }
      if (s.state === 'ACTIVE') return
      turn.texts.delete(id)
      if (text.trim()) {
        turn.finalText = text.trim()
        emit({ type: 'text', itemId: id, text: text.trim() })
      }
      const u = s.usage
      // Antigravity reports uncached input; BitFrost counts cached input inside inputTokens.
      if (u) emit({ type: 'usage', requestId: id, inputTokens: (Number(u.input_tokens) || 0) + (Number(u.cache_read_tokens) || 0), outputTokens: Number(u.output_tokens) || 0, cachedInputTokens: Number(u.cache_read_tokens) || 0 })
      return
    }
    if (s.step_type === 'tool') this.onTool(st, turn, id, s, emit)
  }

  private onTool(st: State, turn: Turn, id: string, s: Json, emit: (b: AgentEventBody) => void) {
    const name = String(s.tool_name ?? s.tool_info?.name ?? 'tool')
    const call = turn.calls.get(id)
    const args = objectOf(call?.args ?? s.tool_info?.parameters)
    const cwd = str(args.Cwd) ?? st.cwd
    st.session.live = { activity: 'working', partialText: turn.finalText || null, updatedAt: Date.now() }
    const start = () => {
      if (turn.started.has(id)) return
      turn.started.add(id)
      if (name === 'run_command') {
        const command = String(args.CommandLine ?? '')
        emit({ type: 'command_started', itemId: id, command, summary: str(args.toolSummary) ?? command.split('\n')[0].slice(0, 70), cwd })
      } else emit({ type: 'tool_started', itemId: id, ...shapeOf(name, args, st.cwd) })
    }
    // Edits are announced when they finish, with their diff.
    if (s.state === 'ACTIVE') return FILE_TOOLS.has(name) ? undefined : start()
    turn.calls.delete(id)
    const ok = s.state === 'DONE' && !s.tool_info?.error
    const step = Number(s.step_index)
    if (call?.passed) {
      turn.passedStep = Math.max(turn.passedStep, step)
      if (!ok) {
        turn.refusedStep = Math.max(turn.refusedStep, step)
        turn.refusedCalls++
      }
    }
    if (ok && call) turn.progressStep = Math.max(turn.progressStep, step)
    const output = str(s.tool_info?.output) ?? str(s.tool_info?.error?.message) ?? ''
    if (name === 'run_command') {
      start()
      const command = String(args.CommandLine ?? '')
      const ms = Number(s.duration_seconds) * 1000
      emit({ type: 'command_completed', itemId: id, command, summary: str(args.toolSummary) ?? command.split('\n')[0].slice(0, 70), cwd, output, exitCode: null, durationMs: Number.isFinite(ms) ? Math.round(ms) : null, status: ok ? 'completed' : 'failed' })
      return
    }
    const complete = () => {
      start()
      emit({ type: 'tool_completed', itemId: id, ...shapeOf(name, args, st.cwd), ok, output })
    }
    if (!ok || !call?.file || !call.editPath || call.old === undefined) return complete()
    const { file, editPath, old } = call
    const snapshot = () => readEditSnapshot(file)
    const previous = turn.edits.get(editPath)
    const edit = (previous ? previous.then(snapshot) : snapshot()).then((now) => {
      if (typeof now !== 'string' || ((call.passed || name === 'write_to_file' || name === 'write_file' || name === 'edit_file') && old === now)) return complete()
      if (name === 'edit_file') start()
      emit({ type: 'file_change', itemId: id, changes: [{ path: file, kind: old === null ? 'add' : 'update', movePath: null, diff: unifiedDiff(old, now) }], status: 'completed' })
      if (name === 'edit_file') complete()
    }).finally(() => {
      if (turn.edits.get(editPath) === edit) turn.edits.delete(editPath)
    })
    turn.edits.set(editPath, edit)
  }

  private async onResult(st: State, proc: Proc, turn: Turn, r: Json) {
    turn.lines = Math.max(0, turn.lines - 1)
    const response = str(r.response)?.trim()
    if (response && response !== turn.finalText) {
      if (r.status !== 'ERROR') turn.denied = null
      turn.finalText = response
    }
    // The result lists refusals for the whole process. Count each entry only once.
    const actions = Array.isArray(r.denied_actions) ? r.denied_actions : null
    const denied = actions?.slice(actions.length >= proc.denied ? proc.denied : 0) ?? []
    if (actions) proc.denied = actions.length
    if (proc.autoReview && denied.length) {
      const what = denied.map((d: Json) => (str(d) ?? [
        str(d?.display_name) ?? str(d?.tool_name) ?? str(d?.action),
        str(d?.target) ?? str(d?.command) ?? str(d?.path),
      ].filter(Boolean).join(' ')).slice(0, 200)).filter(Boolean).join(', ')
      // Some refused calls can finish as DONE. Use the last passed step when stdout did not identify every refusal.
      const refusalStep = denied.length > turn.refusedCalls ? turn.passedStep : turn.refusedStep
      if (turn.progressStep <= refusalStep) turn.reviewDenial = `Antigravity's permission settings refused: ${what || 'an action'}`
    }
    turn.passedStep = turn.refusedStep = turn.progressStep = -1
    turn.refusedCalls = 0
    if (turn.lines > 0) return
    if (turn.edits.size) await Promise.all(turn.edits.values())
    if (st.turn !== turn) return
    if (turn.wrongModel || turn.failure) return this.finish(st, turn, 'failed')
    if (r.status === 'ERROR') {
      const said = str(r.error) ?? stderrError(proc.stderr) ?? 'Antigravity reported an error'
      const reason = agyEndReason(said)
      if (reason !== 'error' || !turn.interrupted) return this.finish(st, turn, 'failed', reason, `${said}${reason === 'auth' ? ` ${SIGN_IN}` : ''}`)
    }
    if (turn.interrupted) return this.finish(st, turn, 'interrupted', 'interrupted')
    if (turn.denied || turn.reviewDenial) return this.finish(st, turn, 'failed', 'permission_denied')
    // The lead's message came after the model's last request, so it runs next, in this same turn.
    if (st.steer.length) {
      void this.write(st, turn, batch(st.steer.splice(0)))
      return
    }
    if (!proc.skip && !proc.autoReview && denied.length) {
      const what = denied.map((d: Json) => d?.display_name ?? d?.action).filter(Boolean).join(', ')
      return this.finish(st, turn, 'failed', 'permission_denied', `Antigravity refused ${what || 'an action'} because the BitFrost bridge plugin is not loaded. Run: bitfrostd setup agy`)
    }
    this.finish(st, turn, 'completed', 'end_turn')
  }

  private finish(st: State, turn: Turn, status: 'completed' | 'interrupted' | 'failed', reason?: EndReason, error?: string) {
    if (st.turn !== turn) return
    st.turn = null
    st.approvals.turnEnded()
    st.carry.push(...st.steer.splice(0))
    this.dropPending(st.session, 'The turn ended.')
    if (turn.wrongModel) [reason, error] = ['wrong_model', `Antigravity started ${turn.wrongModel} instead of ${st.model}; stopped it`]
    else if (turn.failure) [reason, error] = [turn.failure.reason, turn.failure.error]
    const denied = turn.denied ?? (status === 'interrupted' ? null : turn.reviewDenial)
    if (denied) {
      status = 'failed'
      if (!reason || ['error', 'end_turn', 'interrupted', 'permission_denied'].includes(reason)) {
        reason = 'permission_denied'
        error = denied
      } else {
        error = [error, denied].filter(Boolean).join('\n')
      }
    }
    const partial = [...turn.texts.values()].join('').trim()
    st.session.push({ type: 'turn_completed', turnId: turn.id, status, reason: reason ?? 'error', finalText: turn.finalText || partial, ...(error ? { error } : {}) })
    const proc = st.proc
    // An idle process ends when its input closes; the next turn resumes the conversation.
    if (proc && !st.turn && !st.dead) {
      if (proc.idle) clearTimeout(proc.idle)
      proc.idle = setTimeout(() => {
        if (st.turn || st.proc !== proc) return
        proc.stopping = true
        st.proc = null
        st.dying = proc.gone
        proc.child.stdin?.end()
        setTimeout(() => { if (!proc.exited) killGroup(proc.child, 'SIGKILL') }, STOP_GRACE_MS).unref()
      }, this.opts.idleMs ?? IDLE_MS)
      proc.idle.unref()
    }
  }

  private wrongModel(st: State, turn: Turn, ran: string) {
    if (turn.wrongModel) return
    turn.wrongModel = ran
    this.dropPending(st.session, 'Stopped: Antigravity runs the wrong model.')
    const proc = turn.proc ?? st.proc
    if (proc) retire(st, proc, 'SIGINT')
  }

  async bridge(token: string, body: Json): Promise<Json | null> {
    const hook = String(body?.hook ?? '')
    const input = objectOf(body?.input)
    const st = this.byToken.get(token)
    if (!st || st.dead) return hook === 'PreToolUse' ? deny('Unknown BitFrost task.') : null
    const turn = st.turn
    const caller = turn?.proc
    if (!turn || !caller || caller.token !== token || caller.stopping || turn.interrupted || turn.wrongModel || turn.failure) return hook === 'PreToolUse' ? deny('The task was stopped.') : null
    caller.verified = true
    if (str(input.modelName) && input.modelName !== 'auto' && input.modelName !== st.model) this.wrongModel(st, turn, input.modelName)
    if (turn.wrongModel) return hook === 'PreToolUse' ? deny('The task was stopped.') : null
    if (hook === 'PreInvocation') {
      if (!st.steer.length) return null
      return { injectSteps: [{ userMessage: batch(st.steer.splice(0)) }] }
    }
    if (hook !== 'PreToolUse') return null
    return this.gate(st, turn, caller, input)
  }

  private async gate(st: State, turn: Turn, caller: Proc, input: Json): Promise<Json> {
    const name = String(input.toolCall?.name ?? '')
    const args = objectOf(input.toolCall?.args)
    turn.denied = null
    const block = (reason: string) => deny(turn.denied = reason)
    if (DISALLOWED.has(name)) return block(`BitFrost subagents cannot use ${name}: nested subagents, multi-agent workflows, and runs scheduled outside BitFrost are disabled.`)
    if (name === 'ask_question') return this.ask(st, args)
    if (PERMISSION_TOOLS.has(name)) return block('BitFrost asks the user itself when an action runs. Call the tool you need directly.')
    const itemId = input.stepIdx != null ? `${str(input.conversationId) ?? st.conversationId}:${input.stepIdx}` : null
    const editing = FILE_TOOLS.has(name)
    const target = editing || (caller.autoReview && READ_ONLY.has(name)) ? pathArg(args, st.cwd) : undefined
    const file = editing ? target : undefined
    const [resolved, workspace] = target ? await Promise.all([realPath(target), st.yolo ? null : (turn.realCwd ??= realPath(st.cwd))]) : [null, null]
    const editPath = file ? resolved ?? file : undefined
    const previous = editPath ? turn.edits.get(editPath) : undefined
    if (previous) await previous
    const old = file ? await readEditSnapshot(file) : undefined
    const local = !!target && (st.yolo || insideWorkspace(resolved, workspace))
    if (st.turn !== turn || caller.stopping || turn.interrupted || turn.wrongModel || turn.failure) return deny('The task was stopped.')
    const readOnly = (name === 'run_command' && readOnlyCommand(String(args.CommandLine ?? ''))) ||
      (name === 'manage_task' && /^(status|list)$/i.test(String(args.Action ?? args.action ?? '')))
    const passed = caller.autoReview && !caller.skip && !local && !readOnly
    if (itemId) turn.calls.set(itemId, { name, args, passed, ...(file ? { file, editPath, old } : {}) })
    if (passed) return pass()
    if (caller.autoReview && caller.skip) return block('The Antigravity review process was launched with unsafe permissions.')
    if (st.yolo || READ_ONLY.has(name) || local || readOnly) return allow()
    if (!st.canAsk) return block('This BitFrost task runs without asking, so actions that need approval are refused.')
    if (!caller.skip) return block('Antigravity refuses this here because the BitFrost bridge plugin is out of date or turned off. Run bitfrostd setup agy')
    const t = toolCallOf(name, args, st.cwd, old)
    const runIn = path.resolve(st.cwd, str(args.Cwd) ?? '.')
    const grantKey = t.kind === 'execute' ? `${grantKeyOf(t)}\0${runIn}` : grantKeyOf(t)
    if (st.approvals.take(grantKey)) return allow()
    const action = describeAction(t, runIn)
    const said = str(args.toolSummary)
    const approvalId = randomUUID()
    return new Promise((resolve) => {
      this.pending.set(approvalId, { kind: 'approval', session: st.session, grantKey, resolve })
      st.session.push({ type: 'approval_requested', approvalId, itemId, ...action, detail: said && !action.detail.includes(said) ? `It says: ${said}\n${action.detail}` : action.detail })
    })
  }

  // Print mode skips ask_question, so the hook asks BitFrost and denies with the answer, which the model reads.
  private ask(st: State, args: Json): Json | Promise<Json> {
    if (!st.canAsk) return deny('No one can answer questions in this task; use your best judgment.')
    const questions: Question[] = (Array.isArray(args.questions) ? args.questions : []).map((q: Json, i: number) => ({
      id: `q${i}`,
      header: String(q?.header ?? ''),
      question: `${q?.question ?? ''}${q?.is_multi_select ? ' (pick one or more)' : ''}`,
      options: (Array.isArray(q?.options) ? q.options : []).map((o: Json) => (typeof o === 'string' ? { label: o, description: '' } : { label: String(o?.label ?? ''), description: String(o?.description ?? '') })),
      allowOther: true,
      secret: false,
    }))
    if (!questions.length) return deny('The question was empty.')
    const questionId = randomUUID()
    return new Promise((resolve) => {
      this.pending.set(questionId, { kind: 'question', session: st.session, questions, resolve })
      st.session.push({ type: 'question_asked', questionId, questions })
    })
  }

  private dropPending(session: Session, why: string) {
    for (const [id, p] of this.pending) {
      if (p.session !== session) continue
      this.pending.delete(id)
      p.resolve(deny(why))
      if (p.kind === 'approval') session.push({ type: 'approval_resolved', approvalId: id, decision: 'deny' })
    }
  }

  pendingApprovals(session: Session): string[] {
    return [...this.pending].filter(([, p]) => p.kind === 'approval' && p.session === session).map(([id]) => id)
  }

  resolveApproval(session: Session, approvalId: string, decision: ApprovalDecision, reason?: string): boolean {
    const p = this.pending.get(approvalId)
    const st = this.states.get(session.info.id)
    if (!st || !p || p.kind !== 'approval' || p.session !== session) return false
    this.pending.delete(approvalId)
    if (decision === 'allow_session') st.approvals.task.add(p.grantKey)
    if (decision === 'defer') st.approvals.deferred.set(approvalId, p.grantKey)
    const refusal = reason || 'The user denied permission.'
    if (decision === 'deny' && st.turn) st.turn.denied = refusal
    const resolved = decision === 'defer' ? 'deny' : decision
    p.resolve(resolved === 'deny' ? deny(refusal) : allow())
    session.push({ type: 'approval_resolved', approvalId, decision: resolved })
    return true
  }

  settleDeferred(session: Session, approvalId: string, decision: Decision): boolean {
    const st = this.states.get(session.info.id)
    return st?.session === session && st.approvals.settle(approvalId, decision)
  }

  pendingQuestions(session: Session): string[] {
    return [...this.pending].filter(([, p]) => p.kind === 'question' && p.session === session).map(([id]) => id)
  }

  async answerQuestion(session: Session, questionId: string, answers: Record<string, string[]> | null, defer: boolean): Promise<boolean> {
    const p = this.pending.get(questionId)
    if (!p || p.kind !== 'question' || p.session !== session) return false
    this.pending.delete(questionId)
    session.push({ type: 'question_answered', questionId, how: defer ? 'deferred' : 'answered' })
    if (defer) {
      p.resolve(deny('The lead agent will answer this. Stop now; the answer will arrive as the next message.'))
      void session.stop(this, 'host', { preserveQueue: true }).catch(() => {})
      return true
    }
    const given = p.questions.flatMap((q) => (answers?.[q.id]?.length ? [`${q.question}\n${answers[q.id].join(', ')}`] : []))
    p.resolve(deny(given.length ? `The user answered your question.\n\n${given.join('\n\n')}` : 'No answer from the user; use your best judgment.'))
    return true
  }
}


const HERE = path.dirname(fileURLToPath(import.meta.url))
export const BRIDGE_SOURCE = path.join(HERE, '..', '..', 'agy-plugin')
const BRIDGE_FILES = ['plugin.json', 'hook', 'hook.mjs']

export const bridgeDir = (home = os.homedir()) => path.join(home, '.gemini', 'config', 'plugins', PLUGIN_NAME)

// Hooks run from the plugin folder; a full path keeps them working wherever Antigravity runs them.
function bridgeHooks(dir: string, source: string): string {
  const hooks = JSON.parse(fs.readFileSync(path.join(source, 'hooks.json'), 'utf8'))
  const hook = `'${path.join(dir, 'hook').replace(/'/g, `'\\''`)}'`
  return JSON.stringify(hooks, (key, value) => (key === 'command' && typeof value === 'string' ? value.replace(/^\.\/hook\b/, hook) : value), 2) + '\n'
}

export function bridgeCurrent(dir = bridgeDir(), source = BRIDGE_SOURCE): boolean {
  try {
    return BRIDGE_FILES.every((f) => fs.readFileSync(path.join(dir, f), 'utf8') === fs.readFileSync(path.join(source, f), 'utf8'))
      && fs.readFileSync(path.join(dir, 'hooks.json'), 'utf8') === bridgeHooks(dir, source)
  } catch {
    return false
  }
}

// Build the copy outside the plugins folder and move it in, so Antigravity never loads half a plugin.
export function installBridge(dir = bridgeDir(), source = BRIDGE_SOURCE) {
  const next = path.join(path.dirname(path.dirname(dir)), `.${PLUGIN_NAME}.new`)
  fs.rmSync(next, { recursive: true, force: true })
  fs.mkdirSync(next, { recursive: true })
  for (const f of BRIDGE_FILES) fs.copyFileSync(path.join(source, f), path.join(next, f))
  fs.chmodSync(path.join(next, 'hook'), 0o755)
  fs.writeFileSync(path.join(next, 'hooks.json'), bridgeHooks(dir, source))
  fs.mkdirSync(path.dirname(dir), { recursive: true })
  fs.rmSync(dir, { recursive: true, force: true })
  fs.renameSync(next, dir)
}

export function uninstallBridge(dir = bridgeDir(), dryRun = false): { label: string; path: string }[] {
  const found = fs.existsSync(dir) ? [{ label: 'BitFrost bridge plugin in Antigravity', path: dir }] : []
  if (!dryRun) fs.rmSync(dir, { recursive: true, force: true })
  return found
}

export function bridgeLoaded(bin: string, dir = bridgeDir(), source = BRIDGE_SOURCE, prefix: string[] = []): Promise<boolean> {
  if (!bridgeCurrent(dir, source)) return Promise.resolve(false)
  return new Promise((resolve) => {
    execFile(bin, [...prefix, 'plugin', 'list', '--json'], { timeout: 20_000, maxBuffer: 1 << 20 }, (err, stdout) => {
      if (err) return resolve(false)
      try {
        const real = (p: string) => { try { return fs.realpathSync(p) } catch { return path.resolve(p) } }
        resolve((JSON.parse(String(stdout)) as Json[]).some((p) => p?.name === PLUGIN_NAME && p.enabled !== false && real(String(p.path ?? '')) === real(dir) && (p.hooks ?? []).includes(PLUGIN_NAME)))
      } catch {
        resolve(false)
      }
    })
  })
}

export function resolveAgy(env: ProviderEnv, fallback = path.join(os.homedir(), '.local', 'bin', 'agy')): string | null {
  const chosen = process.env.BITFROST_AGY_BIN ?? env.config?.bin ?? env.resolveBinary('agy')
  if (chosen) return chosen
  try {
    fs.accessSync(fallback, fs.constants.X_OK)
    return fallback
  } catch {
    return null
  }
}

export const agyProvider: ProviderFactory = {
  id: 'agy',
  displayName: 'Antigravity',
  vendor: 'Google',
  firstClass: true,
  optIn: true,
  detect: (env) => resolveAgy(env),
  create(env) {
    const bin = resolveAgy(env)
    if (!bin) return null
    // The user turned Antigravity on, so keep the bridge copy current.
    try { if (!bridgeCurrent()) installBridge() } catch (e) { env.log(`agy: could not install the bridge plugin: ${(e as Error).message}`) }
    return new AgyProvider({ bin, log: env.log, record: env.recorder('agy'), runDir: env.runDir, socket: env.socket, bridgeLoaded: () => bridgeLoaded(bin) })
  },
  setup() {
    installBridge()
    console.log(`Installed the BitFrost bridge plugin in ${bridgeDir()}`)
  },
  uninstall: (dryRun = false) => uninstallBridge(bridgeDir(), dryRun),
}
