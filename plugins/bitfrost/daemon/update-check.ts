// Copyright (C) 2026 Nick Germaine
// SPDX-License-Identifier: GPL-3.0-only
//
// BitFrost is free software: you can share and change it under the GNU General
// Public License, version 3 only. It comes with no warranty. See LICENSE.

import fs from 'node:fs/promises'
import { checkRelease, releaseStatus } from './update.ts'

export const FIRST_CHECK_MS = 3000
export const CHECK_MS = 30 * 60_000
export const RETRY_MS = 10 * 60_000

type Schedule = (run: () => Promise<void>, delay: number) => () => void
const unrefTimeout: Schedule = (run, delay) => {
  const timer = setTimeout(() => void run(), delay).unref()
  return () => clearTimeout(timer)
}

export function startUpdateCheck({ file, enabled, latest, now = Date.now, schedule = unrefTimeout }: {
  file: string
  enabled: () => boolean
  latest?: () => Promise<string>
  now?: () => number
  schedule?: Schedule
}) {
  let status: ReturnType<typeof releaseStatus> & { checkedAt: number | null } = { ...releaseStatus(null), checkedAt: null }
  let stopped = false
  let checkAgainSoon = false
  let cancel: (() => void) | undefined
  const arm = (delay: number) => {
    cancel?.()
    cancel = schedule(tick, delay)
  }

  const tick = async () => {
    cancel = undefined
    if (stopped) return
    const active = enabled()
    checkAgainSoon = false
    if (!active) {
      arm(FIRST_CHECK_MS)
      return
    }
    const result = await checkRelease(latest)
    if (stopped) return
    const checkedAt = now()
    status = result.error === null ? { ...result, checkedAt } : { ...status, checkedAt, error: result.error }
    if (result.latest !== null) {
      const temp = `${file}.${process.pid}.tmp`
      let saved = false
      try {
        await fs.writeFile(temp, JSON.stringify({ checkedAt, latest: result.latest }), { mode: 0o600 })
        if (!stopped) {
          await fs.rename(temp, file)
          saved = true
        }
      } catch {}
      if (!saved) await fs.rm(temp, { force: true }).catch(() => {})
    }
    if (!stopped) {
      const interval = result.error === null ? CHECK_MS : RETRY_MS
      arm(checkAgainSoon ? FIRST_CHECK_MS : Math.max(0, checkedAt + interval - now()))
    }
  }

  const startedAt = now()
  void (async () => {
    let due = startedAt + FIRST_CHECK_MS
    try {
      const cache = JSON.parse(await fs.readFile(file, 'utf8'))
      if (stopped) return
      const age = now() - cache?.checkedAt
      if (Number.isFinite(cache?.checkedAt) && age >= 0 && age < CHECK_MS && typeof cache.latest === 'string' && /^\d+(\.\d+)*$/.test(cache.latest)) {
        status = { ...releaseStatus(cache.latest), checkedAt: cache.checkedAt }
        due = cache.checkedAt + CHECK_MS
      }
    } catch {}
    if (!stopped) {
      const active = enabled()
      arm(active && !checkAgainSoon ? Math.max(0, due - now()) : FIRST_CHECK_MS)
    }
  })()

  return {
    status: () => status,
    checkSoon: () => {
      if (stopped) return
      if (cancel) arm(FIRST_CHECK_MS)
      else checkAgainSoon = true
    },
    stop: () => {
      stopped = true
      cancel?.()
      cancel = undefined
    },
  }
}
