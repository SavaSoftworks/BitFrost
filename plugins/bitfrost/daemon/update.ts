// Copyright (C) 2026 Nick Germaine
// SPDX-License-Identifier: GPL-3.0-only
//
// BitFrost is free software: you can share and change it under the GNU General
// Public License, version 3 only. It comes with no warranty. See LICENSE.

// bitfrost update: runs the newest release's installer when that release is newer.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { VERSION, newer } from './version.ts'
export { newer } from './version.ts'
import { done, fail, step, task } from './ui.ts'

const REPO = process.env.BITFROST_REPO || 'SavaSoftworks/BitFrost'
export const RELEASES = `https://github.com/${REPO}`
export const localTarball = () => process.env.BITFROST_UPDATE_FROM || null
export const localVersion = (file: string) => path.basename(file).match(/^bitfrost-(\d+(?:\.\d+)*)\.tar\.gz$/)?.[1] ?? null
// A stalled network must not hang an update; GitHub answers well within this.
export const FETCH_MS = 20_000

// GitHub redirects /releases/latest to the newest tag. No API call, so no rate limit.
export async function latestVersion(base: string): Promise<string> {
  const r = await fetch(`${base}/releases/latest`, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(FETCH_MS) })
  const v = (r.headers.get('location') ?? '').split('/').pop()!.replace(/^v/, '')
  if (!/^\d+(\.\d+)*$/.test(v)) throw new Error(r.status === 404 ? 'no such repository' : 'no release yet')
  return v
}

const currentVersion = () => process.env.BITFROST_PRETEND_VERSION || VERSION

export function releaseStatus(latest: string | null, error: string | null = null, current = currentVersion()) {
  return { current, latest, available: latest !== null && newer(latest, current), error }
}

export async function checkRelease(latest = () => latestVersion(process.env.BITFROST_RELEASES_URL || RELEASES)) {
  const current = currentVersion()
  try {
    const local = localTarball()
    const fromFile = local ? localVersion(local) : null
    if (local && !fromFile) throw new Error(`BITFROST_UPDATE_FROM must name a bitfrost-<version>.tar.gz: ${local}`)
    return releaseStatus(fromFile ?? await latest(), null, current)
  } catch (e) {
    return releaseStatus(null, (e as Error).message, current)
  }
}

export async function update(base = RELEASES, current = VERSION): Promise<number> {
  step('Checking for updates')
  let latest: string
  try {
    latest = await task('Latest release', `asking ${new URL(base).host}`, () => latestVersion(base))
  } catch (e) {
    fail('update', `can't find the latest release at ${base}: ${(e as Error).message}`)
    return 1
  }
  if (!newer(latest, current)) {
    done('Latest release', latest === current ? latest : `${latest} (you have ${current}, which is newer)`)
    console.log()
    step(`BitFrost ${current} is up to date.`)
    return 0
  }
  done('Latest release', `${latest} (you have ${current})`)
  const url = `${base}/releases/download/v${latest}/install.sh`
  let script: string
  try {
    script = await task('Installer', `downloading install.sh from v${latest}`, async () => {
      const r = await fetch(url, { signal: AbortSignal.timeout(FETCH_MS) })
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      return r.text()
    })
  } catch (e) {
    fail('update', `can't download ${url}: ${(e as Error).message}`)
    return 1
  }
  done('Installer', `install.sh from v${latest}`)
  console.log()
  // The release's own installer does the rest and prints its own steps.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bitfrost-update-'))
  try {
    const file = path.join(dir, 'install.sh')
    fs.writeFileSync(file, script)
    return spawnSync('sh', [file, '--version', latest], { stdio: 'inherit' }).status ?? 1
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
