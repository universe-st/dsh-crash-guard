# dsh-crash-guard

[English](README.md) · 简体中文

**DeepSeek Harness Desktop** 的崩溃守护：应用死掉时它能察觉，把这次崩溃完整记下来，重新拉起应用，再把被打断的对话接着推下去。

- **记录**桌面壳上报的每一次崩溃，页面在 *设置 → 崩溃记录*（DSH 0.2.2 起；插件页面里也能进）
- **自动重启**：由一个比应用活得更久的守护进程完成（Windows 计划任务 / POSIX 分离进程）
- **续跑**崩溃时正在跑的那个会话（`sessionController.prompt`，`queue` 模式）
- **连续三次启动期崩溃后放弃**，而不是无限循环；可在页面上重置
- **起草反馈**：一键打开反馈会话，读取记录并写出脱敏的问题描述

在 **Windows** 与 **macOS** 上可用（Linux 尽力而为），需要 DSH Desktop。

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

## 安装

把本目录装成本地 bundle —— **插件 → 添加插件 → 本地目录**，或者：

```
dsh plugin --profile desktop add link:/path/to/dsh-crash-guard
```

然后重启一次 DSH。插件会以 **崩溃守护** 的名字出现，并新增 *崩溃记录* 页面/标签页。

## 崩溃是怎么被发现的

只有桌面壳能观察到宿主或渲染进程已经死掉；它在弹出自己的恢复对话框之前，会把一份报告写到 `app.getPath('logs')`：

| 平台 | 崩溃报告目录 |
|---|---|
| Windows | `%APPDATA%\@deepseek-ai\dsh-desktop\logs` |
| macOS | `~/Library/Logs/<app name>`（候选：`DeepSeek Harness`、`DSH Desktop`、`@deepseek-ai/dsh-desktop`） |

报告文件名形如 `crash-2026-11-28T02-14-35-644Z-host.log`；source 是 `host`、`web-boot`、`renderer`、`main` 之一。插件不 hook 进程、不读内存，只消费这些文件。

在 macOS 上，这个目录要到第一次崩溃后才存在，名字还取决于构建，所以守护进程会在运行期间反复重扫 `~/Library/Logs`，把每个名字像本应用（含 `dsh` / `deepseek` / `harness`）、且放着崩溃报告的目录都纳入监视。

## 守护进程怎么活过崩溃

守护进程是独立的进程。它读入一份 JSON payload，往插件的状态目录里写一份心跳；命令文件（`stop`、`restart-now.json`）用来操控它。

| 平台 | 启动方式 | 原因 |
|---|---|---|
| Windows | `scheduled-task`（首选）、`explorer`、`spawn` | Chromium 把应用放进 job object，普通子进程会跟着一起死。计划任务活在 job 之外，也能停掉一个提权运行的应用。 |
| macOS / Linux | `spawn`（分离） | POSIX `setsid()` 让子进程拥有自己的会话，因此能在应用被杀后活下来。一条启动路径就够了。 |

在 macOS 上，守护进程跑在应用自带的运行时上（用 `DSH_NODE_EXECUTABLE` 并带上 `ELECTRON_RUN_AS_NODE=1`，否则用 `process.execPath`），所以不需要系统里装 Node.js。

启动确认成功后，页面显示 `watchdog: pid …`；心跳过期时页面提供 **手动重启**，点一下就会把它重新拉起。

## 崩溃循环保护

- 每条记录都会存下 `uptimeMs = 崩溃时间 − 宿主启动时间`。
- `uptimeMs < startupWindowSeconds × 1000`（默认 60 秒）或 `phase: startup` → 启动期崩溃。
- 连续 `maxStartupCrashes`（默认 3）次启动期崩溃 → 不再自动重启，页面显示 *已放弃自动重启* 并提供重新启用。

## 续跑

重启之前，守护进程会先把崩溃时 `running` 的会话写进 `resume.json`（标志位比新的一轮落后时，退回最后活跃的那个会话）。新宿主启动后，插件等待 `resumeDelayMs`，以 `mode: 'queue'` 投递一条「继续」提示词，失败按 `resumeRetries` 重试。宿主在 `turn/start`、`turn/end`、`agent/status` 上同步写 `active.json`，所以崩溃那一刻的快照是准的。

手动重启用的提示词与崩溃重启不同。投递成功后记录会翻成 *已投递*，页面不再显示 *待投递*。

## 记录页

*设置 → 崩溃记录*（或插件页面）：状态条（守护进程、启动方式、平台、权限、启动期崩溃数、续跑状态），记录按时间倒序；每条记录包含环境、崩溃原文、文件清单、会话摘录。操作：打开文件夹、删除、再次投递续跑、再次重启、创建反馈会话。

每条记录的目录里是：

```
records/<id>/
  crash.log             桌面壳报告的副本
  meta.json             source、错误、运行时长、内存、Top 进程、活动会话、重启/续跑结果
  system-events.txt     macOS：Top 进程 + DiagnosticReports；Windows：System/Application 事件日志
  session-excerpt.json  崩溃时的 active.json + 最后一条消息
  README.txt            人读的摘要
```

## 配置

值来自 bundle 条目的 `config` 与页面保存的 `settings.json`（后者优先）。

| 键 | 默认 | 含义 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `autoRestart` | `true` | 崩溃后自动重启 |
| `startupWindowSeconds` | `60` | 启动期崩溃窗口 |
| `maxStartupCrashes` | `3` | 连续启动期崩溃上限，超过则放弃 |
| `pollIntervalMs` | `1500` | 守护进程轮询间隔 |
| `restartDelayMs` | `3000` | 检出后等待再动手 |
| `resumeAfterRestart` | `true` | 投递「继续」提示词 |
| `resumeDelayMs` | `10000` | 等待新宿主就绪 |
| `resumeRetries` | `6` | 投递尝试次数 |
| `resumeMaxSessions` | `3` | 最多恢复几个会话 |
| `continuePrompt` | 内置 | 「继续」文本，支持 `{recordDir}`、`{error}` |
| `keepRecords` | `50` | 保留的记录条数 |
| `feedbackWorkspacePath` | `''` | 反馈会话所在工作区（空 = 崩溃会话的 cwd） |
| `desktopLogsDir` | `''` | 崩溃报告目录（空 = 自动探测） |
| `launcher` | `auto` | Windows：`auto` / `scheduled-task` / `explorer` / `spawn`；macOS：`spawn` |
| `strictCrashLogOnly` | `false` | `true`：只有崩溃报告才算崩溃；`false`：桌面壳消失时先等 8 秒，看有没有迟到的报告，再当作正常退出（`watchdog.mjs`；`watchdog.ps1` 不等） |

## 数据与清理

```
$DSH_HOME/storages/dsh-crash-guard/
  state.json            本次启动快照
  watchdog.json         守护进程心跳（pid / state / 时间戳）
  watchdog.log          守护进程日志
  watchdog.mjs          守护进程（macOS/Linux，从插件复制）
  watchdog.ps1          守护进程（Windows，从插件复制）
  watchdog-payload.json 守护进程启动参数
  crashes.jsonl         启动期崩溃日志
  active.json           活动会话，在轮次边界同步写盘
  session-snapshot.json 最近一条用户/助手消息
  resume.json           待投递的「继续」标记
  settings.json         页面保存的配置
  records/<id>/         每次崩溃一个目录
```

删掉这个目录即可清空守护进程的状态；桌面报告目录里的 `crash-*.log` 若还留着，下次启动会作为历史记录重新导入。在 Windows 上，用过 `scheduled-task` 这条启动方式后会留下一个 `dsh-crash-guard` 计划任务：

```powershell
Unregister-ScheduledTask -TaskName 'dsh-crash-guard' -Confirm:$false
```

## 已知限制

- **重启只在 DSH Desktop 里成立。** 在 `dsh web` 下，父进程是你的终端，所以守护进程不会启动，页面会说明这一点；记录、投递续跑与反馈会话仍然可用。
- **仅限同一用户。** 守护进程停不掉、也拉不回属于另一个用户的应用（macOS 没有提权路径；Windows 退回到 `spawn`）。
- **重启要花几秒钟**，窗口会消失；正在流式输出的内容会被切断，靠「继续」接回去。拉起前会清掉被杀实例留下的单实例锁（只在锁的主人进程已死时才清），并剥掉守护进程自己的宿主环境变量（`ELECTRON_RUN_AS_NODE`、`DSH_SESSION_ID`、`DSH_WEB_URL` 等）——不处理的话新实例会以 Node 模式或退出码 0 立刻退出。
- **不采集截图** —— 提交反馈时请自己补上。
- **发现是轮询式的**：从崩溃到重新拉起大约 `restartDelayMs + 一次轮询`（默认 3–5 秒）。
- 守护进程自己死掉时不会被拉起；页面显示心跳过期，点 **手动重启** 可以把它救回来。

## 开发

```bash
node test/watchdog-smoke.mjs       # 检出 → 归档 → 恢复标记 → 杀进程 → 重新拉起（18 条断言）
node test/watchdog-loop-guard.mjs  # 连续第三次启动期崩溃后拒绝重启（7 条断言）
node test/relaunch-darwin.mjs      # 仅 macOS：杀掉一个替身 .app，验证 `open -a` 能把它拉回来（9 条断言）
node --check index.js && node --check client.js
```

前两个测试用真实的 `watchdog.mjs` 跑在假应用和合成的崩溃报告上。macOS 的重启测试会现场造一个临时 `.app`，专门验证两件容易写错的事：重启确实走了 LaunchServices，以及记录里的「新 pid」真的是活着的应用进程，而不是守护进程自己（守护进程也是用应用自带的 Electron 二进制跑的）。加 `--keep` 可以保留测试现场。

## 验证环境

macOS 26.7.3（arm64）、DSH 0.2.3-alpha.2：在真实桌面端、一轮对话正在进行时用 `SIGKILL` 杀掉进程。守护进程归档了崩溃、终止了进程树、清掉残留的单实例锁，约 6 秒后通过 LaunchServices 把应用重新拉起（记录方式 `open`，并核对了真实的应用 pid），再隔 10 秒把「继续」提示词投进被打断的会话——对话自己接了上来，全程没有人工操作。

同一条测试的前几次运行暴露了三个只有真机才会出现的问题，现已全部修复并有测试覆盖：可执行文件路径里带空格（`/Applications/DeepSeek Harness.app/...`）、守护进程因为跑在应用自带的 Electron 二进制上而把自己误判成「应用已回来」、以及被拉起的应用通过 `open` 继承了 `ELECTRON_RUN_AS_NODE=1` 从而以 Node 模式启动并瞬间退出。

## 许可

[MIT](LICENSE)
