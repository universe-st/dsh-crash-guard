#!/usr/bin/env node
/**
 * POSIX watchdog smoke test.
 *
 * Runs the real watchdog.mjs against a fake app and a synthetic crash report,
 * then asserts the whole contract: detection, archive, journal, resume marker,
 * kill, relaunch, exit. It exercises the macOS/Linux code path end to end
 * without touching the real DSH app.
 *
 *   node test/watchdog-smoke.mjs [--keep]
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const WATCHDOG = join(HERE, '..', 'watchdog.mjs')
const KEEP = process.argv.includes('--keep')
const SESSION_ID = 'session-smoke-0001'

const failures = []
const checks = []
function check(name, condition, detail = '') {
  checks.push({ name, ok: condition === true, detail })
  if (condition !== true) failures.push(`${name}${detail === '' ? '' : ` — ${detail}`}`)
  process.stdout.write(`${condition === true ? 'ok  ' : 'FAIL'} ${name}${detail === '' ? '' : ` — ${detail}`}\n`)
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

function readJson(file, fallback = null) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

async function waitFor(what, predicate, timeoutMs = 20000, stepMs = 200) {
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

// --------------------------------------------------------------------- fixture

const root = mkdtempSync(join(tmpdir(), 'crash-guard-smoke-'))
const stateDir = join(root, 'state')
const logsDir = join(root, 'logs')
const recordsDir = join(stateDir, 'records')
mkdirSync(stateDir, { recursive: true })
mkdirSync(logsDir, { recursive: true })
mkdirSync(recordsDir, { recursive: true })

const appScript = join(root, 'fake-app.sh')
const appMarker = join(root, 'app-launches.txt')
writeFileSync(appScript, `#!/bin/sh\necho "launched $(date +%s)" >> '${appMarker}'\nsleep 600\n`, 'utf8')

const child = spawn('/bin/sh', [appScript], { stdio: 'ignore', detached: true })
child.unref()
const shellPid = child.pid
await waitFor('fake app start', () => existsSync(appMarker))

const nowIso = new Date().toISOString()
writeFileSync(join(stateDir, 'active.json'), JSON.stringify({
  bootAt: nowIso,
  hostPid: process.pid,
  sessions: [
    { sessionId: SESSION_ID, running: true, cwd: '/tmp/project', lastAt: Date.now(), lastUserText: 'run the tests', lastAssistantText: '' },
    { sessionId: 'session-idle-0002', running: false, cwd: '/tmp/other', lastAt: Date.now() - 5000, lastUserText: '', lastAssistantText: '' },
  ],
  activeSessionId: SESSION_ID,
}, null, 2), 'utf8')
writeFileSync(join(stateDir, 'session-snapshot.json'), JSON.stringify({
  sessionId: SESSION_ID,
  kind: 'user',
  text: 'run the tests',
  at: nowIso,
  cwd: '/tmp/project',
}, null, 2), 'utf8')

const bootAtUtc = new Date().toISOString()
const payload = {
  stateDir,
  logsDir,
  shellPid,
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
  startupWindowSeconds: 60,
  maxStartupCrashes: 3,
  autoRestart: true,
  strictCrashLogOnly: false,
  keepRecords: 50,
  resumeMaxSessions: 3,
  continuePrompt: 'Continue after crash. Record: {recordDir} Error: {error}',
  continuePromptManual: 'Continue after a manual restart.',
  launcher: 'spawn',
  crashLogGraceMs: 8000,
  logsDirCandidates: [],
  watchdogScript: WATCHDOG,
}
const payloadPath = join(stateDir, 'watchdog-payload.json')
writeFileSync(payloadPath, JSON.stringify(payload, null, 2), 'utf8')

const watchdog = spawn(process.execPath, [WATCHDOG, '--payload', payloadPath], {
  detached: true,
  stdio: 'ignore',
  cwd: stateDir,
})
watchdog.unref()
const watchdogPid = watchdog.pid

try {
  await waitFor('watchdog heartbeat', () => {
    const hb = readJson(join(stateDir, 'watchdog.json'), null)
    return hb !== null && hb.pid === watchdogPid && hb.state === 'running' ? hb : null
  }, 10000, 100)
  check('watchdog boots and writes a heart beat', true)

  // A crash report exactly like the desktop shell writes one.
  const crashName = 'crash-2026-11-28T02-00-00-000Z-renderer.log'
  const crashText = [
    'time: 2026-11-28T02:00:00.000Z',
    'source: renderer',
    'phase: running',
    'app: DSH Desktop 0.2.3-alpha.2',
    'platform: darwin arm64',
    'electron: 41.0.0',
    'node: 22.20.0',
    'locale: zh-CN',
    `shell pid: ${shellPid}`,
    '',
    '--- error ---',
    'Error: Render process gone (reason: crashed, exitCode: 139)',
    '',
  ].join('\n')
  writeFileSync(join(logsDir, crashName), crashText, 'utf8')

  const meta = await waitFor('crash record with restart result', () => {
    const id = crashName.replace(/\.log$/u, '')
    const candidate = readJson(join(recordsDir, id, 'meta.json'), null)
    return candidate !== null && candidate.restart?.attempted === true && candidate.restart?.relaunched === true ? candidate : null
  }, 25000, 250)

  const recordId = crashName.replace(/\.log$/u, '')
  const recordDir = join(recordsDir, recordId)
  check('crash report detected and archived', existsSync(join(recordDir, 'crash.log')))
  check('meta records the crash source', meta.source === 'renderer', `source=${meta.source}`)
  check('meta records the error line', /Render process gone/u.test(String(meta.error)), String(meta.error))
  check('meta keeps the running session', Array.isArray(meta.resume?.sessions) && meta.resume.sessions.includes(SESSION_ID), JSON.stringify(meta.resume))
  check('record has README.txt', existsSync(join(recordDir, 'README.txt')))
  check('record has system-events.txt', existsSync(join(recordDir, 'system-events.txt')))
  check('record has session-excerpt.json', existsSync(join(recordDir, 'session-excerpt.json')))

  const resume = readJson(join(stateDir, 'resume.json'), null)
  check('resume marker written', resume !== null && Array.isArray(resume.sessions) && resume.sessions.length === 1, JSON.stringify(resume?.sessions))
  check('resume marker targets the running session', resume?.sessions?.[0]?.sessionId === SESSION_ID)
  check('resume prompt is rendered', String(resume?.sessions?.[0]?.prompt ?? '').includes(recordDir))

  const journal = readFileSync(join(stateDir, 'crashes.jsonl'), 'utf8').trim().split('\n')
  check('crash journal has one entry', journal.length === 1, `${journal.length} lines`)

  // The old app must be dead and a new one must have been launched.
  await waitFor('old app dies', () => pidAlive(shellPid) === false, 15000)
  check('old app process killed', pidAlive(shellPid) === false)
  let launches = []
  try {
    await waitFor('relaunched app starts', () => {
      launches = readFileSync(appMarker, 'utf8').trim().split('\n').filter((line) => line !== '')
      return launches.length >= 2
    }, 8000, 100)
  } catch {
    launches = readFileSync(appMarker, 'utf8').trim().split('\n').filter((line) => line !== '')
  }
  check('app relaunched once', launches.length === 2, `${launches.length} launch(es)`)

  const hb = readJson(join(stateDir, 'watchdog.json'), null)
  check('heart beat reports restarted', hb?.state === 'restarted', String(hb?.state))
  check('new pid recorded', Number.isInteger(meta.restart?.newPid) && meta.restart.newPid > 0, String(meta.restart?.newPid))

  await waitFor('watchdog exits after restart', () => pidAlive(watchdogPid) === false, 15000)
  check('watchdog exits after a successful restart', pidAlive(watchdogPid) === false)

  const logText = readFileSync(join(stateDir, 'watchdog.log'), 'utf8')
  check('watchdog log records the kill', /kill tree result: true/u.test(logText))
} catch (error) {
  failures.push(String(error?.message ?? error))
  process.stdout.write(`FAIL ${String(error?.message ?? error)}\n`)
} finally {
  try {
    process.kill(-Number(watchdogPid), 'SIGKILL')
  } catch {
    /* already gone */
  }
  try {
    process.kill(shellPid, 'SIGKILL')
  } catch {
    /* already gone */
  }
  // The relaunched fake app is a fresh pid; find it by command line.
  try {
    const ps = spawn('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' })
    let out = ''
    ps.stdout.on('data', (chunk) => { out += chunk })
    await new Promise((resolve) => ps.on('close', resolve))
    for (const line of out.split('\n')) {
      if (line.includes(appScript)) {
        const pid = Number(line.trim().split(/\s+/u)[0])
        if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
          try {
            process.kill(pid, 'SIGKILL')
          } catch {
            /* gone */
          }
        }
      }
    }
  } catch {
    /* best effort */
  }
  if (KEEP) {
    process.stdout.write(`\nfixture kept: ${root}\n`)
  } else {
    try {
      rmSync(root, { recursive: true, force: true })
    } catch {
      /* best effort */
    }
  }
}

process.stdout.write(`\n${checks.filter((c) => c.ok).length}/${checks.length} checks passed\n`)
if (failures.length > 0) {
  process.stdout.write(`failures:\n- ${failures.join('\n- ')}\n`)
  process.exit(1)
}
void readdirSync
