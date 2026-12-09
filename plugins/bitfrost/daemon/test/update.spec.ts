// Copyright (C) 2026 Nick Germaine
// SPDX-License-Identifier: GPL-3.0-only
//
// BitFrost is free software: you can share and change it under the GNU General
// Public License, version 3 only. It comes with no warranty. See LICENSE.

// Tests for bitfrost update, against a local server that answers like GitHub.
import { after, test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { latestVersion, newer, update } from '../update.ts'
import { CHECK_MS, FIRST_CHECK_MS, RETRY_MS, startUpdateCheck } from '../update-check.ts'
import { VERSION } from '../version.ts'

const HOUR = 60 * 60_000
const AGE = 10 * 60_000
const NOW = 1_800_000_000_000
const current = process.env.BITFROST_PRETEND_VERSION || VERSION

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bitfrost-update-test-'))
const ran = path.join(dir, 'ran')
// Repos and their latest tag. /broken has a release but no installer in it.
const repos: Record<string, string | null> = { '/with': 'v0.9.1', '/without': null, '/broken': 'v0.9.2' }
const fetched: string[] = []

const server = http.createServer((req, res) => {
  fetched.push(`${req.method} ${req.url}`)
  const [, repo, ...rest] = req.url!.split('/')
  const tag = repos[`/${repo}`]
  if (tag === undefined) return res.writeHead(404).end()
  if (rest.join('/') === 'releases/latest') {
    return res.writeHead(302, { location: tag ? `https://github.com/o/r/releases/tag/${tag}` : 'https://github.com/o/r/releases' }).end()
  }
  if (tag && repo !== 'broken' && rest.join('/') === `releases/download/${tag}/install.sh`) {
    return res.writeHead(200).end(`echo "$@" > '${ran}'\n`)
  }
  res.writeHead(404).end()
})
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

after(() => {
  server.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

test('versions compare by number, not by text', () => {
  assert.ok(newer('0.10.0', '0.9.9'))
  assert.ok(newer('1.0', '0.99.99'))
  assert.ok(newer('0.8.3.1', '0.8.3'))
  assert.ok(!newer('0.8.3', '0.8.3'))
  assert.ok(!newer('0.8.3', '0.8.3.0'))
  assert.ok(!newer('0.8.2', '0.8.3'))
})

test('the latest version comes from the redirect, not the API', async () => {
  assert.strictEqual(await latestVersion(`${base}/with`), '0.9.1')
  await assert.rejects(latestVersion(`${base}/without`), /no release yet/)
  await assert.rejects(latestVersion(`${base}/missing`), /no such repository/)
})

test('an up to date install downloads nothing', async () => {
  fetched.length = 0
  assert.strictEqual(await update(`${base}/with`, '0.9.1'), 0)
  assert.strictEqual(await update(`${base}/with`, '1.0.0'), 0)
  assert.deepStrictEqual(fetched, ['HEAD /with/releases/latest', 'HEAD /with/releases/latest'])
  assert.ok(!fs.existsSync(ran))
})

test('a newer release runs its own installer for that version', async () => {
  assert.strictEqual(await update(`${base}/with`, '0.8.3'), 0)
  assert.strictEqual(fs.readFileSync(ran, 'utf8').trim(), '--version 0.9.1')
  fs.rmSync(ran)
})

test('no release, or a release without an installer, fails without running anything', async () => {
  assert.strictEqual(await update(`${base}/without`, '0.8.3'), 1)
  assert.strictEqual(await update(`${base}/broken`, '0.8.3'), 1)
  assert.ok(!fs.existsSync(ran))
})

function fakeCheck(t: TestContext, opts: Omit<Parameters<typeof startUpdateCheck>[0], 'now' | 'schedule'>) {
  let now = NOW
  let ready = Promise.withResolvers<void>()
  let timer: { run: () => Promise<void>; delay: number } | null = null
  const check = startUpdateCheck({ ...opts, now: () => now, schedule: (run, delay) => {
    const entry = { run, delay }
    timer = entry
    ready.resolve()
    return () => { if (timer === entry) timer = null }
  } })
  t.after(check.stop)
  return {
    ...check,
    delay: async () => { await ready.promise; return timer?.delay },
    pendingDelay: () => timer?.delay,
    advance: async () => {
      await ready.promise
      assert.ok(timer)
      const { run, delay } = timer
      timer = null
      ready = Promise.withResolvers<void>()
      now += delay
      await run()
    },
  }
}

test('background checks reuse the cache and wait until it expires', async (t) => {
  const file = path.join(dir, 'fresh.json')
  fs.writeFileSync(file, JSON.stringify({ checkedAt: NOW - AGE, latest: '9.0.1' }))
  fetched.length = 0
  const check = fakeCheck(t, { file, enabled: () => true, latest: () => latestVersion(`${base}/with`) })
  assert.equal(await check.delay(), CHECK_MS - AGE)
  assert.deepEqual(check.status(), { current, latest: '9.0.1', available: newer('9.0.1', current), checkedAt: NOW - AGE, error: null })
  assert.deepEqual(fetched, [])
  await check.advance()
  assert.deepEqual(fetched, ['HEAD /with/releases/latest'])
  assert.equal(await check.delay(), CHECK_MS)
})

test('a failed check retains the known release and retries soon', async (t) => {
  const file = path.join(dir, 'retried.json')
  const known = { checkedAt: NOW - CHECK_MS + RETRY_MS, latest: '9.0.1' }
  fs.writeFileSync(file, JSON.stringify(known))
  let repo = 'without'
  fetched.length = 0
  const check = fakeCheck(t, { file, enabled: () => true, latest: () => latestVersion(`${base}/${repo}`) })
  assert.equal(await check.delay(), RETRY_MS)
  await check.advance()
  assert.deepEqual(check.status(), { current, checkedAt: NOW + RETRY_MS, latest: known.latest, available: newer(known.latest, current), error: 'no release yet' })
  assert.equal(await check.delay(), RETRY_MS)
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), known)
  repo = 'with'
  await check.advance()
  assert.equal(check.status().error, null)
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { checkedAt: NOW + 2 * RETRY_MS, latest: '0.9.1' })
  assert.equal(await check.delay(), CHECK_MS)
  assert.deepEqual(fetched, ['HEAD /without/releases/latest', 'HEAD /with/releases/latest'])
  check.stop()
  assert.equal(await check.delay(), undefined)
})

test('background checks read the setting when due and skip the fetch while disabled', async (t) => {
  const file = path.join(dir, 'skipped.json')
  fs.writeFileSync(file, JSON.stringify({ checkedAt: NOW - AGE, latest: '9.0.1' }))
  let enabled = true
  fetched.length = 0
  const check = fakeCheck(t, { file, enabled: () => enabled, latest: () => latestVersion(`${base}/with`) })
  assert.equal(await check.delay(), CHECK_MS - AGE)
  enabled = false
  check.checkSoon()
  assert.equal(await check.delay(), FIRST_CHECK_MS)
  await check.advance()
  assert.equal(check.status().checkedAt, NOW - AGE)
  assert.deepEqual(fetched, [])
  assert.equal(await check.delay(), FIRST_CHECK_MS)
  enabled = true
  check.checkSoon()
  await check.advance()
  assert.deepEqual(fetched, ['HEAD /with/releases/latest'])
})

test('a cache dated in the future does not delay the first check', async (t) => {
  const file = path.join(dir, 'future.json')
  fs.writeFileSync(file, JSON.stringify({ checkedAt: NOW + HOUR, latest: '9.0.1' }))
  fetched.length = 0
  const check = fakeCheck(t, { file, enabled: () => true, latest: () => latestVersion(`${base}/with`) })
  assert.equal(await check.delay(), FIRST_CHECK_MS)
  assert.deepEqual(check.status(), { current, checkedAt: null, latest: null, available: false, error: null })
  await check.advance()
  assert.deepEqual(fetched, ['HEAD /with/releases/latest'])
  assert.equal(check.status().latest, '0.9.1')
})

test('stopping an in-flight check leaves the cache and timer untouched', async (t) => {
  const file = path.join(dir, 'stopped.json')
  const started = Promise.withResolvers<void>()
  const reply = Promise.withResolvers<string>()
  const check = fakeCheck(t, { file, enabled: () => true, latest: () => {
    started.resolve()
    return reply.promise
  } })
  const job = check.advance()
  await started.promise
  check.stop()
  reply.resolve('9.0.1')
  await job
  assert.equal(check.pendingDelay(), undefined)
  assert.equal(check.status().checkedAt, null)
  assert.ok(!fs.existsSync(file))
  assert.ok(!fs.existsSync(`${file}.${process.pid}.tmp`))
})
