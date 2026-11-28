#!/usr/bin/env node
/**
 * POSIX watchdog crash-loop guard test.
 *
 * Two startup crashes are already in the journal; a third one must stop the
 * watchdog from restarting the app and leave it in the `gave-up` state.
 *
 *   node test/watchdog-loop-guard.mjs [--keep]
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const WATCHDOG = join(HERE, '..', 'watchdog.mjs')
const KEEP = process.argv.includes('--keep')

const failures = []
let checks = 0
function check(name, condition, detail = '') {
  checks += 1
  const ok = condition === true
  if (!ok) failures.push(`${name}${detail === '' ? '' : ` — ${detail}`}`)
  process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail === '' ? '' : ` — ${detail}`}\n`)
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })
const readJson = (file, fallback = null) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

async function waitFor(what, predicate, timeoutMs = 20000, stepMs = 150) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    let value = null
    try {
      value = predicate()
    } catch {
      value = null
    }
    if (value !== null && value !== undefined && value !== false) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(stepMs)
  }
}

const pidAlive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const root = mkdtempSync(join(tmpdir(), 'crash-guard-loop-'))
const stateDir = join(root, 'state')
const logsDir = join(root, 'logs')
const recordsDir = join(stateDir, 'records')
for (const dir of [stateDir, logsDir, recordsDir]) mkdirSync(dir, { recursive: true })

const appScript = join(root, 'fake-app.sh')
const appMarker = join(root, 'app-launches.txt')
writeFileSync(appScript, `#!/bin/sh\necho "launched $(date +%s)" >> '${appMarker}'\nsleep 600\n`, 'utf8')

// Two startup crashes already happened; this boot is the third.
const journalLines = [
  { at: '2026-11-28T00:00:00.000Z', bootAt: '2026-11-28T00:00:00.000Z', startupCrash: true, uptimeMs: 1200, source: 'renderer', recordId: 'seed-1' },
  { at: '2026-11-28T00:01:00.000Z', bootAt: '2026-11-28T00:01:00.000Z', startupCrash: true, uptimeMs: 900, source: 'renderer', recordId: 'seed-2' },
]
writeFileSync(join(stateDir, 'crashes.jsonl'), `${journalLines.map((entry) => JSON.stringify(entry)).join('\n')}\n`, 'utf8')

writeFileSync(join(stateDir, 'active.json'), JSON.stringify({
  bootAt: new Date().toISOString(),
  hostPid: process.pid,
  sessions: [{ sessionId: 'session-loop-0001', running: true, cwd: '/tmp', lastAt: Date.now() }],
  activeSessionId: 'session-loop-0001',
}, null, 2), 'utf8')

const app = spawn('/bin/sh', [appScript], { stdio: 'ignore', detached: true })
app.unref()
await waitFor('fake app start', () => existsSync(appMarker))

const bootAtUtc = new Date().toISOString()
const payloadPath = join(stateDir, 'watchdog-payload.json')
writeFileSync(payloadPath, JSON.stringify({
  stateDir,
  logsDir,
  shellPid: app.pid,
  hostPid: process.pid,
  hostElevated: false,
  appExe: '/bin/sh',
  appArgs: appScript,
  appDir: root,
  appBundle: '',
  platform: process.platform,
  bootAtUtc,
  watermarkUtc: bootAtUtc,
  pollIntervalMs: 250,
  restartDelayMs: 250,
  startupWindowSeconds: 3600,
  maxStartupCrashes: 3,
  autoRestart: true,
  strictCrashLogOnly: false,
  keepRecords: 50,
  resumeMaxSessions: 3,
  continuePrompt: 'Continue after crash: {recordDir}',
  continuePromptManual: 'Continue.',
  launcher: 'spawn',
  crashLogGraceMs: 8000,
  logsDirCandidates: [],
}, null, 2), 'utf8')

const watchdog = spawn(process.execPath, [WATCHDOG, '--payload', payloadPath], { detached: true, stdio: 'ignore', cwd: stateDir })
watchdog.unref()
const watchdogPid = watchdog.pid

try {
  await waitFor('watchdog heartbeat', () => readJson(join(stateDir, 'watchdog.json'), null)?.state === 'running', 10000, 100)
  const crashName = 'crash-2026-11-28T03-00-00-000Z-renderer.log'
  writeFileSync(join(logsDir, crashName), ['time: 2026-11-28T03:00:00.000Z', 'source: renderer', 'phase: startup', 'app: DSH Desktop', 'platform: darwin arm64', '', '--- error ---', 'Error: boom', ''].join('\n'), 'utf8')

  const record = await waitFor('record marked gave-up', () => {
    const meta = readJson(join(recordsDir, crashName.replace(/\.log$/u, ''), 'meta.json'), null)
    return meta !== null && meta.restart?.reason === 'gave-up' ? meta : null
  }, 20000)

  check('third startup crash is recorded', record.startupCrash === true)
  check('restart is refused', record.restart.reason === 'gave-up', String(record.restart.reason))
  check('no relaunch happened', record.restart.relaunched === false)
  const launches = readFileSync(appMarker, 'utf8').trim().split('\n').filter((line) => line !== '')
  check('app was not relaunched', launches.length === 1, `${launches.length} launch(es)`)
  const hb = await waitFor('gave-up heartbeat', () => {
    const value = readJson(join(stateDir, 'watchdog.json'), null)
    return value?.state === 'gave-up' ? value : null
  }, 5000)
  check('heart beat reports gave-up', hb.state === 'gave-up')
  check('watchdog keeps running', pidAlive(watchdogPid) === true)
  check('app stays alive for the user', pidAlive(app.pid) === true)
} catch (error) {
  failures.push(String(error?.message ?? error))
  process.stdout.write(`FAIL ${String(error?.message ?? error)}\n`)
} finally {
  try {
    process.kill(watchdogPid, 'SIGKILL')
  } catch {
    /* gone */
  }
  try {
    process.kill(app.pid, 'SIGKILL')
  } catch {
    /* gone */
  }
  if (KEEP) process.stdout.write(`\nfixture kept: ${root}\n`)
  else {
    try {
      rmSync(root, { recursive: true, force: true })
    } catch {
      /* best effort */
    }
  }
}

process.stdout.write(`\n${checks - failures.length}/${checks} checks passed\n`)
if (failures.length > 0) {
  process.stdout.write(`failures:\n- ${failures.join('\n- ')}\n`)
  process.exit(1)
}
