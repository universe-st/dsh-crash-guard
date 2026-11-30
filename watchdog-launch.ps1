# dsh-crash-guard launcher.
# Starts watchdog.ps1 through a route that survives the DSH process tree, waits
# for the watchdog heart beat, and prints one JSON result line.
# PowerShell 5.1 compatible, ASCII only.

param(
    [Parameter(Mandatory = $true)][string]$Payload
)

$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'

$raw = Get-Content -LiteralPath $Payload -Raw -Encoding UTF8
$p = $raw | ConvertFrom-Json
$stateDir = [string]$p.stateDir
$watchdog = [string]$p.watchdogScript

$psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
if (-not (Test-Path -LiteralPath $psExe)) { $psExe = 'powershell.exe' }

$argsLine = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $watchdog + '" -Payload "' + $Payload + '"'
$launchAt = Get-Date

function Wait-Checkin {
    param([int]$Seconds)
    $deadline = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $deadline) {
        $hb = $null
        try {
            $hbPath = Join-Path $stateDir 'watchdog.json'
            if (Test-Path -LiteralPath $hbPath) {
                $hb = (Get-Content -LiteralPath $hbPath -Raw -Encoding UTF8) | ConvertFrom-Json
            }
        } catch { $hb = $null }
        if ($null -ne $hb -and $null -ne $hb.pid) {
            $proc = Get-Process -Id ([int]$hb.pid) -ErrorAction SilentlyContinue
            if ($null -ne $proc -and $proc.StartTime -gt $launchAt.AddSeconds(-5)) {
                return $hb
            }
        }
        Start-Sleep -Milliseconds 400
    }
    return $null
}

$taskName = [string]$p.taskName
if ([string]::IsNullOrWhiteSpace($taskName)) { $taskName = 'dsh-crash-guard' }

function Test-TaskMatches {
    param($task)
    foreach ($a in @($task.Actions)) {
        if ($null -eq $a) { continue }
        if ([string]$a.Execute -eq $psExe -and [string]$a.Arguments -eq $argsLine) { return $true }
    }
    return $false
}

function Start-ViaTask {
    $action = New-ScheduledTaskAction -Execute $psExe -Argument $argsLine
    $trigger = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddYears(10))
    $userName = '{0}\{1}' -f $env:USERDOMAIN, $env:USERNAME
    # A task registered by an elevated host keeps RunLevel Highest, and the same
    # user cannot unregister or rewrite it without elevation. Try to (re)create
    # it, and when that fails reuse the existing task if it already runs this
    # watchdog with this payload.
    $registered = $false
    try {
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
    } catch { }
    try {
        $principal = New-ScheduledTaskPrincipal -UserId $userName -LogonType Interactive -RunLevel Highest
        Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Force -ErrorAction Stop | Out-Null
        $registered = $true
    } catch {
        try {
            $principal = New-ScheduledTaskPrincipal -UserId $userName -LogonType Interactive -RunLevel Limited
            Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Force -ErrorAction Stop | Out-Null
            $registered = $true
        } catch {
            $registered = $false
        }
    }
    if (-not $registered) {
        $existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
        $reusable = $false
        if ($null -ne $existing) { $reusable = Test-TaskMatches $existing }
        if (-not $reusable) { throw 'scheduled task could not be registered and no reusable task exists' }
    }
    Start-ScheduledTask -TaskName $taskName -ErrorAction Stop
    $hb = Wait-Checkin -Seconds 25
    if ($null -eq $hb) { throw 'scheduled task did not check in within 25s' }
    return $hb
}

function Start-ViaExplorer {
    $lnk = Join-Path $stateDir 'watchdog-launch.lnk'
    try {
        $shell = New-Object -ComObject WScript.Shell
        $shortcut = $shell.CreateShortcut($lnk)
        $shortcut.TargetPath = $psExe
        $shortcut.Arguments = $argsLine
        $shortcut.WorkingDirectory = $stateDir
        $shortcut.WindowStyle = 7
        $shortcut.Save()
        Start-Process -FilePath 'explorer.exe' -ArgumentList $lnk | Out-Null
        $hb = Wait-Checkin -Seconds 25
        if ($null -eq $hb) { throw 'explorer route did not check in within 25s' }
        return $hb
    } finally {
        Remove-Item -LiteralPath $lnk -Force -ErrorAction SilentlyContinue
    }
}

function Start-ViaSpawn {
    Start-Process -FilePath $psExe -ArgumentList $argsLine -WindowStyle Hidden | Out-Null
    $hb = Wait-Checkin -Seconds 20
    if ($null -eq $hb) { throw 'spawned watchdog did not check in within 20s' }
    return $hb
}

$result = @{ ok = $false; launcher = ''; pid = $null; error = ''; tried = @() }
$order = @()
if ($null -ne $p.launchers) {
    foreach ($item in @($p.launchers)) {
        $name = [string]$item
        if (-not [string]::IsNullOrWhiteSpace($name)) { $order += $name }
    }
}
if ($order.Count -eq 0) { $order = @('scheduled-task', 'explorer', 'spawn') }

foreach ($name in $order) {
    $result.tried += $name
    try {
        $hb = $null
        if ($name -eq 'scheduled-task') { $hb = Start-ViaTask }
        elseif ($name -eq 'explorer') { $hb = Start-ViaExplorer }
        elseif ($name -eq 'spawn') { $hb = Start-ViaSpawn }
        else { throw ('unknown launcher: ' + $name) }
        $result.ok = $true
        $result.launcher = $name
        $result.pid = [int]$hb.pid
        $result.error = ''
        break
    } catch {
        $result.error = $_.Exception.Message
    }
}

$result | ConvertTo-Json -Compress