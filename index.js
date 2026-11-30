/**
 * dsh-crash-guard — host half.
 *
 * Watches DSH Desktop crash reports, keeps an archive of every crash, starts a
 * watchdog that restarts the app and leaves a resume marker, delivers that
 * marker into the interrupted conversation after the restart, and serves the
 * records page plus its one-click feedback conversation.
 *
 * Nothing here guesses: desktop-only crash logs are read from the documented
 * logs directory, and every host service is looked up optionally so a profile
 * without one degrades instead of failing to load.
 */

import { execFile, execFileSync, spawn } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROUTE = '/dsh-crash-guard'
const PACKAGE = 'dsh-crash-guard'
const IS_WIN = process.platform === 'win32'
const IS_MAC = process.platform === 'darwin'
const LAUNCHERS = ['auto', 'scheduled-task', 'explorer', 'spawn']
const WATCHDOG_SCRIPT = IS_WIN ? 'watchdog.ps1' : 'watchdog.mjs'

const DEFAULT_CONTINUE_PROMPT =
  '（崩溃守护自动继续）上一次运行因 DSH 进程崩溃而中断（崩溃记录：{recordDir}）。'
  + '请先回顾最近的对话上下文，接着完成崩溃前没做完的事；不要重复已经完成的工作，也不要重跑已经验证过的步骤。'

export const name = PACKAGE
export const inject = ['webServer']

// --------------------------------------------------------------------- utilities

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))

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

function recordIdFor(fileName) {
  return String(fileName)
    .replace(/\.log$/i, '')
    .replace(/[^A-Za-z0-9._-]/g, '-')
}

function safeRecordId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9._-]{1,180}$/.test(value) ? value : ''
}

/**
 * Split a shell command line into executable and arguments. `ps` prints the
 * executable unquoted, so an app bundle like
 * `/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness` has
 * spaces in it: take the longest leading slice that exists on disk as the
 * executable instead of cutting at the first space.
 */
function splitCommandLine(commandLine) {
  const text = typeof commandLine === 'string' ? commandLine.trim() : ''
  if (text === '') return { exe: '', args: '' }
  if (text.startsWith('"')) {
    const end = text.indexOf('"', 1)
    if (end > 0) return { exe: text.slice(1, end), args: text.slice(end + 1).trim() }
  }
  let best = ''
  let index = text.indexOf(' ')
  while (index > 0) {
    const candidate = text.slice(0, index)
    if (existsSync(candidate)) best = candidate
    index = text.indexOf(' ', index + 1)
  }
  if (best !== '') return { exe: best, args: text.slice(best.length).trim() }
  const space = text.indexOf(' ')
  if (space < 0) return { exe: text, args: '' }
  return { exe: text.slice(0, space), args: text.slice(space + 1).trim() }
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

function effectiveConfig(config, settings) {
  const source = { ...(config ?? {}), ...(settings ?? {}) }
  return {
    enabled: source.enabled !== false,
    autoRestart: source.autoRestart !== false,
    startupWindowSeconds: clampInt(source.startupWindowSeconds, 60, 10, 3600),
    maxStartupCrashes: clampInt(source.maxStartupCrashes, 3, 1, 10),
    pollIntervalMs: clampInt(source.pollIntervalMs, 1500, 500, 30000),
    restartDelayMs: clampInt(source.restartDelayMs, 3000, 500, 60000),
    resumeAfterRestart: source.resumeAfterRestart !== false,
    resumeDelayMs: clampInt(source.resumeDelayMs, 10000, 1000, 300000),
    resumeRetries: clampInt(source.resumeRetries, 6, 0, 30),
    resumeMaxSessions: clampInt(source.resumeMaxSessions, 3, 1, 10),
    continuePrompt: typeof source.continuePrompt === 'string' && source.continuePrompt.trim() !== ''
      ? source.continuePrompt
      : DEFAULT_CONTINUE_PROMPT,
    keepRecords: clampInt(source.keepRecords, 50, 1, 500),
    feedbackWorkspacePath: typeof source.feedbackWorkspacePath === 'string' ? source.feedbackWorkspacePath : '',
    desktopLogsDir: typeof source.desktopLogsDir === 'string' ? source.desktopLogsDir : '',
    launcher: LAUNCHERS.includes(source.launcher) ? source.launcher : 'auto',
    strictCrashLogOnly: source.strictCrashLogOnly === true,
  }
}

/**
 * Where the desktop shell keeps its crash reports. Windows uses the documented
 * APPDATA location; macOS follows Electron's `app.getPath('logs')`, which is
 * `~/Library/Logs/<app name>` and whose name depends on the build, so every
 * plausible spelling is offered and the watchdog rescans the directory at
 * runtime as well.
 */
function logsDirCandidates(cfg) {
  const out = []
  if (cfg.desktopLogsDir !== '') out.push(cfg.desktopLogsDir)
  if (IS_WIN) {
    const appData = process.env.APPDATA ?? ''
    if (appData !== '') {
      out.push(join(appData, '@deepseek-ai', 'dsh-desktop', 'logs'))
      out.push(join(appData, 'dsh-desktop', 'logs'))
    }
  } else if (IS_MAC) {
    const logsRoot = join(homedir(), 'Library', 'Logs')
    out.push(join(logsRoot, 'DeepSeek Harness'))
    out.push(join(logsRoot, 'DSH Desktop'))
    out.push(join(logsRoot, '@deepseek-ai', 'dsh-desktop'))
    out.push(join(logsRoot, 'dsh-desktop'))
  } else {
    out.push(join(process.env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'), 'dsh-desktop', 'logs'))
  }
  return out
}

function detectLogsDir(cfg) {
  for (const candidate of logsDirCandidates(cfg)) {
    if (existsSync(candidate)) return candidate
  }
  if (!IS_MAC) return ''
  // The directory is created on the first crash. Pick an app-looking directory
  // that already holds crash reports so a late start still finds them.
  const logsRoot = join(homedir(), 'Library', 'Logs')
  try {
    for (const name of readdirSync(logsRoot)) {
      if (!/dsh|deepseek|harness/i.test(name)) continue
      const dir = join(logsRoot, name)
      try {
        if (readdirSync(dir).some((entry) => /^crash-.*\.log$/i.test(entry))) return dir
      } catch {
        /* not a directory */
      }
    }
  } catch {
    /* no Logs directory */
  }
  return ''
}

function probeHost(shellPid) {
  if (IS_WIN) {
    const script = [
      '$id=[Security.Principal.WindowsIdentity]::GetCurrent();',
      '$pr=New-Object Security.Principal.WindowsPrincipal($id);',
      `$shell=Get-CimInstance Win32_Process -Filter "ProcessId=${Number(shellPid)}" -ErrorAction SilentlyContinue;`,
      '[pscustomobject]@{ elevated=$pr.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator);',
      'shellExe=$shell.ExecutablePath; shellCmd=$shell.CommandLine } | ConvertTo-Json -Compress',
    ].join(' ')
    try {
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8',
        timeout: 8000,
        windowsHide: true,
      })
      const parsed = JSON.parse(String(out).trim())
      return {
        elevated: parsed.elevated === true,
        shellCmd: typeof parsed.shellCmd === 'string' ? parsed.shellCmd : '',
        shellExe: typeof parsed.shellExe === 'string' ? parsed.shellExe : '',
      }
    } catch {
      return { elevated: false, shellCmd: '', shellExe: '' }
    }
  }
  // POSIX: the parent of the host under DSH Desktop is the Electron main
  // process; its command line carries the .app executable and any arguments.
  try {
    const shellCmd = execFileSync('ps', ['-o', 'command=', '-p', String(Number(shellPid))], {
      encoding: 'utf8',
      timeout: 8000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    const comm = execFileSync('ps', ['-o', 'comm=', '-p', String(Number(shellPid))], {
      encoding: 'utf8',
      timeout: 8000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    // `comm` keeps the full executable path (spaces and all) for real binaries,
    // which is exactly what we need to relaunch an .app; it prints a bare
    // `node` for PATH-launched runtimes, so those get resolved through `which`.
    let shellExe = comm.includes('/') ? comm : ''
    let shellArgs = ''
    if (shellExe !== '' && shellCmd.startsWith(shellExe)) {
      shellArgs = shellCmd.slice(shellExe.length).trim()
    } else {
      const parts = splitCommandLine(shellCmd)
      shellArgs = parts.args
      if (shellExe === '') {
        try {
          shellExe = execFileSync('which', [parts.exe], { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
        } catch {
          shellExe = parts.exe
        }
      }
    }
    return { elevated: process.getuid?.() === 0, shellCmd, shellExe, shellArgs }
  } catch {
    return { elevated: process.getuid?.() === 0, shellCmd: '', shellExe: '', shellArgs: '' }
  }
}

/** `/Applications/Foo.app/Contents/MacOS/Foo` -> `/Applications/Foo.app`. */
function appBundleOf(exe) {
  if (typeof exe !== 'string' || exe === '') return ''
  const match = /^(.*?\.app)(?:\/|$)/.exec(exe)
  return match === null ? '' : match[1]
}

function memorySnapshot() {
  return null
}

// --------------------------------------------------------------------- plugin

export function apply(ctx, config) {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const stateDir = join(home, 'storages', PACKAGE)
  const recordsDir = join(stateDir, 'records')
  const settingsPath = join(stateDir, 'settings.json')
  const resumePath = join(stateDir, 'resume.json')
  const activePath = join(stateDir, 'active.json')
  const snapshotPath = join(stateDir, 'session-snapshot.json')
  const journalPath = join(stateDir, 'crashes.jsonl')
  const payloadPath = join(stateDir, 'watchdog-payload.json')
  const statePath = join(stateDir, 'state.json')
  const heartbeatPath = join(stateDir, 'watchdog.json')

  mkdirSync(recordsDir, { recursive: true })

  let cfg = effectiveConfig(config, readJson(settingsPath, null))
  const bootAt = new Date(Date.now() - Math.round(process.uptime() * 1000))
  const shellPid = Number(process.ppid) > 0 ? Number(process.ppid) : 0
  const probe = probeHost(shellPid)
  const shellParts = splitCommandLine(probe.shellCmd)
  const appExe = probe.shellExe || shellParts.exe || process.execPath
  const appArgs = probe.shellArgs !== undefined && probe.shellExe !== ''
    ? probe.shellArgs
    : shellParts.args
  const appDir = appExe !== '' ? dirname(appExe) : process.cwd()
  const appBundle = appBundleOf(appExe)
  // DSH_SHELL marks the Electron shell; the bundle check covers a direct
  // executable launch; the env override is for embedded/test hosts that
  // provide a real restarter but no bundle.
  const desktopHost = process.env.DSH_SHELL === '1'
    || appBundle !== ''
    || process.env.DSH_CRASH_GUARD_DESKTOP_HOST === '1'
    || process.argv.some((arg) => typeof arg === 'string' && arg.includes('dsh-desktop-host'))
  const logsDir = detectLogsDir(cfg)

  const runtime = {
    bootAt: bootAt.toISOString(),
    hostPid: process.pid,
    shellPid,
    hostElevated: probe.elevated,
    appExe,
    appArgs,
    appDir,
    appBundle,
    desktopHost,
    launcher: '',
    watchdogPid: null,
    watchdogStartedAt: '',
    watchdogError: '',
    importedAtBoot: 0,
    resumeDelivered: 0,
  }
  writeJson(statePath, { ...runtime, bootAt: runtime.bootAt, logsDir, stateDir })

  const log = (message) => {
    try {
      ctx.logger?.info?.(`[${PACKAGE}] ${message}`)
    } catch {
      /* logging must not throw */
    }
  }

  // ---------------------------------------------------------------- backfill

  function sessionHint(session) {
    if (session === null || typeof session !== 'object') return {}
    const header = session.header ?? {}
    const cwd = session.cwd ?? header.cwd
    return cwd ? { cwd } : {}
  }

  function importCrashFile(filePath, options = {}) {
    const fileName = filePath.split(/[\\/]/).pop()
    const id = recordIdFor(fileName)
    const dir = join(recordsDir, id)
    if (existsSync(join(dir, 'meta.json'))) return null
    let text = ''
    try {
      text = readFileSync(filePath, 'utf8')
    } catch {
      return null
    }
    const header = parseCrashHeader(text)
    mkdirSync(dir, { recursive: true })
    try {
      copyFileSync(filePath, join(dir, 'crash.log'))
    } catch {
      /* the copy is best effort; meta still records the original path */
    }
    const stat = (() => {
      try {
        return statSync(filePath)
      } catch {
        return null
      }
    })()
    const meta = {
      id,
      createdAt: new Date().toISOString(),
      crashAt: stat ? stat.mtime.toISOString() : '',
      reason: options.reason ?? 'crash-log',
      backfill: options.backfill === true,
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
      hostPid: process.pid,
      bootAt: runtime.bootAt,
      uptimeMs: -1,
      startupCrash: header.phase === 'startup',
      hostElevated: runtime.hostElevated,
      originalFile: fileName,
      originalPath: filePath,
      memory: memorySnapshot(),
      topProcesses: [],
      active: null,
      session: null,
      restart: { attempted: false, relaunched: false, newPid: null, reason: options.backfill === true ? 'historical' : '' },
      resume: { sessions: [], delivered: false },
    }
    writeJson(join(dir, 'meta.json'), meta)
    writeReadme(dir, meta)
    return id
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
        const stat = statSync(join(dir, entry))
        lines.push(`  ${entry}  (${stat.size} bytes)`)
      }
    } catch {
      /* listing is best effort */
    }
    try {
      writeFileSync(join(dir, 'README.txt'), `${lines.join('\n')}\n`, 'utf8')
    } catch {
      /* best effort */
    }
  }

  function backfill() {
    if (logsDir === '') return 0
    let added = 0
    try {
      for (const name of readdirSync(logsDir)) {
        if (!/^crash-.*\.log$/i.test(name)) continue
        try {
          if (importCrashFile(join(logsDir, name), { backfill: true, reason: 'historical' }) !== null) added += 1
        } catch {
          /* one bad log must not stop the backfill */
        }
      }
    } catch {
      /* logs directory disappeared */
    }
    return added
  }

  runtime.importedAtBoot = backfill()
  if (runtime.importedAtBoot > 0) log(`imported ${runtime.importedAtBoot} historical crash log(s)`)

  // ---------------------------------------------------------------- active sessions

  const activeSessions = new Map()
  let flushTimer = null
  let lastActiveId = ''
  let lastSnapshot = null

  function flushActive() {
    flushTimer = null
    const sessions = [...activeSessions.values()]
    writeJson(activePath, {
      bootAt: runtime.bootAt,
      hostPid: process.pid,
      sessions,
      activeSessionId: lastActiveId,
    })
    if (lastSnapshot !== null) writeJson(snapshotPath, lastSnapshot)
  }

  function flushActiveNow() {
    if (flushTimer !== null) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
    flushActive()
  }

  function scheduleFlush() {
    if (flushTimer !== null) return
    flushTimer = setTimeout(flushActive, 200)
    flushTimer.unref?.()
  }

  function upsertSession(id, patch) {
    if (typeof id !== 'string' || id === '') return
    const current = activeSessions.get(id) ?? { sessionId: id, running: false, cwd: '', lastAt: 0, lastUserText: '', lastAssistantText: '' }
    const next = { ...current, ...patch, sessionId: id, lastAt: Date.now() }
    activeSessions.set(id, next)
    if (next.running) lastActiveId = id
    scheduleFlush()
  }

  function textOfEvent(event) {
    const data = event?.data ?? {}
    const parts = data.content ?? data.message?.content ?? data.blocks ?? data.parts
    if (!Array.isArray(parts)) {
      const plain = data.text ?? data.message?.text
      return typeof plain === 'string' ? plain.slice(0, 500) : ''
    }
    const texts = []
    for (const part of parts) {
      if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') texts.push(part.text)
    }
    return texts.join('\n').slice(0, 500)
  }

  ctx.on('agent/status', (payload) => {
    const agent = payload?.agent
    const status = payload?.status
    if (!agent?.id) return
    const patch = { running: status === 'running' }
    const cwd = typeof agent.cwd === 'string' && agent.cwd !== '' ? agent.cwd : ''
    if (cwd !== '') patch.cwd = cwd
    upsertSession(agent.id, patch)
    // Running state must hit the disk before this turn can crash: the watchdog
    // reads active.json at crash time and a throttled write can be one turn late.
    flushActiveNow()
  })

  ctx.on('session/event', (session, event) => {
    const id = session?.id ?? event?.sessionId
    if (typeof id !== 'string' || id === '') return
    const patch = sessionHint(session)
    const type = event?.type
    if (type === 'turn/start') patch.running = true
    else if (type === 'turn/end') patch.running = false
    else if (type === 'user/message') {
      const text = textOfEvent(event)
      if (text !== '') {
        patch.lastUserText = text
        lastSnapshot = { sessionId: id, kind: 'user', text, at: new Date().toISOString(), cwd: patch.cwd ?? '' }
      }
    } else if (type === 'assistant/message') {
      const text = textOfEvent(event)
      if (text !== '') {
        patch.lastAssistantText = text
        lastSnapshot = { sessionId: id, kind: 'assistant', text, at: new Date().toISOString(), cwd: patch.cwd ?? '' }
      }
      // Assistant output only exists inside a turn. A plugin loaded mid-turn
      // missed the turn/start, so infer the running flag from the stream.
      patch.running = true
    }
    upsertSession(id, patch)
    if (type === 'turn/start' || type === 'turn/end') flushActiveNow()
  })

  // ---------------------------------------------------------------- resume

  function removeResumeEntry(sessionId) {
    const marker = readJson(resumePath, null)
    if (marker === null || !Array.isArray(marker.sessions)) return
    const next = marker.sessions.filter((entry) => entry?.sessionId !== sessionId)
    if (next.length === 0) {
      try {
        rmSync(resumePath, { force: true })
      } catch {
        /* best effort */
      }
      return
    }
    writeJson(resumePath, { ...marker, sessions: next })
  }

  async function promptSession(sessionId, text) {
    const controller = ctx.get('sessionController')
    if (!controller || typeof controller.prompt !== 'function') throw new Error('sessionController 不可用')
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), 30000)
    timer.unref?.()
    try {
      const result = await controller.prompt({
        requestId: `crash-guard-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text }],
        clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }, abort.signal)
      if (result !== null && typeof result === 'object' && result.accepted === false) {
        throw new Error(`prompt 未被接受：${JSON.stringify(result).slice(0, 160)}`)
      }
    } finally {
      clearTimeout(timer)
    }
  }

  /** Mark a record's resume as delivered so the page stops saying "pending". */
  function markRecordResumeDelivered(recordId) {
    if (typeof recordId !== 'string' || recordId === '') return
    const id = safeRecordId(recordId)
    if (id === '') return
    const metaPath = join(recordsDir, id, 'meta.json')
    const meta = readJson(metaPath, null)
    if (meta === null) return
    const resume = meta.resume !== null && typeof meta.resume === 'object' ? meta.resume : {}
    meta.resume = { ...resume, delivered: true, deliveredAt: new Date().toISOString() }
    writeJson(metaPath, meta)
    writeReadme(join(recordsDir, id), meta)
  }

  async function deliverResume(reason) {
    if (!cfg.resumeAfterRestart) return
    const marker = readJson(resumePath, null)
    if (marker === null || !Array.isArray(marker.sessions) || marker.sessions.length === 0) return
    const retries = cfg.resumeRetries
    for (const entry of marker.sessions) {
      const sessionId = entry?.sessionId
      const text = typeof entry?.prompt === 'string' && entry.prompt !== '' ? entry.prompt : DEFAULT_CONTINUE_PROMPT
      if (typeof sessionId !== 'string' || sessionId === '') continue
      let delivered = false
      for (let attempt = 1; attempt <= Math.max(1, retries + 1) && !delivered; attempt += 1) {
        try {
          await promptSession(sessionId, text)
          delivered = true
          runtime.resumeDelivered += 1
          removeResumeEntry(sessionId)
          markRecordResumeDelivered(entry?.crashRecordId)
          log(`resume delivered to ${sessionId} (${reason})`)
        } catch (error) {
          log(`resume attempt ${attempt} failed for ${sessionId}: ${error?.message ?? error}`)
          if (attempt <= retries) await sleep(3000)
        }
      }
    }
  }

  // ---------------------------------------------------------------- watchdog

  function watchdogPayload(launchersOverride) {
    return {
      stateDir,
      logsDir,
      shellPid,
      hostPid: process.pid,
      hostElevated: runtime.hostElevated,
      appExe: runtime.appExe,
      appArgs: runtime.appArgs,
      appDir: runtime.appDir,
      appBundle: runtime.appBundle,
      platform: process.platform,
      logsDirCandidates: logsDirCandidates(cfg),
      crashLogGraceMs: cfg.strictCrashLogOnly ? 0 : 8000,
      bootAtUtc: runtime.bootAt,
      watermarkUtc: runtime.bootAt,
      pollIntervalMs: cfg.pollIntervalMs,
      restartDelayMs: cfg.restartDelayMs,
      startupWindowSeconds: cfg.startupWindowSeconds,
      maxStartupCrashes: cfg.maxStartupCrashes,
      autoRestart: cfg.autoRestart,
      strictCrashLogOnly: cfg.strictCrashLogOnly,
      keepRecords: cfg.keepRecords,
      resumeMaxSessions: cfg.resumeMaxSessions,
      continuePrompt: cfg.continuePrompt,
      continuePromptManual: '（崩溃守护自动继续）刚才 DSH 被手动重启，本会话的上一轮因此中断。请先回顾最近的对话上下文，接着完成没做完的事；不要重复已经完成的工作。',
      launcher: cfg.launcher,
      launchers: launchersOverride,
      watchdogScript: join(stateDir, 'watchdog.ps1'),
      taskName: PACKAGE,
    }
  }

  function copyScripts() {
    const files = IS_WIN
      ? ['watchdog.ps1', 'watchdog-launch.ps1']
      : ['watchdog.mjs']
    for (const file of files) {
      try {
        copyFileSync(join(HERE, file), join(stateDir, file))
      } catch (error) {
        log(`copy ${file} failed: ${error?.message ?? error}`)
      }
    }
  }

  /**
   * Windows needs an out-of-tree launcher (scheduled task) because Chromium's
   * job object reaps plain child processes. macOS and Linux have no such job
   * object: a detached child gets its own session and outlives the app, so one
   * POSIX launcher is enough.
   */
  function launcherOrder() {
    if (IS_WIN) return cfg.launcher === 'auto' ? ['scheduled-task', 'spawn'] : [cfg.launcher]
    return ['spawn']
  }

  function launcherChoices() {
    return IS_WIN ? LAUNCHERS : ['auto', 'spawn']
  }

  function watchdogAlive() {
    const heartbeat = readJson(heartbeatPath, null)
    if (heartbeat === null || typeof heartbeat.pid !== 'number') return { alive: false, heartbeat: null, ageMs: -1 }
    const ageMs = Date.now() - Date.parse(heartbeat.heartbeatAt ?? '')
    let alive = false
    try {
      process.kill(heartbeat.pid, 0)
      alive = true
    } catch (error) {
      // EPERM means the process exists but sits at a higher integrity level — a
      // watchdog started through a RunLevel Highest task. Reporting it dead
      // would show a stale pill and offer a duplicate "restart now".
      alive = error?.code === 'EPERM'
    }
    return { alive: alive && Number.isFinite(ageMs) && ageMs >= 0 && ageMs < Math.max(60000, cfg.pollIntervalMs * 8), heartbeat, ageMs }
  }

  /**
   * Start the POSIX watchdog: the runtime the app already ships (the Electron
   * binary in run-as-node mode, or `node` under `dsh web`) is spawned detached,
   * which on POSIX calls setsid() and survives the app being killed.
   */
  function startWatchdogPosix() {
    const scriptPath = join(stateDir, 'watchdog.mjs')
    const nodeExe = process.env.DSH_NODE_EXECUTABLE || process.execPath
    let child = null
    try {
      child = spawn(nodeExe, [scriptPath, '--payload', payloadPath], {
        cwd: stateDir,
        detached: true,
        stdio: 'ignore',
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      })
    } catch (error) {
      runtime.watchdogError = `spawn: ${error?.message ?? error}`
      log(`watchdog launch failed: ${runtime.watchdogError}`)
      writeJson(statePath, { ...runtime, logsDir, stateDir })
      return
    }
    child.on('error', (error) => {
      runtime.watchdogError = `spawn: ${error?.message ?? error}`
      log(`watchdog launch failed: ${runtime.watchdogError}`)
      writeJson(statePath, { ...runtime, logsDir, stateDir })
    })
    child.unref()
    runtime.launcher = 'spawn'
    runtime.watchdogPid = child.pid ?? null
    runtime.watchdogStartedAt = new Date().toISOString()
    runtime.watchdogError = ''
    const expectedPid = child.pid ?? 0
    // The child is detached, so its own heart beat is the only proof it booted.
    let attempts = 0
    const checkin = () => {
      attempts += 1
      const heartbeat = readJson(heartbeatPath, null)
      if (heartbeat !== null && Number(heartbeat.pid) === expectedPid) {
        log(`watchdog started via spawn (pid ${expectedPid})`)
        writeJson(statePath, { ...runtime, logsDir, stateDir })
        return
      }
      if (attempts < 20) {
        setTimeout(checkin, 300).unref?.()
        return
      }
      runtime.watchdogError = `watchdog pid ${expectedPid} did not write a heart beat`
      log(runtime.watchdogError)
      writeJson(statePath, { ...runtime, logsDir, stateDir })
    }
    setTimeout(checkin, 300).unref?.()
  }

  function startWatchdog(launchersOverride) {
    if (!cfg.enabled) return
    // Only DSH Desktop gives us a process to kill and relaunch: elsewhere the
    // parent is the user's terminal, and killing it would be destructive.
    if (!runtime.desktopHost) {
      runtime.watchdogError = '未检测到桌面宿主：自动重启只在 DSH Desktop 中可用'
      log(`watchdog not started: ${runtime.watchdogError}`)
      writeJson(statePath, { ...runtime, logsDir, stateDir })
      return
    }
    copyScripts()
    if (!IS_WIN) {
      const payload = watchdogPayload(launcherOrder())
      writeJson(payloadPath, payload)
      try {
        rmSync(join(stateDir, 'stop'), { force: true })
      } catch {
        /* best effort */
      }
      startWatchdogPosix()
      return
    }
    const order = launchersOverride ?? launcherOrder()
    const payload = watchdogPayload(order)
    writeJson(payloadPath, payload)
    try {
      rmSync(join(stateDir, 'stop'), { force: true })
    } catch {
      /* best effort */
    }
    const launcherScript = join(stateDir, 'watchdog-launch.ps1')
    const child = execFile('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', launcherScript, '-Payload', payloadPath,
    ], { timeout: 120000, windowsHide: true }, (error, stdout, stderr) => {
      let result = null
      try {
        const text = String(stdout ?? '').trim()
        const lastLine = text.split(/\r?\n/).filter((line) => line.trim() !== '').pop()
        if (lastLine) result = JSON.parse(lastLine)
      } catch {
        result = null
      }
      if (result !== null && result.ok === true) {
        runtime.launcher = String(result.launcher ?? '')
        runtime.watchdogPid = Number(result.pid) || null
        runtime.watchdogStartedAt = new Date().toISOString()
        runtime.watchdogError = ''
        log(`watchdog started via ${runtime.launcher} (pid ${runtime.watchdogPid})`)
      } else {
        runtime.watchdogError = result?.error ?? (error ? String(error.message) : (String(stderr ?? '').trim() || 'unknown'))
        log(`watchdog launch failed: ${runtime.watchdogError}`)
      }
      writeJson(statePath, { ...runtime, logsDir, stateDir })
    })
    child.unref?.()
  }

  // ---------------------------------------------------------------- records view

  function listRecords() {
    const out = []
    try {
      for (const name of readdirSync(recordsDir)) {
        const id = safeRecordId(name)
        if (id === '') continue
        const metaPath = join(recordsDir, id, 'meta.json')
        const meta = readJson(metaPath, null)
        if (meta === null) continue
        let bytes = 0
        try {
          for (const file of readdirSync(join(recordsDir, id))) {
            bytes += statSync(join(recordsDir, id, file)).size
          }
        } catch {
          /* best effort */
        }
        out.push({
          id,
          crashAt: meta.crashAt ?? '',
          createdAt: meta.createdAt ?? '',
          source: meta.source ?? '',
          phase: meta.phase ?? '',
          error: meta.error ?? '',
          uptimeMs: meta.uptimeMs ?? -1,
          startupCrash: meta.startupCrash === true,
          backfill: meta.backfill === true,
          restart: meta.restart ?? {},
          resume: meta.resume ?? {},
          activeSessions: Array.isArray(meta.active?.sessions)
            ? meta.active.sessions.filter((session) => session?.running === true).map((session) => session.sessionId)
            : [],
          bytes,
        })
      }
    } catch {
      /* records dir missing */
    }
    out.sort((a, b) => String(b.crashAt || b.createdAt).localeCompare(String(a.crashAt || a.createdAt)))
    return out
  }

  function readRecord(id) {
    const metaPath = join(recordsDir, id, 'meta.json')
    const meta = readJson(metaPath, null)
    if (meta === null) return null
    const dir = join(recordsDir, id)
    const files = []
    let crashText = ''
    try {
      for (const file of readdirSync(dir)) {
        const stat = statSync(join(dir, file))
        files.push({ name: file, bytes: stat.size })
      }
      const crashPath = join(dir, 'crash.log')
      if (existsSync(crashPath)) {
        const raw = readFileSync(crashPath, 'utf8')
        crashText = raw.length > 200000 ? `${raw.slice(0, 200000)}\n…（已截断）` : raw
      }
    } catch {
      /* best effort */
    }
    files.sort((a, b) => a.name.localeCompare(b.name))
    return { id, dir, meta, files, crashText }
  }

  function journalSummary() {
    let entries = []
    try {
      if (existsSync(journalPath)) {
        entries = readFileSync(journalPath, 'utf8')
          .split(/\r?\n/)
          .filter((line) => line.trim() !== '')
          .map((line) => {
            try {
              return JSON.parse(line)
            } catch {
              return null
            }
          })
          .filter((entry) => entry !== null)
      }
    } catch {
      entries = []
    }
    let consecutive = 0
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      if (entries[i].startupCrash === true) consecutive += 1
      else break
    }
    return { consecutive, giveUp: consecutive >= cfg.maxStartupCrashes, entries: entries.length }
  }

  function statusSnapshot() {
    const watchdog = watchdogAlive()
    const journal = journalSummary()
    return {
      ok: true,
      enabled: cfg.enabled,
      autoRestart: cfg.autoRestart,
      startupWindowSeconds: cfg.startupWindowSeconds,
      maxStartupCrashes: cfg.maxStartupCrashes,
      consecutive: journal.consecutive,
      giveUp: journal.giveUp,
      records: (() => {
        try {
          return readdirSync(recordsDir).length
        } catch {
          return 0
        }
      })(),
      bootAt: runtime.bootAt,
      hostPid: runtime.hostPid,
      shellPid: runtime.shellPid,
      hostElevated: runtime.hostElevated,
      launcher: runtime.launcher,
      launcherError: runtime.watchdogError,
      watchdog: {
        alive: watchdog.alive,
        pid: watchdog.heartbeat?.pid ?? runtime.watchdogPid,
        state: watchdog.heartbeat?.state ?? '',
        heartbeatAt: watchdog.heartbeat?.heartbeatAt ?? '',
        ageMs: watchdog.ageMs,
      },
      resume: {
        pending: (() => {
          const marker = readJson(resumePath, null)
          return Array.isArray(marker?.sessions) ? marker.sessions.length : 0
        })(),
        delivered: runtime.resumeDelivered,
      },
      stateDir,
      logsDir,
      logsDirCandidates: logsDirCandidates(cfg),
      platform: process.platform,
      platformLabel: IS_WIN ? 'Windows' : IS_MAC ? 'macOS' : 'Linux',
      launchers: launcherChoices(),
      watchdogScript: WATCHDOG_SCRIPT,
      appExe: runtime.appExe,
      appArgs: runtime.appArgs,
      appBundle: runtime.appBundle,
      desktopHost: runtime.desktopHost,
      config: cfg,
    }
  }

  // ---------------------------------------------------------------- feedback session

  function feedbackPrompt(record) {
    const files = record.files.map((file) => `- ${join(record.dir, file.name)} (${file.bytes} bytes)`).join('\n')
    return [
      '你正在帮用户向 DeepSeek 官方反馈一次 DSH 桌面端崩溃。请先读取下面崩溃记录目录里的所有文件，然后再动笔。',
      '',
      `记录目录：${record.dir}`,
      '文件清单：',
      files,
      '',
      '请输出以下部分（中文）：',
      '1. 问题标题：一句话，包含 DSH 版本、崩溃类型（renderer/host）、关键错误。',
      '2. 问题描述：我做/发生了什么/我期待什么，按这个顺序写清楚；引用日志里的关键报错，但不要整段粘贴。',
      '3. 复现步骤：能复现就写步骤，不能复现就写“偶发”，并说明发生频率与当时的内存占用。',
      '4. 环境：DSH 版本、Electron、Node、系统版本、内存总量与提交上限（记录里都有）。',
      '5. 日志要点：摘录最关键的 3-6 行原文，保留原始报错骨架。',
      '6. 需要上传的文件：列出绝对路径，按重要性排序。',
      '',
      '脱敏要求（必须遵守）：项目名、磁盘路径、用户名、业务词换成占位符；但标点、括号、统计数据和报错骨架必须原样保留。输出要能直接粘贴提交。',
      '',
      '最后再给一段“可直接粘贴的纯文本”，把上面内容合成为官方反馈表单能用的版本。',
    ].join('\n')
  }

  async function createFeedbackSession(record) {
    const controller = ctx.get('sessionController')
    if (!controller || typeof controller.create !== 'function') throw new Error('sessionController 不可用')
    const registry = ctx.get('workspaceRegistry')
    const snapshot = record.meta?.session ?? {}
    let recentCwd = ''
    try {
      if (typeof controller.list === 'function') {
        const list = await controller.list({}, AbortSignal.timeout(5000))
        const items = Array.isArray(list?.items) ? list.items : []
        const withCwd = items.find((item) => typeof item?.cwd === 'string' && item.cwd !== '')
        recentCwd = withCwd?.cwd ?? ''
      }
    } catch {
      recentCwd = ''
    }
    const cwd = cfg.feedbackWorkspacePath
      || snapshot?.active?.sessions?.find?.((session) => session?.running && session.cwd)?.cwd
      || recentCwd
      || ctx.get('workingDirectory')?.defaultDirectory
      || process.cwd()
    let workspaceId = ''
    if (registry && typeof registry.resolveByPath === 'function') {
      const existing = await registry.resolveByPath(cwd)
      if (existing) workspaceId = String(existing.id ?? existing.workspaceId ?? '')
      else if (typeof registry.create === 'function') {
        const created = await registry.create(cwd, 'DSH 崩溃反馈')
        workspaceId = String(created?.id ?? created?.workspaceId ?? '')
      }
    }
    const created = await controller.create(workspaceId === '' ? { cwd } : { workspaceId })
    const sessionId = String(created?.sessionId ?? '')
    if (sessionId === '') throw new Error('会话创建失败：没有返回 sessionId')
    await promptSession(sessionId, feedbackPrompt(record))
    return { sessionId, workspaceId }
  }

  // ---------------------------------------------------------------- http

  function ownOrigin() {
    try {
      return ctx.webServer.getOrigin()
    } catch {
      return undefined
    }
  }

  function readableOrigin(req) {
    const origin = req.headers.origin
    if (typeof origin !== 'string' || origin.length === 0) return undefined
    const own = ownOrigin()
    if (own !== undefined && origin === own) return origin
    if (origin.startsWith('dsh-app://')) return origin
    return null
  }

  function sendJson(res, status, body, origin) {
    const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
    if (origin !== undefined && origin !== null) {
      headers['access-control-allow-origin'] = origin
      headers.vary = 'origin'
    }
    res.writeHead(status, headers)
    res.end(JSON.stringify(body))
  }

  function readBody(req, limit = 64 * 1024) {
    return new Promise((resolve, reject) => {
      let size = 0
      const chunks = []
      req.on('data', (chunk) => {
        size += chunk.length
        if (size > limit) {
          reject(new Error('request body too large'))
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      req.on('error', reject)
    })
  }

  async function handle(req, res) {
    const origin = readableOrigin(req)
    if (origin === null) {
      sendJson(res, 403, { ok: false, code: 'origin', message: 'cross-origin request refused' })
      return
    }
    if (req.headers['x-dsh-crash-guard'] !== '1') {
      sendJson(res, 400, { ok: false, code: 'header', message: 'missing x-dsh-crash-guard header' }, origin)
      return
    }
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname.startsWith(ROUTE) ? url.pathname.slice(ROUTE.length) || '/' : url.pathname
    const method = req.method ?? 'GET'
    try {
      if (method === 'GET' && path === '/status') {
        sendJson(res, 200, statusSnapshot(), origin)
        return
      }
      if (method === 'GET' && path === '/records') {
        sendJson(res, 200, { ok: true, items: listRecords() }, origin)
        return
      }
      if (method === 'GET' && path === '/config') {
        sendJson(res, 200, { ok: true, config: cfg }, origin)
        return
      }
      const recordMatch = /^\/records\/([^/]+)(?:\/(reveal|delete|feedback|resume))?$/.exec(path)
      if (recordMatch) {
        const id = safeRecordId(recordMatch[1])
        if (id === '') {
          sendJson(res, 400, { ok: false, code: 'record-id', message: 'invalid record id' }, origin)
          return
        }
        const action = recordMatch[2] ?? ''
        if (method === 'GET' && action === '') {
          const record = readRecord(id)
          if (record === null) {
            sendJson(res, 404, { ok: false, code: 'not-found', message: 'record not found' }, origin)
            return
          }
          sendJson(res, 200, { ok: true, record }, origin)
          return
        }
        if (method === 'POST' && action === 'reveal') {
          const dir = join(recordsDir, id)
          if (!existsSync(dir)) {
            sendJson(res, 404, { ok: false, code: 'not-found', message: 'record not found' }, origin)
            return
          }
          try {
            const [command, args] = IS_WIN
              ? ['explorer.exe', [dir]]
              : IS_MAC
                ? ['open', [dir]]
                : ['xdg-open', [dir]]
            spawn(command, args, { detached: true, stdio: 'ignore' }).unref()
          } catch (error) {
            sendJson(res, 500, { ok: false, code: 'reveal', message: String(error?.message ?? error) }, origin)
            return
          }
          sendJson(res, 200, { ok: true }, origin)
          return
        }
        if (method === 'POST' && action === 'delete') {
          const dir = join(recordsDir, id)
          try {
            rmSync(dir, { recursive: true, force: true })
          } catch (error) {
            sendJson(res, 500, { ok: false, code: 'delete', message: String(error?.message ?? error) }, origin)
            return
          }
          sendJson(res, 200, { ok: true }, origin)
          return
        }
        if (method === 'POST' && action === 'feedback') {
          const record = readRecord(id)
          if (record === null) {
            sendJson(res, 404, { ok: false, code: 'not-found', message: 'record not found' }, origin)
            return
          }
          const created = await createFeedbackSession(record)
          sendJson(res, 200, { ok: true, ...created }, origin)
          return
        }
        if (method === 'POST' && action === 'resume') {
          const record = readRecord(id)
          if (record === null) {
            sendJson(res, 404, { ok: false, code: 'not-found', message: 'record not found' }, origin)
            return
          }
          const sessions = record.meta?.resume?.sessions
          if (!Array.isArray(sessions) || sessions.length === 0) {
            sendJson(res, 400, { ok: false, code: 'no-session', message: '该记录没有可续跑的会话' }, origin)
            return
          }
          for (const sessionId of sessions) {
            try {
              await promptSession(String(sessionId), DEFAULT_CONTINUE_PROMPT.replace('{recordDir}', record.dir).replace('{error}', String(record.meta?.error ?? '')))
              markRecordResumeDelivered(id)
            } catch (error) {
              sendJson(res, 500, { ok: false, code: 'resume', message: String(error?.message ?? error) }, origin)
              return
            }
          }
          sendJson(res, 200, { ok: true }, origin)
          return
        }
      }
      if (method === 'POST' && path === '/restart') {
        const watchdog = watchdogAlive()
        if (!watchdog.alive) {
          rmSync(join(stateDir, 'stop'), { force: true })
          startWatchdog()
        }
        writeJson(join(stateDir, 'restart-now.json'), { requestedAt: new Date().toISOString(), manual: true })
        sendJson(res, 200, { ok: true, queued: true, watchdogAlive: watchdog.alive }, origin)
        return
      }
      if (method === 'POST' && path === '/config') {
        const raw = await readBody(req)
        let body = {}
        try {
          body = JSON.parse(raw)
        } catch {
          sendJson(res, 400, { ok: false, code: 'json', message: 'invalid JSON body' }, origin)
          return
        }
        if (body?.resetGiveUp === true) {
          try {
            writeFileSync(journalPath, '', 'utf8')
          } catch {
            /* best effort */
          }
        }
        const next = { ...cfg }
        const bodyObject = body !== null && typeof body === 'object' ? body : {}
        for (const key of Object.keys(cfg)) {
          if (!(key in bodyObject)) continue
          const value = bodyObject[key]
          if (key === 'continuePrompt') next[key] = typeof value === 'string' && value.trim() !== '' ? value : DEFAULT_CONTINUE_PROMPT
          else if (typeof cfg[key] === 'boolean') next[key] = value === true
          else if (key === 'feedbackWorkspacePath' || key === 'desktopLogsDir') next[key] = typeof value === 'string' ? value : cfg[key]
          else if (key === 'launcher') next[key] = ['auto', 'scheduled-task', 'explorer', 'spawn'].includes(value) ? value : cfg.launcher
          else next[key] = clampInt(value, cfg[key], 0, key === 'keepRecords' ? 500 : key === 'maxStartupCrashes' ? 10 : 3600)
        }
        writeJson(settingsPath, next)
        cfg = effectiveConfig(config, next)
        // Restart the watchdog so interval / autoRestart / launcher changes apply.
        try {
          writeFileSync(join(stateDir, 'stop'), new Date().toISOString(), 'utf8')
        } catch {
          /* best effort */
        }
        setTimeout(() => {
          startWatchdog()
          void deliverResume('config-change')
        }, 2500).unref?.()
        sendJson(res, 200, { ok: true, config: cfg }, origin)
        return
      }
      sendJson(res, 404, { ok: false, code: 'not-found', message: `${method} ${path} is not a crash-guard route` }, origin)
    } catch (error) {
      log(`${method} ${path} failed: ${error?.message ?? error}`)
      sendJson(res, 500, { ok: false, code: 'internal', message: String(error?.message ?? error) }, origin)
    }
  }

  // ---------------------------------------------------------------- mount

  ctx.effect(() => {
    if (cfg.enabled) startWatchdog()
    const timer = setTimeout(() => {
      if (cfg.enabled) void deliverResume('startup')
    }, cfg.resumeDelayMs)
    timer.unref?.()
    return () => {
      clearTimeout(timer)
      if (flushTimer !== null) clearTimeout(flushTimer)
      try {
        flushActive()
      } catch {
        /* best effort */
      }
      try {
        writeFileSync(join(stateDir, 'stop'), new Date().toISOString(), 'utf8')
      } catch {
        /* best effort */
      }
    }
  }, 'crash-guard: watchdog')

  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: ROUTE, handler: handle }), 'crash-guard: routes')

  log(`ready: platform=${process.platform} state=${stateDir} logs=${logsDir || '(not detected)'} app=${appExe}${appArgs === '' ? '' : ` ${appArgs}`} desktop=${runtime.desktopHost} launcher=${cfg.launcher} elevated=${runtime.hostElevated}`)
}
