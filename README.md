# dsh-crash-guard

English · [简体中文](README.zh-CN.md)

A crash supervisor for **DeepSeek Harness Desktop**: it notices when the app dies, keeps a full record of the crash, restarts the app, and puts the interrupted conversation back on track.

- **Records** every crash the desktop shell reports, in a page under *Settings → Crash records* (DSH 0.2.2+; also reachable from the Plugins page)
- **Restarts** the app automatically from a watchdog that outlives it (Windows scheduled task / POSIX detached process)
- **Resumes** the conversation that was running when the app died (`sessionController.prompt`, `queue` mode)
- **Gives up after three startup crashes** instead of looping forever, resettable from the page
- **Drafts a report**: one click opens a feedback conversation that reads the record and writes a sanitized issue description

Works on **Windows** and **macOS** (and best-effort on Linux), with DSH Desktop.

```
DSH Desktop crashes ──► crash-<time>-<source>.log ──► watchdog
                                                        │
                            archive record ◄────────────┤
                            resume marker ◄─────────────┤
                                                        ├──► kill app tree
                                                        └──► relaunch app
                                                                  │
                                              new host ◄──────────┘
                                                   │
                                     deliver "continue" into the
                                     interrupted session
```

## Install

Install this directory as a local bundle — **Plugins → Add plugin → local directory**, or:

```
dsh plugin --profile desktop add link:/path/to/dsh-crash-guard
```

Then restart DSH once. The plugin appears as **Crash guard** and adds the *Crash records* page/tab.

## How a crash is found

The desktop shell is the only thing that can observe a dead host or renderer, and it writes a report to `app.getPath('logs')` before showing its own recovery dialog:

| Platform | Crash report directory |
|---|---|
| Windows | `%APPDATA%\@deepseek-ai\dsh-desktop\logs` |
| macOS | `~/Library/Logs/<app name>` (candidates: `DeepSeek Harness`, `DSH Desktop`, `@deepseek-ai/dsh-desktop`) |

Report names look like `crash-2026-11-28T02-14-35-644Z-host.log`; the source is one of `host`, `web-boot`, `renderer`, `main`. The plugin never hooks the process, reads no memory, and only consumes these files.

On macOS the directory only exists after the first crash, and its name depends on the build, so the watchdog re-scans `~/Library/Logs` while it runs and watches every app-looking directory that holds crash reports.

## How the watchdog outlives the crash

The watchdog is a separate process. It reads one JSON payload and writes one heartbeat into the plugin's state directory; command files (`stop`, `restart-now.json`) steer it.

| Platform | Launcher | Why |
|---|---|---|
| Windows | `scheduled-task` (preferred), `explorer`, `spawn` | Chromium puts the app in a job object, so plain children die with it. A scheduled task lives outside the job and can also stop an elevated app. |
| macOS / Linux | `spawn` (detached) | POSIX `setsid()` gives the child its own session, so it survives the app being killed. One launcher is enough. |

On macOS the watchdog runs on the runtime the app already ships (`DSH_NODE_EXECUTABLE` with `ELECTRON_RUN_AS_NODE=1`, or `process.execPath`), so it needs no system Node.js.

When Check-in succeeds the page shows `watchdog: pid …`; if the heartbeat goes stale the page offers **Restart now**, which starts it again.

## Crash-loop protection

- Each record stores `uptimeMs = crash time − host boot time`.
- `uptimeMs < startupWindowSeconds × 1000` (default 60 s) or `phase: startup` → startup crash.
- `maxStartupCrashes` (default 3) consecutive startup crashes → no automatic restart, the page shows *gave up* and offers re-enable.

## Resume

Before restarting, the watchdog writes `resume.json` with the sessions that were `running` (falling back to the last active session when the flag lagged behind a fresh turn). After the new host boots, the plugin waits `resumeDelayMs` and delivers a continue prompt with `mode: 'queue'`, retrying `resumeRetries` times. The host writes `active.json` synchronously on `turn/start`, `turn/end` and `agent/status`, so the snapshot is accurate at crash time.

Manual restarts use a different prompt than crash restarts. Delivered prompts flip the record's `resume.delivered` flag, so the page stops saying *pending* (待投递) and shows *delivered* (已投递).

## Records page

*Settings → Crash records* (or the plugins page): status strip (watchdog, launcher, platform, elevation, startup-crash count, resume state), records newest first, and per record — environment, raw crash report, file list, session excerpt. Actions: open folder, delete, deliver resume again, restart again, create feedback conversation.

Each record directory contains:

```
records/<id>/
  crash.log             copy of the desktop report
  meta.json             source, error, uptime, memory, top processes, active sessions, restart/resume results
  system-events.txt     macOS: top processes + DiagnosticReports; Windows: System/Application event log
  session-excerpt.json  active.json + last message at crash time
  README.txt            human-readable summary
```

## Configuration

Values come from the bundle entry's `config` and from `settings.json` saved by the page (the page wins).

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | master switch |
| `autoRestart` | `true` | restart after a crash |
| `startupWindowSeconds` | `60` | startup-crash window |
| `maxStartupCrashes` | `3` | consecutive startup crashes before giving up |
| `pollIntervalMs` | `1500` | watchdog poll interval |
| `restartDelayMs` | `3000` | wait after detection before acting |
| `resumeAfterRestart` | `true` | deliver the continue prompt |
| `resumeDelayMs` | `10000` | wait for the new host to be ready |
| `resumeRetries` | `6` | delivery attempts |
| `resumeMaxSessions` | `3` | sessions to resume at most |
| `continuePrompt` | built-in | continue text, supports `{recordDir}`, `{error}` |
| `keepRecords` | `50` | records retained |
| `feedbackWorkspacePath` | `''` | workspace for the feedback conversation (empty = crashed session's cwd) |
| `desktopLogsDir` | `''` | crash report directory (empty = auto-detect) |
| `launcher` | `auto` | Windows: `auto` / `scheduled-task` / `explorer` / `spawn`; macOS: `spawn` |
| `strictCrashLogOnly` | `false` | `true`: only a crash report counts as a crash; `false`: when the shell disappears, wait 8 s for a late report before treating it as a normal quit (`watchdog.mjs`; the Windows watchdog exits immediately) |

## Data and cleanup

```
$DSH_HOME/storages/dsh-crash-guard/
  state.json            this boot's snapshot
  watchdog.json         watchdog heartbeat (pid / state / timestamps)
  watchdog.log          watchdog log
  watchdog.mjs          watchdog (macOS/Linux, copied from the plugin)
  watchdog.ps1          watchdog (Windows, copied from the plugin)
  watchdog-payload.json
  crashes.jsonl         startup-crash journal
  active.json           active sessions, written synchronously at turn boundaries
  session-snapshot.json last user/assistant message
  resume.json           pending continue marker
  settings.json         page-saved configuration
  records/<id>/         one directory per crash
```

Delete the directory to drop the plugin's own data; crash reports still sitting in the desktop logs directory are imported again as *historical* records on the next boot. On Windows, a `dsh-crash-guard` scheduled task is left behind when you use that launcher:

```powershell
Unregister-ScheduledTask -TaskName 'dsh-crash-guard' -Confirm:$false
```

## Limitations

- **Restart only works in DSH Desktop.** Under `dsh web` the parent process is your terminal, so the watchdog is not started and the page says so; records and manual actions still work.
- **Same user only.** The watchdog cannot stop or relaunch an app owned by another user (no elevation path on macOS; Windows falls back to `spawn`).
- **Restarting costs a few seconds** of the window; in-flight streaming output is cut and reconnected through the continue prompt. Before relaunching, the watchdog clears a single-instance lock left by the killed app (only when its owner pid is gone) and strips its own host-only environment (`ELECTRON_RUN_AS_NODE`, `DSH_SESSION_ID`, `DSH_WEB_URL`, …) — without that, the new instance starts as Node or quits within milliseconds.
- **Screenshots are not captured** — add them yourself when filing feedback.
- **Detection is poll-based**: crash to relaunch takes about `restartDelayMs + one poll` (3–5 s by default).
- The watchdog is not restarted when it dies; the page shows a stale heartbeat and **Restart now** brings it back.

## Development

```bash
node test/watchdog-smoke.mjs       # detect → archive → resume marker → kill → relaunch (18 checks)
node test/watchdog-loop-guard.mjs  # third consecutive startup crash refuses to restart (7 checks)
node test/relaunch-darwin.mjs      # macOS only: kills a stand-in .app, expects `open -a` to bring it back (9 checks)
node --check index.js && node --check client.js
```

The smoke and loop-guard tests drive the real `watchdog.mjs` against a fake app and synthetic crash reports. The macOS relaunch test builds a throwaway `.app` bundle and verifies two things that are easy to get wrong: the relaunch really goes through LaunchServices, and the pid reported as the restarted app is a live app process — not the watchdog itself, which shares the app's Electron binary. Add `--keep` to inspect a fixture.

## Verified on

macOS 26.7.3 (arm64), DSH 0.2.3-alpha.2: the real desktop app was killed with `SIGKILL` while a turn was running. The watchdog archived the report, killed the process tree, cleared the stale instance lock, relaunched the app through LaunchServices about 6 s later (method `open`, verified app pid), and the restarted plugin delivered the continue prompt 10 s after that. The conversation resumed on its own, with no manual action.

Earlier runs of the same test exposed three real bugs that only a live app could show, all now fixed and covered by tests: an executable path containing a space (`/Applications/DeepSeek Harness.app/...`), the watchdog counting itself as "the app came back" because it runs on the app's Electron binary, and the relaunched app inheriting `ELECTRON_RUN_AS_NODE=1` from the `open` environment, which made it start as Node and exit instantly.

## License

[MIT](LICENSE)
