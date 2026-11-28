# dsh-crash-guard watchdog.
# Lives outside the DSH process tree (started through Explorer / Task Scheduler),
# watches DSH Desktop crash reports, records them, restarts the app and leaves a
# resume marker for the restarted plugin.
#
# Protocol: one JSON payload file, one heartbeat file, command files in the state dir.
# PowerShell 5.1 compatible, ASCII only.

param(
    [Parameter(Mandatory = $true)][string]$Payload
)

$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'

function Read-Payload {
    param([string]$Path)
    $raw = Get-Content -LiteralPath $Path -Raw -Encoding UTF8
    return $raw | ConvertFrom-Json
}

$script:p = Read-Payload -Path $Payload
$script:stateDir = [string]$script:p.stateDir
$script:logsDir = [string]$script:p.logsDir
$script:hostPid = [int]$script:p.hostPid
$script:shellPid = [int]$script:p.shellPid
$script:hostElevated = [bool]$script:p.hostElevated
$script:appExe = [string]$script:p.appExe
$script:appArgs = [string]$script:p.appArgs
$script:appDir = [string]$script:p.appDir
$script:pollMs = [int]$script:p.pollIntervalMs
$script:restartDelayMs = [int]$script:p.restartDelayMs
$script:startupWindowMs = [int]$script:p.startupWindowSeconds * 1000
$script:maxStartupCrashes = [int]$script:p.maxStartupCrashes
$script:autoRestart = [bool]$script:p.autoRestart
$script:strictCrashLogOnly = [bool]$script:p.strictCrashLogOnly
$script:keepRecords = [int]$script:p.keepRecords
$script:resumeMaxSessions = [int]$script:p.resumeMaxSessions
$script:continuePrompt = [string]$script:p.continuePrompt
$script:continuePromptManual = [string]$script:p.continuePromptManual
$script:bootAtUtc = [string]$script:p.bootAtUtc
$script:launcher = [string]$script:p.launcher

$script:logPath = Join-Path $script:stateDir 'watchdog.log'
$script:recordsDir = Join-Path $script:stateDir 'records'
$script:startedAtUtc = (Get-Date).ToUniversalTime()
$script:stateLabel = 'running'
$script:seen = @{}
$script:watermarkUtc = $script:startedAtUtc

function Write-Log {
    param([string]$Message)
    try {
        $line = '{0} [{1}] {2}' -f (Get-Date).ToString('o'), $PID, $Message
        Add-Content -LiteralPath $script:logPath -Value $line -Encoding UTF8
    } catch {
        # logging must never break the loop
    }
}

function Write-JsonFile {
    param([string]$Path, $Value)
    try {
        $tmp = $Path + '.tmp'
        $json = $Value | ConvertTo-Json -Depth 10
        Set-Content -LiteralPath $tmp -Value $json -Encoding UTF8
        if (Test-Path -LiteralPath $Path) {
            try { [System.IO.File]::Replace($tmp, $Path, $null) }
            catch { Move-Item -LiteralPath $tmp -Destination $Path -Force }
        } else {
            Move-Item -LiteralPath $tmp -Destination $Path -Force
        }
        return $true
    } catch {
        Write-Log ('write {0} failed: {1}' -f $Path, $_.Exception.Message)
        return $false
    }
}

function Read-JsonFile {
    param([string]$Path)
    try {
        if (-not (Test-Path -LiteralPath $Path)) { return $null }
        $raw = Get-Content -LiteralPath $Path -Raw -Encoding UTF8
        if ([string]::IsNullOrWhiteSpace($raw)) { return $null }
        return $raw | ConvertFrom-Json
    } catch {
        return $null
    }
}

function Write-Heartbeat {
    param([string]$State, $Extra)
    $hb = @{
        pid         = $PID
        launcher    = $script:launcher
        startedAt   = $script:startedAtUtc.ToString('o')
        heartbeatAt = (Get-Date).ToUniversalTime().ToString('o')
        bootAtUtc   = $script:bootAtUtc
        shellPid    = $script:shellPid
        hostPid     = $script:hostPid
        state       = $State
    }
    if ($null -ne $Extra) {
        foreach ($key in $Extra.Keys) { $hb[$key] = $Extra[$key] }
    }
    Write-JsonFile -Path (Join-Path $script:stateDir 'watchdog.json') -Value $hb | Out-Null
}

function Test-PidAlive {
    param([int]$ProcessId)
    if ($ProcessId -le 0) { return $false }
    $proc = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
    return ($null -ne $proc)
}

# ---------------------------------------------------------------- record archive

function Get-CrashHeader {
    param([string]$Text)
    $info = @{}
    foreach ($line in ($Text -split "`r?`n")) {
        $m = [regex]::Match($line, '^(time|source|phase|app|platform|electron|node|locale|shell pid):\s?(.*)$')
        if ($m.Success) { $info[$m.Groups[1].Value] = $m.Groups[2].Value }
        elseif ($line.StartsWith('Error: ')) { $info['error'] = $line.Substring(7) }
    }
    return $info
}

function Get-RecordId {
    param([string]$Name)
    $base = [System.IO.Path]::GetFileNameWithoutExtension($Name)
    $base = $base -replace '[^A-Za-z0-9._-]', '-'
    return $base
}

function Select-ResumeSessions {
    param([bool]$AllowIdleFallback = $true)
    $active = Read-JsonFile -Path (Join-Path $script:stateDir 'active.json')
    $out = @()
    if ($null -eq $active) { Write-Log 'resume: active.json missing or unreadable'; return $out }
    $items = @($active.sessions)
    if ($items.Count -eq 0) { Write-Log 'resume: no sessions recorded'; return $out }
    $running = @($items | Where-Object { $_.running -eq $true } | Sort-Object -Property lastAt -Descending)
    Write-Log ('resume: {0} recorded session(s), {1} running' -f $items.Count, $running.Count)
    if ($running.Count -eq 0) {
        if (-not $AllowIdleFallback) { return $out }
        # The running flag can lag behind a turn that just started. Fall back to
        # the last session the plugin saw running before giving up.
        $activeId = [string]$active.activeSessionId
        if (-not [string]::IsNullOrWhiteSpace($activeId)) {
            $fallback = @($items | Where-Object { $_.sessionId -eq $activeId })
            if ($fallback.Count -gt 0) {
                Write-Log ('resume: falling back to activeSessionId ' + $activeId)
                return ,$fallback
            }
        }
        return $out
    }
    $take = $script:resumeMaxSessions
    if ($take -lt 1) { $take = 1 }
    $picked = 0
    foreach ($session in $running) {
        if ($picked -ge $take) { break }
        $out += $session
        $picked++
    }
    Write-Log ('resume: returning ' + $out.Count + ' item(s)')
    return ,$out
}

function Write-ResumeMarker {
    param($Sessions, [string]$RecordId, [string]$RecordDir, [string]$ErrorText)
    Write-Log ('writing resume marker for ' + @($Sessions).Count + ' session(s)')
    $list = @()
    foreach ($s in $Sessions) {
        $prompt = $script:continuePrompt
        if ([string]::IsNullOrWhiteSpace($RecordDir)) {
            $prompt = $script:continuePromptManual
            if ([string]::IsNullOrWhiteSpace($prompt)) {
                $prompt = 'Crash guard: DSH was restarted manually, so the previous turn was interrupted. Review the recent context and continue the unfinished work; do not repeat completed steps.'
            }
        } else {
            $prompt = $prompt.Replace('{recordDir}', $RecordDir).Replace('{error}', $ErrorText)
        }
        $list += @{
            sessionId     = [string]$s.sessionId
            prompt        = $prompt
            createdAt     = (Get-Date).ToUniversalTime().ToString('o')
            crashRecordId = $RecordId
        }
    }
    Write-JsonFile -Path (Join-Path $script:stateDir 'resume.json') -Value @{ sessions = $list; crashRecordId = $RecordId } | Out-Null
    Write-Log ('resume marker: {0} session(s)' -f $list.Count)
}

function Copy-SystemEvents {
    param([string]$Dir)
    $lines = New-Object System.Collections.Generic.List[string]
    $since = (Get-Date).AddMinutes(-15)
    try {
        $events = Get-WinEvent -FilterHashtable @{ LogName = 'System'; StartTime = $since } -ErrorAction Stop
        $hits = @($events | Where-Object { $_.Id -eq 2004 } | Select-Object -First 5)
        if ($hits.Count -eq 0) { $lines.Add('(no Resource-Exhaustion-Detector event 2004 in the last 15 minutes)') }
        foreach ($e in $hits) {
            $lines.Add(('{0} | {1} | {2}' -f $e.TimeCreated.ToString('o'), $e.Id, (($e.Message -replace "`r?`n", ' '))))
        }
    } catch {
        $lines.Add('(system log unavailable: ' + $_.Exception.Message + ')')
    }
    try {
        $events = Get-WinEvent -FilterHashtable @{ LogName = 'Application'; StartTime = $since } -ErrorAction Stop
        $hits = @($events | Where-Object { $_.ProviderName -eq 'Application Error' -or $_.ProviderName -eq 'Windows Error Reporting' } | Select-Object -First 10)
        $lines.Add('')
        $lines.Add('--- Application Error / Windows Error Reporting (last 15 minutes) ---')
        if ($hits.Count -eq 0) { $lines.Add('(none)') }
        foreach ($e in $hits) {
            $lines.Add(('{0} | {1} | {2}' -f $e.TimeCreated.ToString('o'), $e.ProviderName, (($e.Message -replace "`r?`n", ' '))))
        }
    } catch {
        $lines.Add('(application log unavailable: ' + $_.Exception.Message + ')')
    }
    try {
        Set-Content -LiteralPath (Join-Path $Dir 'system-events.txt') -Value ($lines -join "`r`n") -Encoding UTF8
    } catch {
        Write-Log ('system events write failed: ' + $_.Exception.Message)
    }
}

function Write-Readme {
    param([string]$Dir, $Meta)
    $lines = @()
    $lines += 'DSH crash record'
    $lines += '================'
    $lines += ''
    $lines += ('record:    ' + $Meta.id)
    $lines += ('time:      ' + $Meta.createdAt)
    $lines += ('source:    ' + $Meta.source)
    $lines += ('error:     ' + $Meta.error)
    $lines += ('uptime:    ' + [string]$Meta.uptimeMs + ' ms')
    $lines += ('startup:   ' + [string]$Meta.startupCrash)
    $lines += ('restart:   attempted=' + [string]$Meta.restart.attempted + ' relaunched=' + [string]$Meta.restart.relaunched)
    $lines += ''
    $lines += 'files:'
    foreach ($f in (Get-ChildItem -LiteralPath $Dir -File -ErrorAction SilentlyContinue)) {
        $lines += ('  ' + $f.Name + '  (' + $f.Length + ' bytes)')
    }
    try {
        Set-Content -LiteralPath (Join-Path $Dir 'README.txt') -Value ($lines -join "`r`n") -Encoding UTF8
    } catch {
        Write-Log ('readme write failed: ' + $_.Exception.Message)
    }
}

function Get-MemorySnapshot {
    try {
        $os = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop
        return @{
            totalMB      = [math]::Round($os.TotalVisibleMemorySize / 1024)
            freeMB       = [math]::Round($os.FreePhysicalMemory / 1024)
            commitLimitMB = [math]::Round($os.TotalVirtualMemorySize / 1024)
            commitFreeMB = [math]::Round($os.FreeVirtualMemory / 1024)
        }
    } catch {
        return @{ error = $_.Exception.Message }
    }
}

function Get-TopProcesses {
    try {
        $list = @()
        $procs = Get-Process -ErrorAction SilentlyContinue | Sort-Object -Property WorkingSet64 -Descending | Select-Object -First 10
        foreach ($proc in $procs) {
            $list += @{
                name    = $proc.ProcessName
                pid     = $proc.Id
                wsMB    = [math]::Round($proc.WorkingSet64 / 1MB)
                commitMB = [math]::Round($proc.PrivateMemorySize64 / 1MB)
            }
        }
        return $list
    } catch {
        return @()
    }
}

function Archive-CrashRecord {
    param([System.IO.FileInfo]$File, [string]$Reason)
    $id = Get-RecordId -Name $File.Name
    $dir = Join-Path $script:recordsDir $id
    New-Item -ItemType Directory -Force -Path $dir | Out-Null

    # Give the desktop shell a moment to finish appending diagnostics.
    $text = ''
    for ($i = 0; $i -lt 6; $i++) {
        try { $text = Get-Content -LiteralPath $File.FullName -Raw -Encoding UTF8 } catch { $text = '' }
        if ($text -match 'operation history collection complete') { break }
        if ($text -match 'operation history is best effort') { break }
        Start-Sleep -Milliseconds 700
    }

    try { Copy-Item -LiteralPath $File.FullName -Destination (Join-Path $dir 'crash.log') -Force } catch { Write-Log ('copy crash log failed: ' + $_.Exception.Message) }

    $header = Get-CrashHeader -Text $text
    $crashAtUtc = $File.LastWriteTimeUtc
    $bootAt = $null
    if (-not [string]::IsNullOrWhiteSpace($script:bootAtUtc)) {
        try { $bootAt = [datetime]::Parse($script:bootAtUtc).ToUniversalTime() } catch { $bootAt = $null }
    }
    $uptimeMs = -1
    if ($null -ne $bootAt) { $uptimeMs = [int]($crashAtUtc - $bootAt).TotalMilliseconds }
    $startupCrash = $false
    if ($uptimeMs -ge 0 -and $uptimeMs -lt $script:startupWindowMs) { $startupCrash = $true }
    if ($header.ContainsKey('phase') -and $header['phase'] -eq 'startup') { $startupCrash = $true }

    $active = Read-JsonFile -Path (Join-Path $script:stateDir 'active.json')
    $snapshot = Read-JsonFile -Path (Join-Path $script:stateDir 'session-snapshot.json')

    $meta = @{
        id            = $id
        createdAt     = (Get-Date).ToUniversalTime().ToString('o')
        crashAt       = $crashAtUtc.ToString('o')
        reason        = $Reason
        source        = $header['source']
        phase         = $header['phase']
        error         = $header['error']
        app           = $header['app']
        platform      = $header['platform']
        electron      = $header['electron']
        node          = $header['node']
        locale        = $header['locale']
        shellPidLogged = $header['shell pid']
        shellPid      = $script:shellPid
        hostPid       = $script:hostPid
        bootAt        = $script:bootAtUtc
        uptimeMs      = $uptimeMs
        startupCrash  = $startupCrash
        hostElevated  = $script:hostElevated
        originalFile  = $File.Name
        memory        = Get-MemorySnapshot
        topProcesses  = Get-TopProcesses
        active        = $active
        session       = $snapshot
        restart       = @{ attempted = $false; relaunched = $false; newPid = $null; reason = '' }
        resume        = @{ sessions = @(); delivered = $false }
    }

    $resumeSessions = @(Select-ResumeSessions)
    if ($resumeSessions.Count -gt 0) {
        $ids = @()
        foreach ($s in $resumeSessions) { $ids += [string]$s.sessionId }
        $meta.resume = @{ sessions = $ids; delivered = $false }
    }

    Write-JsonFile -Path (Join-Path $dir 'meta.json') -Value $meta | Out-Null
    Copy-SystemEvents -Dir $dir
    if ($null -ne $active -or $null -ne $snapshot) {
        Write-JsonFile -Path (Join-Path $dir 'session-excerpt.json') -Value @{ active = $active; snapshot = $snapshot } | Out-Null
    }
    Write-Readme -Dir $dir -Meta $meta
    Write-Log ('archived crash {0} (source={1} error={2})' -f $id, $header['source'], $header['error'])
    return @{ id = $id; dir = $dir; meta = $meta; resumeSessions = $resumeSessions }
}

function Update-CrashJournal {
    param($Meta)
    $path = Join-Path $script:stateDir 'crashes.jsonl'
    $entries = @()
    try {
        if (Test-Path -LiteralPath $path) {
            foreach ($line in (Get-Content -LiteralPath $path -Encoding UTF8)) {
                if ([string]::IsNullOrWhiteSpace($line)) { continue }
                try { $entries += ($line | ConvertFrom-Json) } catch { }
            }
        }
    } catch { }

    $entry = @{
        at           = $Meta.crashAt
        bootAt       = $Meta.bootAt
        startupCrash = [bool]$Meta.startupCrash
        uptimeMs     = $Meta.uptimeMs
        source       = $Meta.source
        recordId     = $Meta.id
    }
    $entries += $entry

    $consecutive = 0
    for ($i = $entries.Count - 1; $i -ge 0; $i--) {
        if ($entries[$i].startupCrash -eq $true) { $consecutive++ } else { break }
    }
    $giveUp = ($consecutive -ge $script:maxStartupCrashes)

    $lines = @()
    foreach ($e in $entries) { $lines += ($e | ConvertTo-Json -Compress) }
    try { Set-Content -LiteralPath $path -Value ($lines -join "`r`n") -Encoding UTF8 } catch { Write-Log 'journal write failed' }

    return @{ consecutive = $consecutive; giveUp = $giveUp }
}

# ---------------------------------------------------------------- process control

function Kill-AppTree {
    $ok = $false
    try {
        $out = & taskkill.exe /PID $script:shellPid /T /F 2>&1
        Write-Log ('taskkill: ' + (($out | Out-String) -replace "`r?`n", ' ').Trim())
    } catch {
        Write-Log ('taskkill failed: ' + $_.Exception.Message)
    }
    Start-Sleep -Milliseconds 1200
    if (Test-PidAlive -ProcessId $script:shellPid) {
        try { Stop-Process -Id $script:shellPid -Force -ErrorAction Stop } catch { Write-Log ('stop-process failed: ' + $_.Exception.Message) }
        Start-Sleep -Milliseconds 800
    }
    $ok = -not (Test-PidAlive -ProcessId $script:shellPid)
    if (-not $ok) {
        # last resort: stop any remaining Harness process started before now
        try {
            Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | ForEach-Object {
                try { Stop-Process -Id $_.Id -Force -ErrorAction Stop } catch { }
            }
        } catch { }
        Start-Sleep -Milliseconds 800
        $ok = -not (Test-PidAlive -ProcessId $script:shellPid)
    }
    Write-Log ('kill tree result: ' + [string]$ok)
    return $ok
}

function Start-App {
    if ([string]::IsNullOrWhiteSpace($script:appExe)) { throw 'app executable is unknown' }
    if ($script:hostElevated) {
        $startArgs = @{
            FilePath = $script:appExe
            WorkingDirectory = $script:appDir
            PassThru = $true
        }
        if (-not [string]::IsNullOrWhiteSpace($script:appArgs)) { $startArgs['ArgumentList'] = $script:appArgs }
        $proc = Start-Process @startArgs
        return $proc
    }
    $lnk = Join-Path $script:stateDir 'app-relaunch.lnk'
    try {
        $shell = New-Object -ComObject WScript.Shell
        $shortcut = $shell.CreateShortcut($lnk)
        $shortcut.TargetPath = $script:appExe
        if (-not [string]::IsNullOrWhiteSpace($script:appArgs)) { $shortcut.Arguments = $script:appArgs }
        $shortcut.WorkingDirectory = $script:appDir
        $shortcut.WindowStyle = 1
        $shortcut.Save()
        Start-Process -FilePath 'explorer.exe' -ArgumentList $lnk | Out-Null
        Start-Sleep -Milliseconds 2000
        $proc = Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Sort-Object -Property StartTime -Descending | Select-Object -First 1
        return $proc
    } finally {
        Remove-Item -LiteralPath $lnk -Force -ErrorAction SilentlyContinue
    }
}

function Restart-App {
    param($Meta, [string]$RecordDir)
    $result = @{
        attempted = $true
        at        = (Get-Date).ToUniversalTime().ToString('o')
        killed    = $false
        relaunched = $false
        newPid    = $null
        error     = ''
        attempts  = 0
    }
    Write-Heartbeat -State 'restarting' -Extra @{ recordId = '' }
    $result.killed = Kill-AppTree
    $killAt = Get-Date
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        $result.attempts = $attempt
        try {
            $proc = Start-App
            if ($null -ne $proc) {
                $started = $null
                try { $started = $proc.StartTime } catch { $started = $null }
                if ($null -eq $started -or $started -gt $killAt.AddSeconds(-2)) {
                    $result.relaunched = $true
                    $result.newPid = $proc.Id
                    break
                }
            }
            Start-Sleep -Seconds 3
            $candidate = Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Sort-Object -Property StartTime -Descending | Select-Object -First 1
            if ($null -ne $candidate) {
                $result.relaunched = $true
                $result.newPid = $candidate.Id
                break
            }
        } catch {
            $result.error = $_.Exception.Message
            Write-Log ('relaunch attempt {0} failed: {1}' -f $attempt, $result.error)
            Start-Sleep -Seconds 4
        }
    }
    Write-Log ('restart result: relaunched={0} newPid={1} attempts={2}' -f $result.relaunched, $result.newPid, $result.attempts)
    if (-not [string]::IsNullOrWhiteSpace($RecordDir)) {
        $metaPath = Join-Path $RecordDir 'meta.json'
        $current = Read-JsonFile -Path $metaPath
        if ($null -ne $current) {
            $current.restart = $result
            Write-JsonFile -Path $metaPath -Value $current | Out-Null
            Write-Readme -Dir $RecordDir -Meta $current
        }
    }
    return $result
}

function Prune-Records {
    try {
        $dirs = @(Get-ChildItem -LiteralPath $script:recordsDir -Directory -ErrorAction SilentlyContinue | Sort-Object -Property Name -Descending)
        if ($dirs.Count -le $script:keepRecords) { return }
        for ($i = $script:keepRecords; $i -lt $dirs.Count; $i++) {
            Remove-Item -LiteralPath $dirs[$i].FullName -Recurse -Force -ErrorAction SilentlyContinue
        }
    } catch { }
}

function Get-NewCrashFiles {
    $out = @()
    if ([string]::IsNullOrWhiteSpace($script:logsDir)) { return $out }
    if (-not (Test-Path -LiteralPath $script:logsDir)) { return $out }
    $items = Get-ChildItem -LiteralPath $script:logsDir -Filter 'crash-*.log' -File -ErrorAction SilentlyContinue
    foreach ($item in $items) {
        if ($script:seen.ContainsKey($item.Name)) { continue }
        if ($item.LastWriteTimeUtc -ge $script:watermarkUtc) { $out += $item }
    }
    $out = @($out | Sort-Object -Property LastWriteTimeUtc)
    return $out
}

# ---------------------------------------------------------------- main loop

New-Item -ItemType Directory -Force -Path $script:recordsDir | Out-Null
if ($null -ne $script:p.watermarkUtc -and -not [string]::IsNullOrWhiteSpace([string]$script:p.watermarkUtc)) {
    try { $script:watermarkUtc = [datetime]::Parse([string]$script:p.watermarkUtc).ToUniversalTime() } catch { }
}
try {
    if (Test-Path -LiteralPath $script:recordsDir) {
        foreach ($dir in (Get-ChildItem -LiteralPath $script:recordsDir -Directory -ErrorAction SilentlyContinue)) {
            $meta = Read-JsonFile -Path (Join-Path $dir.FullName 'meta.json')
            if ($null -ne $meta -and -not [string]::IsNullOrWhiteSpace([string]$meta.originalFile)) {
                $script:seen[[string]$meta.originalFile] = $true
            }
        }
    }
} catch { }

Write-Log ('watchdog start pid={0} shell={1} host={2} elevated={3} launcher={4}' -f $PID, $script:shellPid, $script:hostPid, $script:hostElevated, $script:launcher)
Write-Heartbeat -State 'running' -Extra @{}

$stopRequested = $false
while (-not $stopRequested) {
    if (Test-Path -LiteralPath (Join-Path $script:stateDir 'stop')) {
        Write-Log 'stop file detected'
        $stopRequested = $true
        break
    }

    $manual = $null
    $manualPath = Join-Path $script:stateDir 'restart-now.json'
    if (Test-Path -LiteralPath $manualPath) {
        $manual = Read-JsonFile -Path $manualPath
        Remove-Item -LiteralPath $manualPath -Force -ErrorAction SilentlyContinue
        Write-Log 'manual restart requested'
    }

    $shellAlive = Test-PidAlive -ProcessId $script:shellPid

    if (-not $shellAlive -and $null -eq $manual) {
        Write-Log 'shell is gone and no restart was requested; watchdog exits'
        Write-Heartbeat -State 'exited' -Extra @{ note = 'application closed' }
        break
    }

    $crashes = @(Get-NewCrashFiles)
    if ($crashes.Count -gt 0) {
        Start-Sleep -Milliseconds $script:restartDelayMs
        $file = $crashes[$crashes.Count - 1]
        $script:seen[$file.Name] = $true
        if ($file.LastWriteTimeUtc -gt $script:watermarkUtc) { $script:watermarkUtc = $file.LastWriteTimeUtc }

        $archived = Archive-CrashRecord -File $file -Reason 'crash-log'
        Write-Log ('archive: resume candidates = ' + @($archived.resumeSessions).Count)
        $journal = Update-CrashJournal -Meta $archived.meta
        $script:seen[$file.Name] = $true
        Prune-Records

        if ($archived.resumeSessions.Count -gt 0) {
            Write-ResumeMarker -Sessions $archived.resumeSessions -RecordId $archived.id -RecordDir $archived.dir -ErrorText ([string]$archived.meta.error)
        } else {
            Write-Log 'no running session to resume'
        }

        if (-not $script:autoRestart) {
            Write-Log 'auto restart disabled; crash recorded only'
            $archived.meta.restart = @{ attempted = $false; relaunched = $false; newPid = $null; reason = 'disabled' }
            Write-JsonFile -Path (Join-Path $archived.dir 'meta.json') -Value $archived.meta | Out-Null
            Write-Heartbeat -State 'running' -Extra @{ recordId = $archived.id }
        } elseif ($journal.giveUp) {
            Write-Log ('give up: {0} consecutive startup crashes (max {1})' -f $journal.consecutive, $script:maxStartupCrashes)
            $archived.meta.restart = @{ attempted = $false; relaunched = $false; newPid = $null; reason = 'gave-up'; consecutive = $journal.consecutive }
            Write-JsonFile -Path (Join-Path $archived.dir 'meta.json') -Value $archived.meta | Out-Null
            Write-Heartbeat -State 'gave-up' -Extra @{ recordId = $archived.id; consecutive = $journal.consecutive }
            $script:stateLabel = 'gave-up'
        } else {
            $result = Restart-App -Meta $archived.meta -RecordDir $archived.dir
            if ($result.relaunched) {
                Write-Heartbeat -State 'restarted' -Extra @{ recordId = $archived.id; newPid = $result.newPid }
                break
            }
            Write-Heartbeat -State 'restart-failed' -Extra @{ recordId = $archived.id }
        }
        continue
    }

    if ($null -ne $manual) {
        $recDir = ''
        $recId = ''
        if ($null -ne $manual -and -not [string]::IsNullOrWhiteSpace([string]$manual.recordId)) {
            $recId = [string]$manual.recordId
            $recDir = Join-Path $script:recordsDir $recId
        }
        $sessions = Select-ResumeSessions -AllowIdleFallback $false
        if ($sessions.Count -gt 0) {
            Write-ResumeMarker -Sessions $sessions -RecordId $recId -RecordDir $recDir -ErrorText 'manual restart'
        }
        $result = Restart-App -Meta $null -RecordDir $recDir
        if ($result.relaunched) {
            Write-Heartbeat -State 'restarted' -Extra @{ recordId = $recId; newPid = $result.newPid; manual = $true }
            break
        }
        Write-Heartbeat -State 'restart-failed' -Extra @{ recordId = $recId; manual = $true }
        break
    }

    Write-Heartbeat -State $script:stateLabel -Extra @{}
    Start-Sleep -Milliseconds $script:pollMs
}

Write-Log 'watchdog stop'
