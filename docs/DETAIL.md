# 崩溃守护（dsh-crash-guard）

记住每一次 DSH 桌面端崩溃；能自动回来就自动回来，回来不了就把现场留好，方便反馈。

自动重启与续跑只在 DSH Desktop 中成立：Windows 走计划任务（必要时退回 `spawn`），macOS / Linux 走 POSIX 分离进程。安装步骤与配置项速查见 [README.zh-CN.md](../README.zh-CN.md)（英文：[README.md](../README.md)）。

## 它做什么

1. **记录**：监视桌面壳的崩溃报告目录，任何新的 `crash-*.log` 都会归档成一条记录（崩溃文本、环境、内存、Top 进程、平台相关的系统旁证、崩溃时的会话摘要）。每次启动还会把目录里尚未归档的历史崩溃补进来，在页面上标为「历史」。
2. **自动重启**：检出崩溃后，杀掉残留的 DSH 进程树，按原启动参数重新拉起应用。桌面壳自己的恢复对话框不再需要人工点。Windows 用计划任务（`scheduled-task`，失败退回 `spawn`）启动守护进程，macOS / Linux 用分离进程，两者都活在应用之外。
3. **续跑**：重启前把「崩溃时正在跑的会话」写进恢复标记；新宿主就绪后用 `sessionController.prompt` 往那个会话投一条「继续」，让 AI 接着做没做完的事。
4. **崩溃循环保护**：启动后 60 秒内崩溃算一次「启动期崩溃」；连续 3 次则放弃自动重启（只记录），在页面上显示并允许重新启用。两个数字都可配。
5. **反馈**：在「设置 → 崩溃记录」里，一条记录可以一键创建新会话，AI 读取记录目录后生成脱敏的「问题描述」、复现步骤、日志要点和需要上传的文件清单。

## 崩溃是怎么被发现的

DSH 桌面壳是唯一能观察宿主或渲染进程死亡的一方。它捕获渲染进程消失、web 启动失败和主进程崩溃，在弹出恢复对话框之前把现场写到 `app.getPath('logs')` 下的 `crash-<时间戳>-<source>.log`。source 是 `host`、`web-boot`、`renderer`、`main` 之一。文件名里的 `:` 和 `.` 换成 `-`，形如 `crash-2026-11-28T02-14-35-644Z-host.log`。

| 平台 | 崩溃报告目录 |
|---|---|
| Windows | `%APPDATA%\@deepseek-ai\dsh-desktop\logs` |
| macOS | `~/Library/Logs/<app name>`，候选为 `DeepSeek Harness`、`DSH Desktop`、`@deepseek-ai/dsh-desktop`、`dsh-desktop` |
| Linux（尽力而为） | `$XDG_STATE_HOME/dsh-desktop/logs` |

插件不读进程内存、不做 hook，只读这些已落盘的报告；`desktopLogsDir` 显式指定时以它为先。

macOS 上这个目录要到第一次崩溃才被创建，名字还取决于构建，所以 `watchdog.mjs` 不只认候选路径：它每隔约 20 次轮询重扫一遍 `~/Library/Logs`，凡是目录名里带 `dsh` / `deepseek` / `harness`、且放着 `crash-*.log` 的，都加进监视列表。

守护进程每隔 `pollIntervalMs` 检查一次：新的崩溃日志、桌面壳进程是否还在、命令文件（停止 / 立即重启）。它是唯一在崩溃后还活着的部分，所以它负责决策与重启。

### shell 进程消失之后

只看崩溃日志不够：Electron 主进程自己崩掉时，可能还没来得及写报告。所以守护进程还要判断「应用是死了还是正常退出」：

- **macOS / Linux**：跟踪的 shell 进程消失后，`watchdog.mjs` 先等 `crashLogGraceMs`（默认 8000 ms；`strictCrashLogOnly: true` 时为 0）让迟到的报告落盘。等到报告 → 当崩溃处理；什么也没等到 → 当正常退出，守护进程自行结束。
- **Windows**：`watchdog.ps1` 在 shell 消失且没有重启请求时直接按正常退出收尾（目前没有这段宽限等待）。如果这份崩溃报告当时已经落盘或随后才落盘，下次启动时插件回填历史记录会把它归档，记录里标为「历史」，不触发自动重启。

## 守护进程怎么活过崩溃

守护进程是独立进程。启动时读一份 JSON payload（`watchdog-payload.json`），运行期间往状态目录写心跳 `watchdog.json`，并用命令文件接受指示：`stop` 让它在下一轮退出，`restart-now.json` 请求一次手动重启。两种平台共用这一套协议，差别只在「怎么启动它」和「怎么拉起应用」。

### Windows：`watchdog.ps1` + `watchdog-launch.ps1`

Windows 上桌面宿主在 Chromium 的 job object 里，普通子进程会随应用一起被杀。所以 Windows 侧由 `watchdog-launch.ps1` 挑一条能活在 job 之外的路：

| launcher | 说明 |
|---|---|
| `scheduled-task`（首选） | 创建名为 `dsh-crash-guard` 的 Windows 计划任务（当前用户、交互式登录、`RunLevel Highest`，注册失败退回 `Limited`），由计划任务启动守护进程。它不在 DSH 的 job 里，也能在 DSH 以管理员运行时结束它。触发器设在十年后的一个时间点、只由插件手动触发；启动器会等心跳确认（最多 25 秒）。 |
| `explorer`（可选，默认不启用） | 生成 `.lnk` 交给 explorer 启动。能活过重启，但以普通权限运行：DSH 以管理员运行时可能杀不掉它。部分机器上 explorer 打开 `.lnk` 会弹出「没有关联应用」的系统对话框，所以 `auto` 不再自动走这条路，只有在配置里明确写 `launcher: explorer` 时才用。 |
| `spawn` | 直接子进程，保底用；它仍在 Chromium 的 job 里，应用崩溃时会一起退出，只适合 `dsh web` 或调试。 |

`auto` 的顺序是 `scheduled-task` → `spawn`。

> 维护注意：`watchdog.ps1` 和 `watchdog-launch.ps1` 必须保持**纯 ASCII**。Windows PowerShell 5.1 会把无 BOM 的 UTF-8 脚本按本地 ANSI 解码，脚本里出现中文会直接解析失败（计划任务退出码 1），所以提示词一律放在 payload（UTF-8 JSON，按 `-Encoding UTF8` 读取）里。

**系统改动**：使用 `scheduled-task` 时会在任务计划程序里留下一个 `dsh-crash-guard` 任务。禁用插件或换用其他启动方式不会自动删任务；卸载前可执行：

```powershell
Unregister-ScheduledTask -TaskName 'dsh-crash-guard' -Confirm:$false
```

### macOS / Linux：`watchdog.mjs`

macOS 没有 job object：进程脱离父会话之后就是自己的会话。插件把 `watchdog.mjs`（纯 Node ESM，无第三方依赖）复制到状态目录，用 `spawn(..., { detached: true })` 启动它，POSIX 上即 `setsid()`；应用被杀死，它照旧活着。

它跑在应用自带的运行时上：优先用 `DSH_NODE_EXECUTABLE` 并带上 `ELECTRON_RUN_AS_NODE=1`，否则用 `process.execPath`。因此目标机器不需要装系统 Node.js。

macOS 上守护进程做三件事：

- **找到应用**：用 `ps -o command= -p <ppid>` 读桌面壳进程的命令行；如果可执行文件名不含路径（PATH 启动的裸 `node`），用 `which` 解析出绝对路径。
- **杀掉应用**：命中条件是精确的完整命令行（`appExe` + `appArgs`），再加上 `.app` bundle 内的所有进程（Electron 的 helper 会自己换父进程）。先 SIGTERM，最多等约 1.5 秒，剩下的升级 SIGKILL。shell pid 不可用时它不按 pid 猜进程树，只保留精确命令行与 bundle 前缀的匹配，绝不把 pid 0 当目标。
- **拉起应用**：先清掉上一次实例留下的单实例锁，再等 1.5 秒让 LaunchServices 忘掉刚被杀的实例，然后用 `open -a <bundle.app>` 启动（不用 `-n`：强制新实例会和单实例锁打架）；随后在 12 秒内轮询进程表，找到进程后再观察 2.5 秒，确认它还活着才算成功。最多试 3 次，前两次走 `open -a`，第三次退回直接 `spawn` 可执行文件。
- **环境变量**：守护进程自己就是用应用自带的 Electron 二进制、以 `ELECTRON_RUN_AS_NODE=1` 跑的，而 macOS 的 `open` 会把调用者的环境原样传给被拉起的应用。不清理的话，重新拉起的 DSH 会以「Node 模式」启动，几毫秒内以退出码 0 结束——现象就是 Dock 图标弹一下又消失、日志里什么都没有。因此拉起前会剥掉 `ELECTRON_RUN_AS_NODE`、`DSH_SHELL`、`DSH_SESSION_ID`、`DSH_WEB_URL`、`DSH_CRASH_GUARD_DESKTOP_HOST` 这些只属于旧宿主的变量，其余环境（含 `DSH_HOME`）保持不变。
- **单实例锁**：Electron 的单实例锁是 `~/Library/Application Support/<app name>/SingletonLock` 这个**悬空符号链接**（目标不是文件，而是 `主机名-pid`），因此不能用 `existsSync` 判断，必须 `lstat`/`readlink`。被 SIGKILL 的应用不会清理它，新实例读到一个「已死」的 pid 时可能直接 `app.quit()`（退出码 0、约 100 ms 就结束），现象就是「调了 open 但什么也没发生」。守护进程在每次拉起前检查锁记录的 pid：进程已死（或不存在）才删除 `SingletonLock` 与 `SingletonSocket`；只要 owner 还活着就绝不动它，避免放进第二个实例。
- **进程识别**：应用主进程按完整命令行精确匹配（`appExe + appArgs`）；脚本形式启动的应用则匹配 `<解释器> <路径>`；同时用 `realpath` 处理 macOS 把 `/var` 解析成 `/private/var` 的情况。守护进程自己也是用应用自带的 Electron 二进制跑的，命令行同样以应用路径开头，所以一律按脚本路径排除自己——否则会把守护进程误认成「应用已回来」（这个 bug 真实发生过：记录里的 `newPid` 曾等于守护进程自己的 pid）。
- **不重复拉起**：每次重试前先看应用是不是已经起来了；若已经起来了就直接记为成功，避免开出两个窗口。

Linux 用同一份 `watchdog.mjs`，拉起时不经过 `open`，直接 `spawn` 可执行文件；这是尽力而为的支持。

重启本身最多尝试 3 次，结果（是否杀掉、是否拉起、新 pid、方式、错误）写进那条记录的 `meta.json`；手动重启若没有对应记录，就只留在心跳里。自动重启成功后，这一轮守护进程会自行退出；新宿主启动时插件会起新的一份。

## 崩溃循环保护

- 每次崩溃记录 `uptimeMs = 崩溃时间 - 本次宿主启动时间`。
- `uptimeMs < startupWindowSeconds * 1000`（默认 60 秒）或崩溃日志 `phase: startup` → 记为启动期崩溃。
- 连续启动期崩溃达到 `maxStartupCrashes`（默认 3）→ 本次不再自动重启，页面显示「已放弃自动重启」，可点「重新启用」清空计数。
- 连续计数看的是 `crashes.jsonl` 末尾连续几条启动期崩溃；中途有一次稳定运行后的崩溃，就打断这条链，计数归零。

## 重启后的「继续」

恢复标记 `resume.json` 只包含崩溃时 `running=true` 的会话（最多 `resumeMaxSessions` 个，按 `lastAt` 从近到远）。一个都没有时，会用 `activeSessionId` 兜底——`running` 标志可能比新起的一轮慢一拍。新宿主启动后等待 `resumeDelayMs`，用 `mode: 'queue'` 投递，避免打断正在跑的一轮；投递成功才删掉标记里的这一条，全部投递完就删掉文件，失败每 3 秒重试一次，总共 `resumeRetries + 1` 次。你也可以在记录页点 **投递「继续」** 手动补一次。

投递成功时，插件会把对应记录 `meta.json` 里的 `meta.resume.delivered` 置为 `true` 并记下 `deliveredAt`；页面上的「待投递」随之变成「已投递」。手动重启与崩溃重启用的是不同措辞的提示词：崩溃重启的模板支持 `{recordDir}` 与 `{error}`，手动重启的那条写明「刚才 DSH 被手动重启」。

为了让崩溃那一刻的 `running` 可信，宿主在 `turn/start`、`turn/end`、`agent/status` 变化时**立即**把 `active.json` 写盘（不节流）。

## 兼容性：页面注册在哪个 slot

DSH **0.2.2-rc.3** 移除了「设置 → 内置插件」以及它背后的 `@deepseek-ai/dsh-client-ui-settings-plugins`、`@deepseek-ai/dsh-client-ui-settings-plugin-inventory` 两个包，`settings.plugins.tab` slot 也一并删除（见官方 `docs/upgrade-guide/v0.2.2-rc.3/settings-section-plugins-page/`）。注册到那个 slot 的插件会被**静默忽略**：不报错，页面上什么也不出现。

本插件注册的是 `settings.section`（`id: crash-guard`、`order: 46`、`label` 走 locale），因此：

- 在 **0.2.3** 上，它直接出现在设置左侧导航里（「崩溃记录」）；
- 在更早的 0.2.x 上同样有效，因为 `settings.section` 一直存在，只是从「内置插件」标签变成独立分区；
- 在「插件」页面里，同一个 bundle 上也会显示这一个分区（官方行为：该 bundle 没有自己的 `plugins.row.config` / `plugins.bundle.config` 时，插件页复用 `settings.section` 条目）。

## 记录页与反馈会话

页面位置：**设置 → 崩溃记录**（DSH 0.2.2-rc.3 起「设置 → 内置插件」被官方移除，插件改为注册 `settings.section`；同一个页面也会出现在「插件」页面里对应的 bundle 上）。状态条显示自动重启、重启后续跑、启动期崩溃计数、启动方式、平台（Windows / macOS / Linux）、权限与守护进程心跳；设置里的启动方式下拉只列该平台真正可用的选项，macOS / Linux 上是 `auto` / `spawn`，Windows 上还有 `scheduled-task` 与 `explorer`。宿主不是 DSH Desktop 时，页面顶部会提示「当前宿主不是 DSH Desktop：可以查看与记录崩溃，但自动重启需要桌面端」。

列表按时间倒序，列出来源、错误、运行时长、重启结果、续跑状态；「历史」是启动时回填的记录，「启动期」是启动期崩溃。详情里能看环境、崩溃原文、文件清单和崩溃时的会话，并可打开记录目录、删除、补投「继续」、再试一次重启。

每条记录目录里是：

- `crash.log` —— 桌面壳报告的副本（归档前会反复读几次、最多约 4 秒，给桌面壳把诊断写完的时间）。
- `meta.json` —— source、phase、错误行、`uptimeMs`、是否启动期崩溃、内存与 Top 进程、活动会话、重启与续跑结果。
- `system-events.txt` —— Windows：最近 15 分钟 System 日志里的资源耗尽事件（ID 2004）和 Application 日志里的 Application Error / Windows Error Reporting 摘录；macOS：内存、RSS 前 10 的进程，以及最近 30 分钟 `~/Library/Logs/DiagnosticReports` 里与本应用相关的条目（没有该目录时写「不可用」）。
- `session-excerpt.json` —— 崩溃时的 `active.json` 与最后一条用户/助手消息。
- `README.txt` —— 人读的摘要。

「创建反馈会话」会在 `feedbackWorkspacePath`（若配置了）、崩溃时正在跑的会话目录、最近一次会话目录之间依次取一个作为工作区，新建会话并投递提示词，要求 AI：

- 先读记录目录里的全部文件；
- 输出问题标题、问题描述、复现步骤、环境、日志要点、需要上传的文件清单；
- 按脱敏要求处理（项目名/路径/用户名/业务词换占位符，标点、括号、统计数据和报错骨架原样保留）；
- 最后给一段可直接粘贴的纯文本。

截图不会自动生成：把记录目录里的日志和你的截图一起上传到官方反馈表单即可。

## 配置项

配置来自两处，后者覆盖前者：插件条目的 `config` 与状态目录里的 `settings.json`（页面「设置」保存到这里）。页面上改任何一项，插件都会先让旧守护进程收工，再按新参数拉起一份。

| 键 | 默认 | 含义 |
|---|---|---|
| `enabled` | true | 总开关 |
| `autoRestart` | true | 崩溃后自动重启 |
| `startupWindowSeconds` | 60 | 启动期窗口 |
| `maxStartupCrashes` | 3 | 连续启动期崩溃上限 |
| `pollIntervalMs` | 1500 | 守护轮询间隔 |
| `restartDelayMs` | 3000 | 检出后等待再动手 |
| `resumeAfterRestart` | true | 重启后投「继续」 |
| `resumeDelayMs` | 10000 | 重启后等待宿主就绪 |
| `resumeRetries` | 6 | 投递重试次数 |
| `resumeMaxSessions` | 3 | 最多恢复几个会话 |
| `continuePrompt` | 内置模板 | 「继续」提示词，支持 `{recordDir}`、`{error}` |
| `keepRecords` | 50 | 记录保留条数 |
| `feedbackWorkspacePath` | '' | 反馈会话目录，空=优先用崩溃会话目录 |
| `desktopLogsDir` | '' | 崩溃日志目录，空=自动探测 |
| `launcher` | auto | Windows：auto / scheduled-task / explorer / spawn；macOS / Linux：auto / spawn |
| `strictCrashLogOnly` | false | `true`：只把有崩溃报告的退出当崩溃；`false`：shell 消失后先等 8 秒的迟到报告（`watchdog.mjs`） |

## 数据位置

```
$DSH_HOME/storages/dsh-crash-guard/
  state.json            本次启动快照
  watchdog.json         守护进程心跳（pid / launcher / state）
  watchdog.log          守护进程日志
  watchdog.mjs          macOS / Linux 守护脚本（从插件目录复制）
  watchdog.ps1          Windows 守护脚本（从插件目录复制）
  watchdog-launch.ps1   Windows 启动器（从插件目录复制）
  watchdog-payload.json 守护进程启动参数
  crashes.jsonl         启动期崩溃日志
  active.json           崩溃时活动会话快照
  session-snapshot.json 最近一条用户/助手消息
  resume.json           「继续」标记
  settings.json         页面保存的配置
  records/<id>/         crash.log / meta.json / system-events.txt / session-excerpt.json / README.txt
```

平台不同，复制进来的脚本也不同：Windows 是 `watchdog.ps1` + `watchdog-launch.ps1`，macOS / Linux 只有 `watchdog.mjs`。

删除整个目录即可清空记录，但有两点要注意：桌面报告目录里的 `crash-*.log` 不会被删，下次启动会作为历史记录重新导入；删除前先让守护进程停下（禁用或卸载插件时，插件退出流程会往目录里写 `stop` 文件），否则它还在轮询，下一次心跳会把状态目录重新建出来。

## 已知限制

- **只有 DSH Desktop 能自动重启**。`dsh web` 下父进程是用户的终端，插件刻意不启动守护进程（页面提示「当前宿主不是 DSH Desktop：可以查看与记录崩溃，但自动重启需要桌面端」）；崩溃记录、补投「继续」、删除与反馈会话照常可用。自带重启器的嵌入式宿主可以设 `DSH_CRASH_GUARD_DESKTOP_HOST=1` 打开这条路径。
- **同一用户内有效**：macOS 没有提权路径；Windows 上只有 `scheduled-task` 能在提权场景工作，`explorer` 会失败并在页面报告。别的用户拥有的应用停不掉，也拉不回。
- **重启有代价**：窗口会消失几秒，未发送的输入会丢；正在流式输出的那一轮会被切断，靠「继续」接上。
- **截图不自动采集**：反馈时需手动补。
- **崩溃日志是轮询发现的**：从崩溃到重启大约 `restartDelayMs + 一次轮询`（默认 3–5 秒）。
- 守护进程本身死后不会自动恢复；页面会显示心跳过期，点「手动重启」会重新拉起它。
- Windows 用 `scheduled-task` 会在任务计划程序里留下 `dsh-crash-guard` 任务，卸载前按上面的命令清理。

## 验证

仓库里有三个测试：`node test/watchdog-smoke.mjs` 用真实的 `watchdog.mjs` 跑一遍 POSIX 契约（检出 → 归档 → 恢复标记 → 杀进程 → 重新拉起 → 退出，18 条断言）；`node test/watchdog-loop-guard.mjs` 验证连续第三次启动期崩溃后拒绝重启（7 条断言）；`node test/relaunch-darwin.mjs` 只在 macOS 跑，现场造一个临时 `.app`，验证 `open -a` 真的把应用拉回来、且记录的新 pid 是活着的应用进程而不是守护进程（9 条断言）。三个都支持 `--keep` 保留现场。另有 `node --check index.js && node --check client.js` 做语法检查。

实机验证：macOS 26.7.3（arm64）、DSH 0.2.3-alpha.2、Node 24 上，在会话进行中杀掉宿主，守护进程归档了这次崩溃（`source: host`，`uptimeMs` 151881），终止了整棵包装进程树并在约 0.5 秒内拉起新进程，新插件约 4 秒后投出「继续」；会话记录里能看到「崩溃守护自动继续」这条用户消息和记录路径。
