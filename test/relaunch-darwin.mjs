#!/usr/bin/env node
/**
 * macOS relaunch test.
 *
 * The macOS path must relaunch the app through LaunchServices (`open -a`) and
 * only report success when a real app process is running again — the watchdog
 * itself shares the app's Electron binary, so naive matching counts the
 * watchdog as "the app came back".
 *
 * A throwaway .app bundle stands in for DSH Desktop: same bundle layout, same
 * launch mechanism, no risk to the real app.
 *
 *   node test/relaunch-darwin.mjs [--keep]
 */

import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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

/** Every process whose command line points into the bundle. */
function processesUnder(bundlePath) {
  const out = []
  try {
    const ps = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' })
    for (const line of ps.split('\n')) {
      if (!line.includes(bundlePath)) continue
      const match = /^\s*(\d+)\s/.exec(line)
      if (match !== null) out.push(Number(match[1]))
    }
  } catch {
    /* best effort */
  }
  return out
}

if (process.platform !== 'darwin') {
  process.stdout.write('skip: this test only runs on macOS\n')
  process.exit(0)
}

const root = mkdtempSync(join(tmpdir(), 'crash-guard-relaunch-'))
// A private Application Support root keeps the test away from the real app's
// single-instance lock.
const supportBase = join(root, 'support')
const userData = join(supportBase, '@deepseek-ai', 'dsh-fake')
mkdirSync(userData, { recursive: true })
const socketTarget = join(root, 'fake-singleton-socket')
writeFileSync(socketTarget, '', 'utf8')
symlinkSync('thishost-999999', join(userData, 'SingletonLock'))
symlinkSync(socketTarget, join(userData, 'SingletonSocket'))
const stateDir = join(root, 'state')
const logsDir = join(root, 'logs')
const recordsDir = join(stateDir, 'records')
for (const dir of [stateDir, logsDir, recordsDir]) mkdirSync(dir, { recursive: true })

// A minimal but real .app bundle, so `open -a` treats it as an application.
const bundle = join(root, 'FakeGuard.app')
const macos = join(bundle, 'Contents', 'MacOS')
mkdirSync(macos, { recursive: true })
writeFileSync(join(bundle, 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>guardmain</string>
<key>CFBundleIdentifier</key><string>dev.dsh.test.fakeguard</string>
<key>CFBundleName</key><string>FakeGuard</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>LSUIElement</key><true/>
</dict></plist>
`, 'utf8')
const exe = join(macos, 'guardmain')
const launchLog = join(root, 'launches.txt')
const envDir = join(root, 'envs')
mkdirSync(envDir, { recursive: true })
// The app records its environment so the test can prove the relaunch does not
// leak the watchdog's host-only variables (ELECTRON_RUN_AS_NODE would turn the
// relaunched DSH into a Node process that exits immediately).
writeFileSync(exe, `#!/bin/sh\necho "launched $(date +%s) $$" >> '${launchLog}'\nenv > '${envDir}/'$$'.env'\nsleep 300\n`, 'utf8')
chmodSync(exe, 0o755)

const first = spawn(exe, [], { stdio: 'ignore', detached: true })
first.unref()
await waitFor('stand-in app starts', () => existsSync(launchLog))
const shellPid = first.pid

writeFileSync(join(stateDir, 'active.json'), JSON.stringify({
  bootAt: new Date().toISOString(),
  hostPid: process.pid,
  sessions: [{ sessionId: 'session-relaunch-0001', running: true, cwd: root, lastAt: Date.now() }],
  activeSessionId: 'session-relaunch-0001',
}, null, 2), 'utf8')

const bootAtUtc = new Date().toISOString()
const payloadPath = join(stateDir, 'watchdog-payload.json')
writeFileSync(payloadPath, JSON.stringify({
  stateDir,
  logsDir,
  shellPid,
  hostPid: process.pid,
  hostElevated: false,
  appExe: exe,
  appArgs: '',
  appDir: dirname(exe),
  appBundle: bundle,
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
  continuePrompt: 'Continue: {recordDir}',
  continuePromptManual: 'Continue.',
  launcher: 'spawn',
  crashLogGraceMs: 8000,
  logsDirCandidates: [],
  appSupportDir: supportBase,
}, null, 2), 'utf8')

// Production spawns the watchdog exactly like this: on the app's Electron
// binary, with ELECTRON_RUN_AS_NODE=1 in its own environment.
const watchdog = spawn(process.execPath, [WATCHDOG, '--payload', payloadPath], {
  detached: true,
  stdio: 'ignore',
  cwd: stateDir,
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_SESSION_ID: 'test-host-session' },
})
watchdog.unref()
const watchdogPid = watchdog.pid

try {
  await waitFor('watchdog heartbeat', () => readJson(join(stateDir, 'watchdog.json'), null)?.state === 'running', 10000, 100)
  const crashName = 'crash-2026-11-28T05-00-00-000Z-renderer.log'
  writeFileSync(join(logsDir, crashName), ['time: 2026-11-28T05:00:00.000Z', 'source: renderer', 'phase: running', 'app: DSH Desktop', 'platform: darwin arm64', '', '--- error ---', 'Error: renderer gone', ''].join('\n'), 'utf8')

  const meta = await waitFor('restart outcome', () => {
    const value = readJson(join(recordsDir, crashName.replace(/\.log$/u, ''), 'meta.json'), null)
    return value !== null && value.restart?.attempted === true && value.restart?.relaunched === true ? value : null
  }, 45000)

  check('old app killed', pidAlive(shellPid) === false)
  check('relaunch reported', meta.restart.relaunched === true)
  check('relaunch used LaunchServices', meta.restart.method === 'open', String(meta.restart.method))
  check('relaunch pid is not the watchdog', meta.restart.newPid !== watchdogPid, `${meta.restart.newPid} vs ${watchdogPid}`)
  check('relaunch pid is alive', pidAlive(Number(meta.restart.newPid)) === true, String(meta.restart.newPid))

  const launches = readFileSync(launchLog, 'utf8').trim().split('\n').filter((line) => line !== '')
  check('app launched exactly twice', launches.length === 2, `${launches.length} launch(es)`)

  const appPids = processesUnder(bundle).filter((pid) => pid !== process.pid && pid !== watchdogPid)
  check('a real app process exists under the bundle', appPids.length >= 1, appPids.join(','))
  check('recorded pid is the running app', appPids.includes(Number(meta.restart.newPid)), `recorded=${meta.restart.newPid} actual=${appPids.join(',')}`)

  const resume = readJson(join(stateDir, 'resume.json'), null)
  check('resume marker written before relaunch', resume !== null && resume.sessions?.some((entry) => entry.sessionId === 'session-relaunch-0001'))

  const linkExists = (path) => {
    try {
      lstatSync(path)
      return true
    } catch {
      return false
    }
  }
  // Only the relaunched process matters; the first launch is the test harness's
  // own environment and legitimately carries whatever it was started with.
  const relaunchedEnvPath = join(envDir, `${meta.restart.newPid}.env`)
  const launchedEnv = existsSync(relaunchedEnvPath) ? readFileSync(relaunchedEnvPath, 'utf8') : ''
  check('relaunched app wrote its environment', launchedEnv !== '', relaunchedEnvPath)
  check('relaunch does not leak ELECTRON_RUN_AS_NODE', launchedEnv.includes('ELECTRON_RUN_AS_NODE=') === false)
  check('relaunch does not leak the host session id', launchedEnv.includes('DSH_SESSION_ID=') === false)
  check('relaunch does not leak the dead web url', launchedEnv.includes('DSH_WEB_URL=') === false)
  check('relaunch keeps the normal environment', launchedEnv.includes('HOME=') === true)

  check('stale instance lock removed before relaunch', linkExists(join(userData, 'SingletonLock')) === false)
  check('stale socket symlink removed too', linkExists(join(userData, 'SingletonSocket')) === false)
  const logText = readFileSync(join(stateDir, 'watchdog.log'), 'utf8')
  check('watchdog log explains the stale lock', /removed stale instance lock/u.test(logText))
} catch (error) {
  failures.push(String(error?.message ?? error))
  process.stdout.write(`FAIL ${String(error?.message ?? error)}\n`)
} finally {
  for (const pid of [watchdogPid, shellPid, ...processesUnder(bundle)]) {
    try {
      if (pid !== process.pid) process.kill(pid, 'SIGKILL')
    } catch {
      /* gone */
    }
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
