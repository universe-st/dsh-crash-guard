#!/usr/bin/env node
/**
 * dsh-crash-guard watchdog (macOS / Linux).
 *
 * The Windows watchdog is watchdog.ps1; this is its POSIX twin and speaks the
 * same protocol so the plugin half stays platform-neutral:
 *
 *   input    <stateDir>/watchdog-payload.json   one JSON payload, written by the plugin
 *   output   <stateDir>/watchdog.json           heart beat: pid / state / timestamps
 *   commands <stateDir>/stop                    stop the loop
 *            <stateDir>/restart-now.json        restart the app once, then exit
 *
 * Detached from the DSH process tree by the caller (setsid), so it is still
 * alive when the app it is watching dies. Every crash report becomes a record
 * directory, a journal entry and — when a session was mid-turn — a resume
 * marker the restarted plugin picks up.
 *
 * Plain Node ESM: no dependencies, runs on the runtime the app already ships.
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process'
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { freemem, homedir, totalmem } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { realpathSync } from 'node:fs'

// --------------------------------------------------------------------- arguments

function argValue(flag) {
  const index = process.argv.indexOf(flag)
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : ''
}

const PAYLOAD_PATH = argValue('--payload') || argValue('-Payload')
if (PAYLOAD_PATH === '') {
  process.stderr.write('watchdog: missing --payload <file>\n')
  process.exit(2)
}

// --------------------------------------------------------------------- utilities

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, Math.max(0, ms)) })

function readJson(file, fallback = null) {
  try {
    if (!existsSync(file)) return fallback
    const raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
    if (raw.trim() === '') return fallback
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

function writeJson(file, value) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}

function clampInt(value, fallback, min, max) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, Math.round(parsed)))
}

// --------------------------------------------------------------------- payload

const p = readJson(PAYLOAD_PATH, null)
if (p === null || typeof p !== 'object') {
  process.stderr.write(`watchdog: payload ${PAYLOAD_PATH} is not readable JSON\n`)
  process.exit(2)
}

const stateDir = String(p.stateDir ?? '')
const logsDir = String(p.logsDir ?? '')
const shellPid = Number(p.shellPid) || 0
const hostPid = Number(p.hostPid) || 0
const appExe = String(p.appExe ?? '')
const appArgs = String(p.appArgs ?? '')
const appDir = String(p.appDir ?? '')
const appBundle = String(p.appBundle ?? '')
const pollMs = clampInt(p.pollIntervalMs, 1500, 200, 30000)
const restartDelayMs = clampInt(p.restartDelayMs, 3000, 0, 60000)
const startupWindowMs = clampInt(p.startupWindowSeconds, 60, 5, 3600) * 1000
const maxStartupCrashes = clampInt(p.maxStartupCrashes, 3, 1, 10)
const autoRestart = p.autoRestart !== false
const keepRecords = clampInt(p.keepRecords, 50, 1, 500)
const resumeMaxSessions = clampInt(p.resumeMaxSessions, 3, 1, 10)
const continuePrompt = String(p.continuePrompt ?? '')
const continuePromptManual = String(p.continuePromptManual ?? '')
const bootAtUtc = String(p.bootAtUtc ?? '')
const launcher = String(p.launcher ?? 'spawn')
const crashLogGraceMs = clampInt(p.crashLogGraceMs, 10000, 0, 120000)
const logsDirCandidates = Array.isArray(p.logsDirCandidates) ? p.logsDirCandidates.map(String) : []

/**
 * Variables that describe *this host process*, not the app's own launch
 * environment. Passing them to a relaunched app changes its behaviour: the
 * Electron-as-node flag turns the app into a Node process that exits at once.
 */
const HOST_ONLY_ENV = [
  'ELECTRON_RUN_AS_NODE',
  'DSH_SHELL',
  'DSH_SESSION_ID',
  'DSH_WEB_URL',
  'DSH_CRASH_GUARD_DESKTOP_HOST',
]

const logPath = join(stateDir, 'watchdog.log')
const recordsDir = join(stateDir, 'records')
const startedAt = new Date()
const heartbeatPath = join(stateDir, 'watchdog.json')
let stateLabel = 'running'
const seen = new Set()
// A crash report is only ours when it was written after this boot.
let watermarkMs = startedAt.getTime()

// --------------------------------------------------------------------- logging

function log(message) {
  try {
    appendFileSync(logPath, `${new Date().toISOString()} [${process.pid}] ${message}\n`, 'utf8')
  } catch {
    /* logging must never break the loop */
  }
}

function heartbeat(state, extra) {
  const body = {
    pid: process.pid,
    launcher,
    startedAt: startedAt.toISOString(),
    heartbeatAt: new Date().toISOString(),
    bootAtUtc,
    shellPid,
    hostPid,
    state,
    ...(extra ?? {}),
  }
  writeJson(heartbeatPath, body)
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// --------------------------------------------------------------------- process table

/** One `ps` read of the whole table: pid, ppid, resident set, full command line. */
function processTable() {
  try {
    const out = execFileSync('ps', ['-axo', 'pid=,ppid=,rss=,command='], {
      encoding: 'utf8',
      timeout: 8000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const rows = []
    for (const line of out.split('\n')) {
      const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/.exec(line)
      if (match === null) continue
      rows.push({ pid: Number(match[1]), ppid: Number(match[2]), rssMB: Math.round(Number(match[3]) / 1024), command: match[4] })
    }
    return rows
  } catch {
    return []
  }
}

function memorySnapshot() {
  try {
    return {
      totalMB: Math.round(totalmem() / 1048576),
      freeMB: Math.round(freemem() / 1048576),
      freeIsCachedExcluded: true,
    }
  } catch (error) {
    return { error: String(error?.message ?? error) }
  }
}

function topProcesses() {
  return processTable()
    .sort((a, b) => b.rssMB - a.rssMB)
    .slice(0, 10)
    .map((row) => ({ name: basename(row.command.split(' ')[0] || row.command), path: row.command, pid: row.pid, wsMB: row.rssMB }))
}

/**
 * Does this process belong to the app we are guarding? The full command line is
 * compared, not the binary name: `node`, a shared runtime path, or the app's
 * own Electron binary in run-as-node mode (this watchdog) would otherwise match
 * unrelated processes — and the watchdog kills what this returns true for.
 */
const expectedCommand = `${appExe}${appArgs === '' ? '' : ` ${appArgs}`}`.trim()
// macOS resolves symlinked paths when launching (/var -> /private/var), so a
// process launched by `open` may report the resolved path.
const expectedCommands = (() => {
  const list = [expectedCommand]
  try {
    const resolvedExe = realpathSync(appExe)
    if (resolvedExe !== appExe) {
      const resolved = `${resolvedExe}${appArgs === '' ? '' : ` ${appArgs}`}`.trim()
      if (!list.includes(resolved)) list.push(resolved)
    }
  } catch {
    /* executable missing: keep the configured path */
  }
  return list
})()
function belongsToApp(row) {
  if (row.pid === process.pid || isSelfCommand(row.command)) return false
  for (const candidate of expectedCommands) {
    if (row.command === candidate) return true
    if (appArgs !== '' && row.command.startsWith(`${candidate} `)) return true
    // A script-launched app shows up as `<interpreter> <path>`; the app's own
    // Electron helpers and this watchdog put the executable first instead.
    if (row.command.includes(` ${candidate}`)) return true
  }
  if (appBundle !== '' && row.command.startsWith(`${appBundle}/`)) return true
  return false
}



/** This watchdog runs on the app's own Electron binary, so its command line
 * starts with the app path too: it must never be mistaken for the app. */
const SELF_SCRIPT = process.argv[1] ?? ''
function isSelfCommand(command) {
  return SELF_SCRIPT !== '' && String(command).includes(SELF_SCRIPT)
}

function descendants(rootPid, table) {
  const children = new Map()
  for (const row of table) {
    const list = children.get(row.ppid) ?? []
    list.push(row.pid)
    children.set(row.ppid, list)
  }
  const out = []
  const stack = [rootPid]
  const guard = new Set()
  while (stack.length > 0) {
    const pid = stack.pop()
    if (guard.has(pid)) continue
    guard.add(pid)
    for (const child of children.get(pid) ?? []) {
      out.push(child)
      stack.push(child)
    }
  }
  return out
}

function signalAll(pids, signal) {
  for (const pid of pids) {
    try {
      process.kill(pid, signal)
    } catch {
      /* already gone */
    }
  }
}

/**
 * Stop the app: the shell process, everything below it and every process that
 * runs out of the app bundle (Electron helpers reparent themselves).
 */
async function killAppTree() {
  const table = processTable()
  const targets = new Set()
  // Without a known shell pid there is nothing safe to kill: pid 0 means "every
  // process", and a wrong pid could take down the user's terminal or the
  // watchdog itself.
  if (shellPid > 1) {
    targets.add(shellPid)
    for (const pid of descendants(shellPid, table)) targets.add(pid)
  }
  for (const row of table) if (belongsToApp(row)) targets.add(row.pid)
  targets.delete(process.pid)
  targets.delete(process.ppid)
  for (const row of table) if (row.pid !== process.pid && isSelfCommand(row.command)) targets.delete(row.pid)
  log(`kill targets: ${[...targets].join(',') || '(none)'}`)
  signalAll(targets, 'SIGTERM')
  for (let i = 0; i < 15; i += 1) {
    await sleep(100)
    if (!pidAlive(shellPid)) break
  }
  const survivors = [...targets].filter((pid) => pidAlive(pid))
  if (survivors.length > 0) {
    log(`escalating to SIGKILL: ${survivors.join(',')}`)
    signalAll(survivors, 'SIGKILL')
    await sleep(400)
  }
  const ok = shellPid <= 0 || !pidAlive(shellPid)
  log(`kill tree result: ${ok}`)
  return ok
}

/**
 * Split an argument string into argv tokens, honouring quotes. The payload's
 * `appArgs` is everything after the executable, so the first token is an
 * argument too and must not be dropped.
 */
function parseArgList(commandLine) {
  const text = String(commandLine ?? '').trim()
  if (text === '') return []
  const args = []
  let current = ''
  let quote = ''
  for (const char of text) {
    if (quote !== '') {
      if (char === quote) quote = ''
      else current += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === ' ') {
      if (current !== '') {
        args.push(current)
        current = ''
      }
      continue
    }
    current += char
  }
  if (current !== '') args.push(current)
  return args
}

/** The app process, if it exists right now. Never returns this watchdog. */
function appRunning(exclude = []) {
  const skip = new Set([process.pid, ...exclude])
  return processTable().find((row) => !skip.has(row.pid) && belongsToApp(row))
}

/** Wait until an app process appears (or give up after `timeoutMs`). */
async function waitForApp(timeoutMs, exclude = []) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const hit = appRunning(exclude)
    if (hit !== undefined) return hit
    if (Date.now() >= deadline) return undefined
    await sleep(250)
  }
}

/**
 * Electron userData directories that hold a single-instance lock. macOS puts
 * them under ~/Library/Application Support/<app name>, and the app name for DSH
 * is scoped (`@deepseek-ai/dsh-desktop`), so scan one level deeper too.
 */
const appSupportBase = String(p.appSupportDir ?? '') || join(homedir(), 'Library', 'Application Support')
function userDataDirs() {
  const base = appSupportBase
  const out = []
  // Electron's lock is a symlink whose target is a host-pid *name*, not a real
  // file, so existsSync() (which follows the link) always says no. lstat sees it.
  const hasLock = (dir) => {
    try {
      lstatSync(join(dir, 'SingletonLock'))
      return true
    } catch {
      return false
    }
  }
  try {
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/dsh|deepseek|harness/iu.test(entry.name)) continue
      const dir = join(base, entry.name)
      if (hasLock(dir)) out.push(dir)
      try {
        for (const child of readdirSync(dir, { withFileTypes: true })) {
          if (!child.isDirectory()) continue
          const nested = join(dir, child.name)
          if (hasLock(nested)) out.push(nested)
        }
      } catch {
        /* unreadable subdirectory */
      }
    }
  } catch {
    /* no Application Support */
  }
  return out
}

/**
 * Drop an instance lock whose owner is gone. A stale lock makes the freshly
 * launched app call `app.quit()` within milliseconds (exit code 0), which looks
 * exactly like "the relaunch did nothing". Only locks whose process is dead —
 * or whose pid now belongs to an unrelated process — are touched.
 */
function clearStaleSingleton() {
  const table = processTable()
  for (const dir of userDataDirs()) {
    const lock = join(dir, 'SingletonLock')
    try {
      const target = readlinkSync(lock)
      const pid = Number(String(target).split('-').pop())
      if (Number.isInteger(pid) && pid > 0) {
        // Never touch a lock a live process owns: if that process is another
        // instance, deleting the lock would let two instances run. A dead owner
        // is the stale case we are here for.
        if (table.some((row) => row.pid === pid)) continue
      }
      rmSync(lock, { force: true })
      try {
        const socket = readlinkSync(join(dir, 'SingletonSocket'))
        try {
          rmSync(socket, { force: true })
        } catch {
          /* socket lives in a temp dir that may already be gone */
        }
      } catch {
        /* no socket symlink */
      }
      rmSync(join(dir, 'SingletonSocket'), { force: true })
      log(`removed stale instance lock in ${dir} (owner pid ${Number.isNaN(pid) ? '?' : pid})`)
    } catch (error) {
      log(`singleton cleanup skipped in ${dir}: ${String(error?.message ?? error)}`)
    }
  }
}

/**
 * Bring the app back. macOS goes through LaunchServices (`open -a`) so the
 * relaunched bundle behaves exactly like a Finder launch; everything else
 * spawns the executable directly. Each attempt must produce a process that is
 * still alive a couple of seconds later — an app that quits on the instance
 * lock is not a successful relaunch.
 */
async function startApp() {
  if (appExe === '') throw new Error('app executable is unknown')
  const useLaunchServices = process.platform === 'darwin' && appBundle !== '' && existsSync(appBundle)
  const args = parseArgList(appArgs)
  // This watchdog runs the app's own Electron binary in run-as-node mode, and
  // `open` forwards the caller's environment to the launched app. Left in
  // place, ELECTRON_RUN_AS_NODE makes the "relaunched" DSH start as Node and
  // exit within milliseconds (a Dock icon that bounces and disappears).
  const launchEnv = { ...process.env }
  for (const key of HOST_ONLY_ENV) delete launchEnv[key]
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    clearStaleSingleton()
    const viaOpen = useLaunchServices && attempt < 3
    if (viaOpen) {
      log(`relaunch attempt ${attempt}: open -a ${appBundle}`)
      const result = spawnSync('open', ['-a', appBundle], { encoding: 'utf8', timeout: 15000, env: launchEnv })
      if (result.status !== 0) {
        log(`open -a failed (status ${String(result.status)}): ${String(result.stderr ?? '').trim()}`)
      }
    } else {
      log(`relaunch attempt ${attempt}: spawn ${appExe}${args.length === 0 ? '' : ` ${args.join(' ')}`}`)
      const child = spawn(appExe, args, {
        cwd: appDir === '' ? stateDir : appDir,
        detached: true,
        stdio: 'ignore',
        env: launchEnv,
      })
      child.unref()
    }
    const hit = await waitForApp(12000, [shellPid])
    if (hit !== undefined) {
      // The single-instance rejection is immediate; give the app a moment to
      // prove it is staying up before calling this a success.
      await sleep(2500)
      if (pidAlive(hit.pid)) return { pid: hit.pid, method: viaOpen ? 'open' : 'spawn' }
      log(`relaunch attempt ${attempt}: app ${hit.pid} exited right after launch; retrying`)
    } else {
      log(`relaunch attempt ${attempt}: no app process appeared`)
    }
    await sleep(1500)
  }
  return { pid: null, method: 'failed' }
}

// --------------------------------------------------------------------- records

function recordIdFor(name) {
  return String(name).replace(/\.log$/i, '').replace(/[^A-Za-z0-9._-]/g, '-')
}

function parseCrashHeader(text) {
  const info = {}
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const match = /^(time|source|phase|app|platform|electron|node|locale|shell pid):\s?(.*)$/.exec(line)
    if (match) info[match[1]] = match[2]
    else if (line.startsWith('Error: ')) info.error = line.slice(7)
  }
  return info
}

function selectResumeSessions(allowIdleFallback = true) {
  const active = readJson(join(stateDir, 'active.json'), null)
  if (active === null) {
    log('resume: active.json missing or unreadable')
    return []
  }
  const items = Array.isArray(active.sessions) ? active.sessions : []
  if (items.length === 0) {
    log('resume: no sessions recorded')
    return []
  }
  const running = items
    .filter((item) => item?.running === true)
    .sort((a, b) => Number(b?.lastAt ?? 0) - Number(a?.lastAt ?? 0))
  log(`resume: ${items.length} recorded session(s), ${running.length} running`)
  if (running.length === 0) {
    if (!allowIdleFallback) return []
    // The running flag can lag one turn behind. Fall back to the session the
    // plugin last saw running before giving up on the resume.
    const activeId = typeof active.activeSessionId === 'string' ? active.activeSessionId : ''
    const fallback = items.find((item) => item?.sessionId === activeId)
    if (fallback !== undefined) {
      log(`resume: falling back to activeSessionId ${activeId}`)
      return [fallback]
    }
    return []
  }
  return running.slice(0, resumeMaxSessions)
}

function writeResumeMarker(sessions, recordId, recordDir, errorText) {
  log(`writing resume marker for ${sessions.length} session(s)`)
  const list = sessions.map((session) => {
    let prompt = continuePrompt
    if (recordDir === '') {
      prompt = continuePromptManual !== ''
        ? continuePromptManual
        : 'Crash guard: DSH was restarted manually, so the previous turn was interrupted. Review the recent context and continue the unfinished work; do not repeat completed steps.'
    } else {
      prompt = prompt.replaceAll('{recordDir}', recordDir).replaceAll('{error}', errorText)
    }
    return {
      sessionId: String(session.sessionId),
      prompt,
      createdAt: new Date().toISOString(),
      crashRecordId: recordId,
    }
  })
  writeJson(join(stateDir, 'resume.json'), { sessions: list, crashRecordId: recordId })
  log(`resume marker: ${list.length} session(s)`)
}

function writeReadme(dir, meta) {
  const lines = [
    'DSH crash record',
    '================',
    '',
    `record:    ${meta.id}`,
    `time:      ${meta.createdAt}`,
    `source:    ${meta.source}`,
    `error:     ${meta.error}`,
    `uptime:    ${meta.uptimeMs} ms`,
    `startup:   ${meta.startupCrash}`,
    `restart:   attempted=${meta.restart?.attempted} relaunched=${meta.restart?.relaunched}`,
    '',
    'files:',
  ]
  try {
    for (const entry of readdirSync(dir)) {
      try {
        lines.push(`  ${entry}  (${statSync(join(dir, entry)).size} bytes)`)
      } catch {
        /* raced with a writer */
      }
    }
  } catch {
    /* best effort */
  }
  try {
    writeFileSync(join(dir, 'README.txt'), `${lines.join('\n')}\n`, 'utf8')
  } catch {
    log('readme write failed')
  }
}

/**
 * macOS has no Windows event log; keep the same file name with the closest
 * useful neighbours: memory, the process table, and recent DiagnosticReports.
 */
function writeSystemEvents(dir) {
  const lines = []
  lines.push(`platform: ${process.platform} ${process.arch}`)
  lines.push(`memory: ${JSON.stringify(memorySnapshot())}`)
  lines.push('')
  lines.push('--- top processes by resident memory ---')
  for (const row of topProcesses()) lines.push(`${String(row.wsMB).padStart(7)} MB  ${String(row.pid).padStart(7)}  ${row.path}`)
  lines.push('')
  lines.push('--- recent DiagnosticReports for this app (last 30 minutes) ---')
  const reportsDir = join(homedir(), 'Library', 'Logs', 'DiagnosticReports')
  let found = 0
  try {
    const since = Date.now() - 30 * 60 * 1000
    for (const name of readdirSync(reportsDir)) {
      if (!/.(ips|crash)$/iu.test(name)) continue
      if (!/deepseek|dsh/iu.test(name)) continue
      const full = join(reportsDir, name)
      try {
        if (statSync(full).mtimeMs < since) continue
      } catch {
        continue
      }
      lines.push(full)
      found += 1
    }
  } catch {
    lines.push('(DiagnosticReports unavailable)')
  }
  if (found === 0) lines.push('(none)')
  try {
    writeFileSync(join(dir, 'system-events.txt'), `${lines.join('\n')}\n`, 'utf8')
  } catch {
    log('system events write failed')
  }
}

async function archiveCrashRecord(filePath, reason) {
  const fileName = basename(filePath)
  const id = recordIdFor(fileName)
  const dir = join(recordsDir, id)
  if (existsSync(join(dir, 'meta.json'))) return null
  mkdirSync(dir, { recursive: true })

  // Give the desktop shell a moment to finish appending diagnostics.
  let text = ''
  for (let i = 0; i < 6; i += 1) {
    try {
      text = readFileSync(filePath, 'utf8')
    } catch {
      text = ''
    }
    if (/operation history collection complete|operation history is best effort/u.test(text)) break
    await sleep(700)
  }
  try {
    copyFileSync(filePath, join(dir, 'crash.log'))
  } catch (error) {
    log(`copy crash log failed: ${String(error?.message ?? error)}`)
  }

  const header = parseCrashHeader(text)
  let crashAtMs = Date.now()
  try {
    crashAtMs = statSync(filePath).mtimeMs
  } catch {
    /* keep now() */
  }
  const bootAtMs = Date.parse(bootAtUtc)
  const uptimeMs = Number.isFinite(bootAtMs) ? Math.round(crashAtMs - bootAtMs) : -1
  const startupCrash = (uptimeMs >= 0 && uptimeMs < startupWindowMs) || header.phase === 'startup'

  const active = readJson(join(stateDir, 'active.json'), null)
  const snapshot = readJson(join(stateDir, 'session-snapshot.json'), null)
  const resumeSessions = selectResumeSessions(true)

  const meta = {
    id,
    createdAt: new Date().toISOString(),
    crashAt: new Date(crashAtMs).toISOString(),
    reason,
    source: header.source ?? '',
    phase: header.phase ?? '',
    error: header.error ?? '',
    app: header.app ?? '',
    platform: header.platform ?? '',
    electron: header.electron ?? '',
    node: header.node ?? '',
    locale: header.locale ?? '',
    shellPidLogged: header['shell pid'] ?? '',
    shellPid,
    hostPid,
    bootAt: bootAtUtc,
    uptimeMs,
    startupCrash,
    hostElevated: process.getuid?.() === 0,
    originalFile: fileName,
    originalPath: filePath,
    memory: memorySnapshot(),
    topProcesses: topProcesses(),
    active,
    session: snapshot,
    restart: { attempted: false, relaunched: false, newPid: null, reason: '' },
    resume: {
      sessions: resumeSessions.map((session) => String(session.sessionId)),
      delivered: false,
    },
  }

  writeJson(join(dir, 'meta.json'), meta)
  writeSystemEvents(dir)
  if (active !== null || snapshot !== null) {
    writeJson(join(dir, 'session-excerpt.json'), { active, snapshot })
  }
  writeReadme(dir, meta)
  log(`archived crash ${id} (source=${meta.source} error=${meta.error})`)
  return { id, dir, meta, resumeSessions }
}

function updateCrashJournal(meta) {
  const path = join(stateDir, 'crashes.jsonl')
  const entries = []
  try {
    if (existsSync(path)) {
      for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
        if (line.trim() === '') continue
        try {
          entries.push(JSON.parse(line))
        } catch {
          /* skip a torn line */
        }
      }
    }
  } catch {
    /* journal is best effort */
  }
  entries.push({
    at: meta.crashAt,
    bootAt: meta.bootAt,
    startupCrash: meta.startupCrash === true,
    uptimeMs: meta.uptimeMs,
    source: meta.source,
    recordId: meta.id,
  })
  let consecutive = 0
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i]?.startupCrash === true) consecutive += 1
    else break
  }
  try {
    writeFileSync(path, `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`, 'utf8')
  } catch {
    log('journal write failed')
  }
  return { consecutive, giveUp: consecutive >= maxStartupCrashes }
}

function pruneRecords() {
  try {
    const dirs = readdirSync(recordsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
      .reverse()
    for (const name of dirs.slice(keepRecords)) {
      rmSync(join(recordsDir, name), { recursive: true, force: true })
    }
  } catch {
    /* best effort */
  }
}

// --------------------------------------------------------------------- restart

async function restartApp(recordDir) {
  const result = {
    attempted: true,
    at: new Date().toISOString(),
    killed: false,
    relaunched: false,
    newPid: null,
    method: '',
    error: '',
    attempts: 0,
  }
  heartbeat('restarting', { recordId: '' })
  result.killed = await killAppTree()
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    result.attempts = attempt
    // A previous attempt may have launched the app after its wait expired:
    // relaunching again would open a second instance.
    const already = appRunning([shellPid])
    if (already !== undefined) {
      result.relaunched = true
      result.newPid = already.pid
      result.method = `already-running:${attempt}`
      break
    }
    try {
      const started = await startApp()
      if (started !== null && started.pid !== null && started.method !== 'spawn-unverified') {
        result.relaunched = true
        result.newPid = started.pid
        result.method = String(started.method ?? '')
        break
      }
      await sleep(3000)
    } catch (error) {
      result.error = String(error?.message ?? error)
      log(`relaunch attempt ${attempt} failed: ${result.error}`)
      await sleep(4000)
    }
  }
  log(`restart result: relaunched=${result.relaunched} newPid=${result.newPid} attempts=${result.attempts} method=${result.method}`)
  if (recordDir !== '') {
    const metaPath = join(recordDir, 'meta.json')
    const current = readJson(metaPath, null)
    if (current !== null) {
      current.restart = result
      writeJson(metaPath, current)
      writeReadme(recordDir, current)
    }
  }
  return result
}

// --------------------------------------------------------------------- discovery

const isCrashReport = (name) => /^crash-.*\.log$/iu.test(name)

/** Directories inside `~/Library/Logs` that hold our crash reports. */
function scanLogsRoot() {
  const out = []
  if (process.platform !== 'darwin') return out
  const root = join(homedir(), 'Library', 'Logs')
  const consider = (dir) => {
    try {
      const names = readdirSync(dir)
      if (names.some((name) => isCrashReport(name))) out.push(dir)
      return names
    } catch {
      return []
    }
  }
  let top = []
  try {
    top = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    return out
  }
  for (const name of top) {
    if (!/dsh|deepseek|harness/iu.test(name)) continue
    const dir = join(root, name)
    for (const child of consider(dir)) {
      if (!child.toLowerCase().endsWith('.log')) consider(join(dir, child))
    }
  }
  return out
}

let scannedDirs = []
function watchDirs() {
  const set = new Set()
  if (logsDir !== '' && existsSync(logsDir)) set.add(logsDir)
  for (const dir of logsDirCandidates) if (dir !== '' && existsSync(dir)) set.add(dir)
  for (const dir of scannedDirs) set.add(dir)
  return [...set]
}

function newCrashFiles() {
  const found = []
  for (const dir of watchDirs()) {
    let names = []
    try {
      names = readdirSync(dir)
    } catch {
      continue
    }
    for (const name of names) {
      if (!isCrashReport(name)) continue
      if (seen.has(name)) continue
      const full = join(dir, name)
      let mtimeMs = 0
      try {
        mtimeMs = statSync(full).mtimeMs
      } catch {
        continue
      }
      if (mtimeMs + 1000 < watermarkMs) continue
      found.push({ full, name, mtimeMs })
    }
  }
  found.sort((a, b) => a.mtimeMs - b.mtimeMs)
  return found
}

// --------------------------------------------------------------------- main

mkdirSync(recordsDir, { recursive: true })
watermarkMs = Date.parse(String(p.watermarkUtc ?? '')) || startedAt.getTime()
scannedDirs = scanLogsRoot()

// Every archived file is already handled; never restart for it twice.
try {
  for (const name of readdirSync(recordsDir, { withFileTypes: true })) {
    if (!name.isDirectory()) continue
    const meta = readJson(join(recordsDir, name.name, 'meta.json'), null)
    if (meta !== null && typeof meta.originalFile === 'string' && meta.originalFile !== '') seen.add(meta.originalFile)
  }
} catch {
  /* nothing archived yet */
}

log(`watchdog start pid=${process.pid} shell=${shellPid} host=${hostPid} launcher=${launcher} platform=${process.platform}`)
log(`watch dirs: ${watchDirs().join(', ') || '(none detected)'}`)
heartbeat('running', {})

let graceUntil = 0
let pollCount = 0

for (;;) {
  pollCount += 1
  if (pollCount % 5 === 0) {
    const before = scannedDirs.join('|')
    scannedDirs = scanLogsRoot()
    if (scannedDirs.join('|') !== before) log(`log scan: ${scannedDirs.join(', ') || '(none)'}`)
  }

  if (existsSync(join(stateDir, 'stop'))) {
    log('stop file detected')
    break
  }

  const manualPath = join(stateDir, 'restart-now.json')
  let manual = null
  if (existsSync(manualPath)) {
    manual = readJson(manualPath, null)
    try {
      rmSync(manualPath, { force: true })
    } catch {
      /* best effort */
    }
    log('manual restart requested')
  }

  const shellAlive = pidAlive(shellPid)

  if (!shellAlive && manual === null) {
    // The shell is gone. Give the desktop shell time to land its crash report
    // before deciding this was a clean close.
    if (graceUntil === 0) {
      graceUntil = Date.now() + crashLogGraceMs
      // The report may land in a directory the boot-time scan did not know yet.
      scannedDirs = scanLogsRoot()
      log(`shell ${shellPid} is gone; waiting ${crashLogGraceMs}ms for a crash report`)
    }
    if (newCrashFiles().length === 0 && Date.now() >= graceUntil) {
      log('shell is gone and no crash report appeared; watchdog exits')
      heartbeat('exited', { note: 'application closed' })
      break
    }
  } else if (!shellAlive && manual !== null) {
    log('shell is gone but a restart was requested; continuing')
  } else {
    graceUntil = 0
  }

  const crashes = newCrashFiles()
  if (crashes.length > 0) {
    if (restartDelayMs > 0) await sleep(restartDelayMs)
    const latest = crashes[crashes.length - 1]
    seen.add(latest.name)
    watermarkMs = Math.max(watermarkMs, latest.mtimeMs)

    const archived = await archiveCrashRecord(latest.full, 'crash-log')
    if (archived !== null) {
      log(`archive: resume candidates = ${archived.resumeSessions.length}`)
      const journal = updateCrashJournal(archived.meta)
      pruneRecords()

      if (archived.resumeSessions.length > 0) {
        writeResumeMarker(archived.resumeSessions, archived.id, archived.dir, String(archived.meta.error ?? ''))
      } else {
        log('no running session to resume')
      }

      if (!autoRestart) {
        log('auto restart disabled; crash recorded only')
        archived.meta.restart = { attempted: false, relaunched: false, newPid: null, reason: 'disabled' }
        writeJson(join(archived.dir, 'meta.json'), archived.meta)
        heartbeat('running', { recordId: archived.id })
      } else if (journal.giveUp) {
        log(`give up: ${journal.consecutive} consecutive startup crashes (max ${maxStartupCrashes})`)
        archived.meta.restart = { attempted: false, relaunched: false, newPid: null, reason: 'gave-up', consecutive: journal.consecutive }
        writeJson(join(archived.dir, 'meta.json'), archived.meta)
        heartbeat('gave-up', { recordId: archived.id, consecutive: journal.consecutive })
        stateLabel = 'gave-up'
      } else {
        const result = await restartApp(archived.dir)
        if (result.relaunched) {
          heartbeat('restarted', { recordId: archived.id, newPid: result.newPid })
          log('watchdog stop after successful restart')
          process.exit(0)
        }
        heartbeat('restart-failed', { recordId: archived.id })
      }
    }
    continue
  }

  if (manual !== null) {
    let recordId = ''
    let recordDir = ''
    if (typeof manual?.recordId === 'string' && manual.recordId !== '') {
      recordId = manual.recordId
      recordDir = join(recordsDir, recordId)
    }
    const sessions = selectResumeSessions(false)
    if (sessions.length > 0) writeResumeMarker(sessions, recordId, recordDir, 'manual restart')
    const result = await restartApp(recordDir)
    heartbeat(result.relaunched ? 'restarted' : 'restart-failed', { recordId, newPid: result.newPid, manual: true })
    break
  }

  heartbeat(stateLabel, {})
  await sleep(pollMs)
}

log('watchdog stop')
