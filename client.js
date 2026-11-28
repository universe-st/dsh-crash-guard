/**
 * dsh-crash-guard — browser half.
 *
 * One page inside Settings > Plugins: crash records, restart/resume status,
 * per-record actions, and a compact settings form. All data and every mutation
 * go through the host half's routes under /dsh-crash-guard; this module owns
 * presentation only.
 */

window.__ModuleLoader__.load({
  id: 'dsh-crash-guard',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useState } = React

    const NS = 'dsh-crash-guard'
    const ROUTE = '/dsh-crash-guard'
    const BASE_HEADERS = { 'x-dsh-crash-guard': '1' }

    const DICT = {
      zh: {
        tab: '崩溃记录',
        title: '崩溃记录',
        subtitle: '崩溃由守护进程记录；自动重启与续跑是否执行，见下方状态。',
        'status.running': '守护进程运行中',
        'status.stale': '守护进程心跳过期',
        'status.stopped': '守护进程未运行',
        'status.gaveUp': '已放弃自动重启',
        'status.watchdog': '守护进程',
        'status.launcher': '启动方式',
        'status.elevated': '权限',
        'status.elevatedYes': '管理员',
        'status.elevatedNo': '普通用户',
        'status.heartbeat': '心跳',
        'status.none': '无心跳',
        'status.autoRestart': '自动重启',
        'status.resume': '重启后续跑',
        'status.count': '启动期崩溃',
        'status.on': '开',
        'status.off': '关',
        'status.giveUpBanner': '已放弃自动重启：连续 {n} 次启动后 {s} 秒内崩溃。可以重新启用，或手动再试一次。',
        'status.reEnable': '重新启用',
        'status.restartNow': '手动重启',
        'status.launcherError': '启动器报错：{msg}',
        'status.notDesktop': '当前宿主不是 DSH Desktop：可以查看与记录崩溃，但自动重启需要桌面端。',
        'status.platform': '平台',
        'records.title': '崩溃记录',
        'records.count': '共 {n} 条',
        'records.empty': '还没有崩溃记录。',
        'records.loading': '加载中…',
        'records.error': '读取失败：{msg}',
        'records.source': '来源',
        'records.errorCol': '错误',
        'records.uptime': '运行时长',
        'records.restart': '重启',
        'records.resumeCol': '续跑',
        'records.backfill': '历史',
        'records.startup': '启动期',
        'record.restarted': '已自动重启',
        'record.restartFailed': '重启失败',
        'record.restartDisabled': '未重启（已关闭）',
        'record.restartGaveUp': '未重启（已放弃）',
        'record.restartHistorical': '历史记录',
        'record.resumeDelivered': '已投递',
        'record.resumePending': '待投递',
        'record.resumeNone': '无',
        'detail.title': '记录详情',
        'detail.empty': '从左侧选择一条记录。',
        'detail.environment': '环境',
        'detail.crash': '崩溃日志',
        'detail.files': '文件',
        'detail.session': '崩溃时的会话',
        'detail.noCrash': '（没有崩溃文本）',
        'detail.noSession': '（没有会话快照）',
        'action.refresh': '刷新',
        'action.reveal': '打开文件夹',
        'action.feedback': '创建反馈会话',
        'action.resume': '投递「继续」',
        'action.retryRestart': '再试一次重启',
        'action.delete': '删除',
        'action.confirmDelete': '删除这条记录？',
        'action.save': '保存设置',
        'action.saved': '已保存',
        'action.settings': '设置',
        'action.hideSettings': '收起设置',
        'feedback.creating': '正在创建反馈会话…',
        'feedback.created': '已创建反馈会话，正在打开…',
        'feedback.failed': '创建失败：{msg}',
        'resume.queued': '已投递「继续」。',
        'resume.failed': '投递失败：{msg}',
        'restart.queued': '已请求重启：应用会在几秒后关闭并自动回来。',
        'reveal.failed': '打开文件夹失败：{msg}',
        'delete.failed': '删除失败：{msg}',
        'settings.title': '守护参数',
        'settings.hint': '这些参数保存在插件状态目录的 settings.json，覆盖插件配置里的默认值。',
        'settings.autoRestart': '崩溃后自动重启',
        'settings.startupWindow': '启动窗口（秒）',
        'settings.maxStartupCrashes': '连续启动期崩溃上限',
        'settings.pollInterval': '守护轮询间隔（毫秒）',
        'settings.restartDelay': '检出后等待（毫秒）',
        'settings.resumeAfter': '重启后投递「继续」',
        'settings.resumeDelay': '重启后等待（毫秒）',
        'settings.resumeRetries': '投递重试次数',
        'settings.keepRecords': '保留记录条数',
        'settings.feedbackPath': '反馈会话目录（留空=崩溃会话目录）',
        'settings.logsDir': '崩溃日志目录（留空=自动探测）',
        'settings.launcher': '启动方式',
        'settings.continuePrompt': '「继续」提示词',
        'settings.saveFailed': '保存失败：{msg}',
        'common.yes': '是',
        'common.no': '否',
        'common.unknown': '未知',
        'common.close': '关闭',
        'bytes': '{n} 字节',
      },
      en: {
        tab: 'Crash records',
        title: 'Crash records',
        subtitle: 'The watchdog records crashes; whether it restarts and resumes is shown below.',
        'status.running': 'Watchdog running',
        'status.stale': 'Watchdog heartbeat stale',
        'status.stopped': 'Watchdog not running',
        'status.gaveUp': 'Auto restart given up',
        'status.watchdog': 'Watchdog',
        'status.launcher': 'Launcher',
        'status.elevated': 'Integrity',
        'status.elevatedYes': 'Administrator',
        'status.elevatedNo': 'Standard user',
        'status.heartbeat': 'Heartbeat',
        'status.none': 'none',
        'status.autoRestart': 'Auto restart',
        'status.resume': 'Resume after restart',
        'status.count': 'Startup crashes',
        'status.on': 'on',
        'status.off': 'off',
        'status.giveUpBanner': 'Auto restart is given up: {n} consecutive crashes within {s}s of startup. Re-enable it or restart manually.',
        'status.reEnable': 'Re-enable',
        'status.restartNow': 'Restart now',
        'status.launcherError': 'Launcher error: {msg}',
        'status.notDesktop': 'This host is not DSH Desktop: crash records still work, auto restart needs the desktop app.',
        'status.platform': 'Platform',
        'records.title': 'Crash records',
        'records.count': '{n} record(s)',
        'records.empty': 'No crash records yet.',
        'records.loading': 'Loading…',
        'records.error': 'Failed to load: {msg}',
        'records.source': 'Source',
        'records.errorCol': 'Error',
        'records.uptime': 'Uptime',
        'records.restart': 'Restart',
        'records.resumeCol': 'Resume',
        'records.backfill': 'Historical',
        'records.startup': 'Startup',
        'record.restarted': 'restarted',
        'record.restartFailed': 'restart failed',
        'record.restartDisabled': 'not restarted (off)',
        'record.restartGaveUp': 'not restarted (gave up)',
        'record.restartHistorical': 'historical',
        'record.resumeDelivered': 'delivered',
        'record.resumePending': 'pending',
        'record.resumeNone': 'none',
        'detail.title': 'Record detail',
        'detail.empty': 'Select a record on the left.',
        'detail.environment': 'Environment',
        'detail.crash': 'Crash log',
        'detail.files': 'Files',
        'detail.session': 'Sessions at crash time',
        'detail.noCrash': '(no crash text)',
        'detail.noSession': '(no session snapshot)',
        'action.refresh': 'Refresh',
        'action.reveal': 'Open folder',
        'action.feedback': 'Create feedback conversation',
        'action.resume': 'Send "continue"',
        'action.retryRestart': 'Try restart again',
        'action.delete': 'Delete',
        'action.confirmDelete': 'Delete this record?',
        'action.save': 'Save settings',
        'action.saved': 'Saved',
        'action.settings': 'Settings',
        'action.hideSettings': 'Hide settings',
        'feedback.creating': 'Creating the feedback conversation…',
        'feedback.created': 'Feedback conversation created; opening…',
        'feedback.failed': 'Failed to create: {msg}',
        'resume.queued': 'Sent "continue".',
        'resume.failed': 'Failed to send: {msg}',
        'restart.queued': 'Restart requested: the app will close and come back in a few seconds.',
        'reveal.failed': 'Failed to open the folder: {msg}',
        'delete.failed': 'Failed to delete: {msg}',
        'settings.title': 'Watchdog parameters',
        'settings.hint': 'These values live in settings.json inside the plugin state directory and override the plugin config defaults.',
        'settings.autoRestart': 'Restart automatically after a crash',
        'settings.startupWindow': 'Startup window (seconds)',
        'settings.maxStartupCrashes': 'Consecutive startup crashes allowed',
        'settings.pollInterval': 'Watchdog poll interval (ms)',
        'settings.restartDelay': 'Delay after detection (ms)',
        'settings.resumeAfter': 'Send "continue" after restart',
        'settings.resumeDelay': 'Wait after restart (ms)',
        'settings.resumeRetries': 'Delivery retries',
        'settings.keepRecords': 'Records to keep',
        'settings.feedbackPath': 'Feedback conversation directory (empty = crashed session directory)',
        'settings.logsDir': 'Crash log directory (empty = auto detect)',
        'settings.launcher': 'Launcher',
        'settings.continuePrompt': '"Continue" prompt',
        'settings.saveFailed': 'Failed to save: {msg}',
        'common.yes': 'yes',
        'common.no': 'no',
        'common.unknown': 'unknown',
        'common.close': 'Close',
        'bytes': '{n} bytes',
      },
    }

    function translate(dict, key, params) {
      let text = dict[key] ?? key
      if (params) {
        for (const name of Object.keys(params)) text = text.split(`{${name}}`).join(String(params[name]))
      }
      return text
    }

    async function request(path, init) {
      let response
      try {
        response = await fetch(path, {
          credentials: 'same-origin',
          ...init,
          headers: { ...BASE_HEADERS, ...(init && init.headers) },
        })
      } catch {
        throw new Error('network')
      }
      const text = await response.text()
      let body = null
      try {
        body = text.length > 0 ? JSON.parse(text) : null
      } catch {
        throw new Error(`unexpected response (HTTP ${response.status})`)
      }
      if (body === null || typeof body !== 'object') throw new Error(`unexpected response (HTTP ${response.status})`)
      if (response.status >= 400 || body.ok === false) throw new Error(body.message ?? `HTTP ${response.status}`)
      return body
    }

    function formatTime(value) {
      if (typeof value !== 'string' || value === '') return '—'
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return value
      const pad = (n) => String(n).padStart(2, '0')
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    }

    function formatUptime(ms) {
      if (typeof ms !== 'number' || ms < 0) return '—'
      if (ms < 1000) return `${ms} ms`
      const seconds = Math.round(ms / 1000)
      if (seconds < 120) return `${seconds} s`
      return `${Math.round(seconds / 60)} min`
    }

    function formatBytes(bytes) {
      if (typeof bytes !== 'number' || bytes < 0) return '—'
      if (bytes < 1024) return `${bytes} B`
      if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
      return `${(bytes / 1024 / 1024).toFixed(1)} MB`
    }

    function restartLabel(record, t) {
      const restart = record.restart ?? {}
      if (restart.reason === 'gave-up') return t('record.restartGaveUp')
      if (restart.reason === 'disabled') return t('record.restartDisabled')
      if (restart.reason === 'historical') return t('record.restartHistorical')
      if (restart.relaunched === true) return t('record.restarted')
      if (restart.attempted === true) return t('record.restartFailed')
      return '—'
    }

    const STYLE = `
      .cg-root { display: flex; flex-direction: column; gap: 14px; padding: 18px 20px 28px; color: var(--dsw-alias-label-primary, #1f2328); }
      .cg-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
      .cg-title { margin: 0; font-size: 16px; font-weight: 600; }
      .cg-sub { margin: 4px 0 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-secondary, #6b7280); }
      .cg-card { border: 1px solid var(--dsw-alias-border-l1, #e5e7eb); border-radius: 10px; background: var(--dsw-alias-bg-layer-1, #ffffff); padding: 12px 14px; }
      .cg-status { display: flex; flex-wrap: wrap; gap: 8px 18px; align-items: center; font-size: 12px; color: var(--dsw-alias-label-secondary, #6b7280); }
      .cg-pill { display: inline-flex; align-items: center; gap: 6px; border-radius: 999px; padding: 3px 10px; font-size: 12px; font-weight: 500; border: 1px solid transparent; }
      .cg-dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
      .cg-ok { color: var(--dsw-alias-state-success-primary, #15803d); background: rgba(21, 128, 61, 0.08); border-color: rgba(21, 128, 61, 0.25); }
      .cg-warn { color: var(--dsw-alias-state-warn-primary, #b45309); background: rgba(180, 83, 9, 0.08); border-color: rgba(180, 83, 9, 0.25); }
      .cg-bad { color: var(--dsw-alias-state-error-primary, #b91c1c); background: rgba(185, 28, 28, 0.08); border-color: rgba(185, 28, 28, 0.25); }
      .cg-idle { color: var(--dsw-alias-state-idle-primary, #6b7280); background: rgba(107, 114, 128, 0.08); border-color: rgba(107, 114, 128, 0.25); }
      .cg-banner { display: flex; gap: 12px; align-items: center; justify-content: space-between; flex-wrap: wrap; border: 1px solid rgba(180, 83, 9, 0.35); background: rgba(180, 83, 9, 0.07); color: var(--dsw-alias-state-warn-primary, #b45309); border-radius: 10px; padding: 10px 14px; font-size: 12px; line-height: 1.5; }
      .cg-grid { display: grid; grid-template-columns: minmax(280px, 380px) minmax(320px, 1fr); gap: 14px; align-items: start; }
      @media (max-width: 860px) { .cg-grid { grid-template-columns: 1fr; } }
      .cg-list { display: flex; flex-direction: column; gap: 6px; max-height: 420px; overflow: auto; padding-right: 2px; }
      .cg-row { width: 100%; text-align: left; border: 1px solid var(--dsw-alias-border-l1, #e5e7eb); background: var(--dsw-alias-bg-layer-1, #ffffff); border-radius: 8px; padding: 8px 10px; cursor: pointer; display: flex; flex-direction: column; gap: 4px; }
      .cg-row:hover { border-color: var(--dsw-alias-border-l2, #d1d5db); }
      .cg-row[data-active="true"] { border-color: var(--dsw-alias-brand-primary, #2563eb); background: rgba(37, 99, 235, 0.06); }
      .cg-row-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px; color: var(--dsw-alias-label-secondary, #6b7280); }
      .cg-row-error { font-size: 12px; line-height: 1.45; color: var(--dsw-alias-label-primary, #1f2328); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
      .cg-row-meta { display: flex; gap: 10px; font-size: 11px; color: var(--dsw-alias-label-secondary, #6b7280); flex-wrap: wrap; }
      .cg-actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
      .cg-btn { border: 1px solid var(--dsw-alias-border-l2, #d1d5db); background: var(--dsw-alias-bg-layer-1, #ffffff); color: var(--dsw-alias-label-primary, #1f2328); border-radius: 7px; padding: 5px 10px; font-size: 12px; cursor: pointer; line-height: 1.4; }
      .cg-btn:hover { border-color: var(--dsw-alias-brand-primary, #2563eb); color: var(--dsw-alias-brand-primary, #2563eb); }
      .cg-btn:disabled { opacity: 0.5; cursor: default; }
      .cg-btn-primary { border-color: var(--dsw-alias-brand-primary, #2563eb); background: var(--dsw-alias-brand-primary, #2563eb); color: #ffffff; }
      .cg-btn-primary:hover { color: #ffffff; opacity: 0.92; }
      .cg-btn-danger { color: var(--dsw-alias-state-error-primary, #b91c1c); }
      .cg-detail h4 { margin: 14px 0 6px; font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-primary, #1f2328); }
      .cg-detail h4:first-child { margin-top: 0; }
      .cg-kv { display: grid; grid-template-columns: 110px 1fr; gap: 4px 10px; font-size: 12px; line-height: 1.5; }
      .cg-kv div:nth-child(odd) { color: var(--dsw-alias-label-secondary, #6b7280); }
      .cg-pre { margin: 0; max-height: 260px; overflow: auto; white-space: pre-wrap; word-break: break-word; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; line-height: 1.5; background: var(--dsw-alias-bg-layer-2, #f3f4f6); border: 1px solid var(--dsw-alias-border-l1, #e5e7eb); border-radius: 8px; padding: 8px 10px; }
      .cg-files { display: flex; flex-direction: column; gap: 2px; font-size: 12px; }
      .cg-file { display: flex; justify-content: space-between; gap: 10px; padding: 3px 0; border-bottom: 1px dashed var(--dsw-alias-border-l1, #e5e7eb); }
      .cg-file:last-child { border-bottom: none; }
      .cg-note { font-size: 12px; color: var(--dsw-alias-label-secondary, #6b7280); }
      .cg-notice { font-size: 12px; border-radius: 8px; padding: 6px 10px; }
      .cg-error { color: var(--dsw-alias-state-error-primary, #b91c1c); background: rgba(185, 28, 28, 0.07); }
      .cg-good { color: var(--dsw-alias-state-success-primary, #15803d); background: rgba(21, 128, 61, 0.07); }
      .cg-form { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 10px 16px; }
      .cg-field { display: flex; flex-direction: column; gap: 4px; font-size: 12px; }
      .cg-field span { color: var(--dsw-alias-label-secondary, #6b7280); }
      .cg-field input[type="number"], .cg-field input[type="text"], .cg-field select, .cg-field textarea { border: 1px solid var(--dsw-alias-border-l2, #d1d5db); border-radius: 7px; padding: 5px 8px; font-size: 12px; background: var(--dsw-alias-bg-layer-1, #ffffff); color: var(--dsw-alias-label-primary, #1f2328); }
      .cg-field textarea { min-height: 64px; resize: vertical; font-family: inherit; }
      .cg-check { display: flex; align-items: center; gap: 8px; font-size: 12px; }
      .cg-toolbar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
      .cg-empty { padding: 22px 10px; text-align: center; font-size: 12px; color: var(--dsw-alias-label-secondary, #6b7280); }
    `

    function CrashGuardPage(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => key
      const openSession = typeof props.openSession === 'function' ? props.openSession : () => {}
      const [status, setStatus] = useState(null)
      const [records, setRecords] = useState([])
      const [selectedId, setSelectedId] = useState('')
      const [detail, setDetail] = useState(null)
      const [phase, setPhase] = useState('loading')
      const [error, setError] = useState('')
      const [notice, setNotice] = useState(null)
      const [busy, setBusy] = useState('')
      const [settingsOpen, setSettingsOpen] = useState(false)
      const [draft, setDraft] = useState(null)

      const load = useCallback(async (quiet) => {
        try {
          const [statusValue, recordsValue] = await Promise.all([
            request(`${ROUTE}/status`),
            request(`${ROUTE}/records`),
          ])
          setStatus(statusValue)
          setRecords(Array.isArray(recordsValue.items) ? recordsValue.items : [])
          setPhase('ready')
          setError('')
          setDraft((current) => current ?? statusValue.config ?? null)
        } catch (failure) {
          if (!quiet) {
            setPhase('error')
            setError(String(failure?.message ?? failure))
          }
        }
      }, [])

      useEffect(() => {
        void load(false)
        const timer = setInterval(() => { void load(true) }, 5000)
        return () => clearInterval(timer)
      }, [load])

      useEffect(() => {
        if (selectedId === '') {
          setDetail(null)
          return
        }
        let alive = true
        request(`${ROUTE}/records/${encodeURIComponent(selectedId)}`)
          .then((value) => { if (alive) setDetail(value.record ?? null) })
          .catch((failure) => { if (alive) setDetail({ error: String(failure?.message ?? failure) }) })
        return () => { alive = false }
      }, [selectedId])

      const selectedRecord = useMemo(
        () => records.find((record) => record.id === selectedId) ?? null,
        [records, selectedId],
      )

      const act = useCallback(async (key, operation) => {
        if (busy !== '') return
        setBusy(key)
        setNotice(null)
        try {
          await operation()
        } catch (failure) {
          setNotice({ tone: 'bad', text: String(failure?.message ?? failure) })
        } finally {
          setBusy('')
        }
      }, [busy])

      const reveal = (id) => act(`reveal:${id}`, async () => {
        try {
          await request(`${ROUTE}/records/${encodeURIComponent(id)}/reveal`, { method: 'POST' })
        } catch (failure) {
          setNotice({ tone: 'bad', text: t('reveal.failed', { msg: String(failure?.message ?? failure) }) })
        }
      })

      const remove = (id) => {
        if (!window.confirm(t('action.confirmDelete'))) return
        void act(`delete:${id}`, async () => {
          try {
            await request(`${ROUTE}/records/${encodeURIComponent(id)}/delete`, { method: 'POST' })
            setSelectedId('')
            setDetail(null)
            await load(true)
          } catch (failure) {
            setNotice({ tone: 'bad', text: t('delete.failed', { msg: String(failure?.message ?? failure) }) })
          }
        })
      }

      const feedback = (id) => act(`feedback:${id}`, async () => {
        setNotice({ tone: 'good', text: t('feedback.creating') })
        try {
          const created = await request(`${ROUTE}/records/${encodeURIComponent(id)}/feedback`, { method: 'POST' })
          setNotice({ tone: 'good', text: t('feedback.created') })
          if (created?.sessionId) openSession(created.sessionId)
        } catch (failure) {
          setNotice({ tone: 'bad', text: t('feedback.failed', { msg: String(failure?.message ?? failure) }) })
        }
      })

      const resume = (id) => act(`resume:${id}`, async () => {
        try {
          await request(`${ROUTE}/records/${encodeURIComponent(id)}/resume`, { method: 'POST' })
          setNotice({ tone: 'good', text: t('resume.queued') })
        } catch (failure) {
          setNotice({ tone: 'bad', text: t('resume.failed', { msg: String(failure?.message ?? failure) }) })
        }
      })

      const restartNow = () => act('restart', async () => {
        try {
          await request(`${ROUTE}/restart`, { method: 'POST' })
          setNotice({ tone: 'good', text: t('restart.queued') })
        } catch (failure) {
          setNotice({ tone: 'bad', text: String(failure?.message ?? failure) })
        }
      })

      const saveSettings = () => act('save', async () => {
        if (draft === null) return
        try {
          const saved = await request(`${ROUTE}/config`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(draft),
          })
          setStatus((current) => current === null ? current : { ...current, config: saved.config })
          setDraft(saved.config)
          setNotice({ tone: 'good', text: t('action.saved') })
        } catch (failure) {
          setNotice({ tone: 'bad', text: t('settings.saveFailed', { msg: String(failure?.message ?? failure) }) })
        }
      })

      const reEnable = () => act('re-enable', async () => {
        try {
          const saved = await request(`${ROUTE}/config`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ autoRestart: true, resetGiveUp: true }),
          })
          setStatus((current) => current === null ? current : { ...current, config: saved.config, autoRestart: true, giveUp: false, consecutive: 0 })
          setDraft(saved.config)
          setNotice({ tone: 'good', text: t('status.reEnable') })
        } catch (failure) {
          setNotice({ tone: 'bad', text: String(failure?.message ?? failure) })
        }
      })

      const watchdogPill = (() => {
        if (status === null) return h('span', { className: 'cg-pill cg-idle' }, t('records.loading'))
        if (status.giveUp) return h('span', { className: 'cg-pill cg-warn' }, h('i', { className: 'cg-dot' }), t('status.gaveUp'))
        if (status.watchdog?.alive) return h('span', { className: 'cg-pill cg-ok' }, h('i', { className: 'cg-dot' }), t('status.running'))
        if (status.watchdog?.heartbeatAt) return h('span', { className: 'cg-pill cg-warn' }, h('i', { className: 'cg-dot' }), t('status.stale'))
        return h('span', { className: 'cg-pill cg-idle' }, h('i', { className: 'cg-dot' }), t('status.stopped'))
      })()

      const list = phase === 'loading' && records.length === 0
        ? h('div', { className: 'cg-empty' }, t('records.loading'))
        : phase === 'error'
          ? h('div', { className: 'cg-empty cg-error' }, t('records.error', { msg: error }))
          : records.length === 0
            ? h('div', { className: 'cg-empty' }, t('records.empty'))
            : h('div', { className: 'cg-list' }, records.map((record) => h('button', {
              key: record.id,
              type: 'button',
              className: 'cg-row',
              'data-active': String(record.id === selectedId),
              onClick: () => setSelectedId(record.id),
            },
            h('div', { className: 'cg-row-top' },
              h('span', null, formatTime(record.crashAt || record.createdAt)),
              h('span', null, [record.source || 'crash', record.startupCrash ? t('records.startup') : '', record.backfill ? t('records.backfill') : ''].filter(Boolean).join(' · '))),
            h('div', { className: 'cg-row-error' }, record.error || '—'),
            h('div', { className: 'cg-row-meta' },
              h('span', null, `${t('records.uptime')}: ${formatUptime(record.uptimeMs)}`),
              h('span', null, `${t('records.restart')}: ${restartLabel(record, t)}`),
              h('span', null, `${t('records.resumeCol')}: ${Array.isArray(record.resume?.sessions) && record.resume.sessions.length > 0 ? (record.resume.delivered ? t('record.resumeDelivered') : t('record.resumePending')) : t('record.resumeNone')}`)))))

      const detailNode = (() => {
        if (detail === null || selectedRecord === null) return h('div', { className: 'cg-empty' }, t('detail.empty'))
        if (detail.error) return h('div', { className: 'cg-empty cg-error' }, String(detail.error))
        const meta = detail.meta ?? {}
        const memory = meta.memory ?? {}
        const env = [
          ['DSH', meta.app ?? '—'],
          ['Electron', meta.electron ?? '—'],
          ['Node', meta.node ?? '—'],
          ['Source', meta.source ?? '—'],
          ['Phase', meta.phase ?? '—'],
          ['Crash time', formatTime(meta.crashAt || meta.createdAt)],
          ['Uptime', formatUptime(meta.uptimeMs)],
          ['Startup crash', meta.startupCrash === true ? t('common.yes') : t('common.no')],
          ['Memory', memory && memory.totalMB ? `${memory.totalMB} MB total / ${memory.freeMB} MB free` : '—'],
          ['Commit', memory && memory.commitLimitMB ? `${memory.commitLimitMB} MB limit / ${memory.commitFreeMB} MB free` : '—'],
          ['Record dir', detail.dir ?? '—'],
        ]
        const resume = meta.resume ?? {}
        return h('div', { className: 'cg-detail' },
          h('h4', null, t('detail.environment')),
          h('div', { className: 'cg-kv' }, env.flatMap(([key, value]) => [h('div', { key: `${key}-k` }, key), h('div', { key: `${key}-v` }, String(value))])),
          h('h4', null, t('detail.crash')),
          detail.crashText
            ? h('pre', { className: 'cg-pre' }, detail.crashText)
            : h('div', { className: 'cg-note' }, t('detail.noCrash')),
          h('h4', null, t('detail.files')),
          h('div', { className: 'cg-files' }, (detail.files ?? []).map((file) => h('div', { key: file.name, className: 'cg-file' },
            h('span', null, file.name),
            h('span', { className: 'cg-note' }, formatBytes(file.bytes))))),
          h('h4', null, t('detail.session')),
          h('div', { className: 'cg-kv' },
            h('div', null, t('status.resume')),
            h('div', null, resume.delivered ? t('record.resumeDelivered') : (Array.isArray(resume.sessions) && resume.sessions.length > 0 ? t('record.resumePending') : t('record.resumeNone'))),
            h('div', null, 'Sessions'),
            h('div', null, Array.isArray(resume.sessions) && resume.sessions.length > 0 ? resume.sessions.join(', ') : meta.session === null ? t('detail.noSession') : '—')),
          h('div', { className: 'cg-actions' },
            h('button', { className: 'cg-btn cg-btn-primary', type: 'button', disabled: busy !== '', onClick: () => feedback(selectedRecord.id) }, t('action.feedback')),
            h('button', { className: 'cg-btn', type: 'button', disabled: busy !== '', onClick: () => reveal(selectedRecord.id) }, t('action.reveal')),
            h('button', { className: 'cg-btn', type: 'button', disabled: busy !== '', onClick: () => resume(selectedRecord.id) }, t('action.resume')),
            h('button', { className: 'cg-btn', type: 'button', disabled: busy !== '', onClick: () => act(`restart:${selectedRecord.id}`, async () => { await request(`${ROUTE}/restart`, { method: 'POST' }); setNotice({ tone: 'good', text: t('restart.queued') }) }) }, t('action.retryRestart')),
            h('button', { className: 'cg-btn cg-btn-danger', type: 'button', disabled: busy !== '', onClick: () => remove(selectedRecord.id) }, t('action.delete'))))
      })()

      const settingsNode = settingsOpen && draft !== null
        ? h('div', { className: 'cg-card' },
          h('div', { className: 'cg-head' },
            h('h4', { className: 'cg-title' }, t('settings.title')),
            h('button', { className: 'cg-btn', type: 'button', onClick: () => setSettingsOpen(false) }, t('action.hideSettings'))),
          h('p', { className: 'cg-sub' }, t('settings.hint')),
          h('div', { className: 'cg-form' },
            h('label', { className: 'cg-check' },
              h('input', { type: 'checkbox', checked: draft.autoRestart === true, onChange: (event) => setDraft({ ...draft, autoRestart: event.target.checked }) }),
              t('settings.autoRestart')),
            h('label', { className: 'cg-check' },
              h('input', { type: 'checkbox', checked: draft.resumeAfterRestart === true, onChange: (event) => setDraft({ ...draft, resumeAfterRestart: event.target.checked }) }),
              t('settings.resumeAfter')),
            numberField('startupWindowSeconds', t('settings.startupWindow')),
            numberField('maxStartupCrashes', t('settings.maxStartupCrashes')),
            numberField('pollIntervalMs', t('settings.pollInterval')),
            numberField('restartDelayMs', t('settings.restartDelay')),
            numberField('resumeDelayMs', t('settings.resumeDelay')),
            numberField('resumeRetries', t('settings.resumeRetries')),
            numberField('keepRecords', t('settings.keepRecords')),
            h('label', { className: 'cg-field' }, h('span', null, t('settings.launcher')),
              h('select', { value: draft.launcher ?? 'auto', onChange: (event) => setDraft({ ...draft, launcher: event.target.value }) },
                (status?.launchers ?? ['auto', 'spawn']).map((value) => h('option', { key: value, value }, value)))),
            h('label', { className: 'cg-field' }, h('span', null, t('settings.feedbackPath')),
              h('input', { type: 'text', value: draft.feedbackWorkspacePath ?? '', onChange: (event) => setDraft({ ...draft, feedbackWorkspacePath: event.target.value }) })),
            h('label', { className: 'cg-field' }, h('span', null, t('settings.logsDir')),
              h('input', { type: 'text', value: draft.desktopLogsDir ?? '', onChange: (event) => setDraft({ ...draft, desktopLogsDir: event.target.value }) })),
            h('label', { className: 'cg-field', style: { gridColumn: '1 / -1' } }, h('span', null, t('settings.continuePrompt')),
              h('textarea', { value: draft.continuePrompt ?? '', onChange: (event) => setDraft({ ...draft, continuePrompt: event.target.value }) }))),
          h('div', { className: 'cg-actions' }, h('button', { className: 'cg-btn cg-btn-primary', type: 'button', disabled: busy !== '', onClick: saveSettings }, t('action.save'))))
        : null

      function numberField(key, label) {
        return h('label', { className: 'cg-field', key }, h('span', null, label),
          h('input', {
            type: 'number',
            min: 0,
            value: draft[key] ?? 0,
            onChange: (event) => setDraft({ ...draft, [key]: Number(event.target.value) }),
          }))
      }

      return h('div', { className: 'cg-root' },
        h('style', null, STYLE),
        h('div', { className: 'cg-head' },
          h('div', null,
            h('h3', { className: 'cg-title' }, t('title')),
            h('p', { className: 'cg-sub' }, t('subtitle'))),
          h('div', { className: 'cg-toolbar' },
            watchdogPill,
            h('button', { className: 'cg-btn', type: 'button', disabled: busy !== '', onClick: () => void load(false) }, t('action.refresh')),
            h('button', { className: 'cg-btn', type: 'button', onClick: () => setSettingsOpen((value) => !value) }, settingsOpen ? t('action.hideSettings') : t('action.settings')))),
        status !== null && status.giveUp
          ? h('div', { className: 'cg-banner' },
            h('span', null, t('status.giveUpBanner', { n: status.consecutive, s: status.startupWindowSeconds })),
            h('div', { className: 'cg-toolbar' },
              h('button', { className: 'cg-btn', type: 'button', disabled: busy !== '', onClick: reEnable }, t('status.reEnable')),
              h('button', { className: 'cg-btn cg-btn-primary', type: 'button', disabled: busy !== '', onClick: restartNow }, t('status.restartNow'))))
          : null,
        status !== null && status.desktopHost === false
          ? h('div', { className: 'cg-notice' }, t('status.notDesktop'))
          : null,
        status !== null && status.launcherError && status.desktopHost !== false
          ? h('div', { className: 'cg-notice cg-error' }, t('status.launcherError', { msg: status.launcherError }))
          : null,
        notice !== null ? h('div', { className: `cg-notice ${notice.tone === 'good' ? 'cg-good' : 'cg-error'}` }, notice.text) : null,
        h('div', { className: 'cg-status' },
          h('span', null, `${t('status.autoRestart')}: ${status?.autoRestart ? t('status.on') : t('status.off')}`),
          h('span', null, `${t('status.resume')}: ${status?.config?.resumeAfterRestart ? t('status.on') : t('status.off')}`),
          h('span', null, `${t('status.count')}: ${status?.consecutive ?? 0}/${status?.maxStartupCrashes ?? 3}`),
          h('span', null, `${t('status.launcher')}: ${status?.launcher || '—'}`),
          h('span', null, `${t('status.platform')}: ${status?.platformLabel ?? '—'}`),
          h('span', null, `${t('status.elevated')}: ${status?.hostElevated ? t('status.elevatedYes') : t('status.elevatedNo')}`),
          h('span', null, `${t('status.watchdog')}: ${status?.watchdog?.alive ? `pid ${status.watchdog.pid}` : status?.watchdog?.heartbeatAt ? `${t('status.stale')} (${formatTime(status.watchdog.heartbeatAt)})` : t('status.stopped')}`)),
        status !== null && !status.watchdog?.alive
          ? h('div', { className: 'cg-actions' },
            h('button', { className: 'cg-btn cg-btn-primary', type: 'button', disabled: busy !== '', onClick: restartNow }, t('status.restartNow')))
          : null,
        h('div', { className: 'cg-grid' },
          h('div', { className: 'cg-card' },
            h('div', { className: 'cg-head' },
              h('h4', { className: 'cg-title' }, t('records.title')),
              h('span', { className: 'cg-note' }, t('records.count', { n: records.length }))),
            list),
          h('div', { className: 'cg-card' },
            h('h4', { className: 'cg-title' }, t('detail.title')),
            detailNode)),
        settingsNode)
    }

    function apply(ctx) {
      const t = ctx.locale.bind(NS)
      const openSession = (sessionId) => {
        try {
          const service = typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : undefined
          if (service && typeof service.openSession === 'function') service.openSession(sessionId)
        } catch {
          /* non-fatal: the conversation still exists in the sidebar */
        }
      }
      const disposers = []
      try {
        disposers.push(ctx.locale.register(NS, DICT))
      } catch {
        /* locale is optional for rendering: keys fall back to themselves */
      }
      // DSH 0.2.2-rc.3 removed Settings -> Built-in plugins and the
      // `settings.plugins.tab` slot with it; a page now registers
      // `settings.section` and the Plugins page shows it as well. Registering
      // the removed slot silently did nothing, which is why the page never
      // appeared in that release.
      disposers.push(ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'crash-guard',
        order: 46,
        label: () => t('tab'),
        locale: NS,
        inject: () => ({ t, openSession }),
      }, CrashGuardPage)))
      return () => {
        for (const dispose of disposers) {
          try {
            dispose()
          } catch {
            /* disposal is best effort */
          }
        }
      }
    }

    return { inject: ['slots', 'locale'], apply }
  },
})