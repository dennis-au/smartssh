# uia-smoke.ps1 — dump the Windows UI Automation (UIA) tree of a running SmartSSH window and
# assert that at least -MinNamed controls carry an accessible NAME.
#
# Why: Electron only builds a renderer accessibility tree when the main process asks for it
# (app.setAccessibilitySupportEnabled(true)) or when a screen reader announces itself. Automated
# clients never announce, so before that call the window is an empty shell to UIA — no terminal,
# no proposal bar, no approve/reject buttons. This script is the cheap, read-only proof that the
# tree is real: it never injects input (no SendKeys, no clicks, no Invoke) — it only reads.
#
# SESSION MATTERS. UIA is per-session: a process running in session 0 (e.g. `qm guest exec`, or a
# plain ssh login) sees NOTHING of a window owned by the interactive session 1. Run this in the
# same session that owns the app window, and read the reported `sessionId` in the JSON.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File uia-smoke.ps1 -MinNamed 5 -OutFile C:\work\uia-smoke.json
#   powershell ... -File uia-smoke.ps1 -Pid 1234 -MinNamed 5 -OutFile out.json
#
# Exit codes:
#   0  >= -MinNamed named controls (JSON written)
#   2  fewer named controls than -MinNamed (JSON written — the counts are the evidence)
#   3  no SmartSSH window found / UIA could not attach (JSON written with an error)
param(
    [int]$MinNamed = 5,
    [string]$OutFile = 'uia-smoke.json',
    [string]$ProcessName = 'Smart SSH',
    # Not named -Pid: $PID is a read-only automatic variable and binding a parameter to it throws.
    [Alias('Pid')][int]$ProcessId = 0,
    [int]$MaxControls = 2000
)

$ErrorActionPreference = 'Stop'

function Write-Json($payload, [string]$path) {
    $dir = Split-Path -Parent $path
    if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $json = $payload | ConvertTo-Json -Depth 6
    # UTF-8 without BOM: the repo's ci-status readers parse with utf-8-sig, PowerShell's own
    # Out-File adds a BOM which makes naive readers fail.
    [System.IO.File]::WriteAllText($path, $json, (New-Object System.Text.UTF8Encoding($false)))
}

$result = [ordered]@{
    generatedAt = (Get-Date).ToString('o')
    host        = $env:COMPUTERNAME
    sessionId   = (Get-Process -Id $PID).SessionId
    minNamed    = $MinNamed
    processName = $ProcessName
    window      = $null
    counts      = @{ total = 0; named = 0; distinctControlTypes = 0 }
    controls    = @()
    ok          = $false
    error       = $null
}

try {
    Add-Type -AssemblyName UIAutomationClient
    Add-Type -AssemblyName UIAutomationTypes

    # ---- locate the window ------------------------------------------------------------------
    if ($ProcessId -gt 0) {
        $proc = Get-Process -Id $ProcessId -ErrorAction Stop
    } else {
        $procs = @(Get-Process -Name $ProcessName -ErrorAction SilentlyContinue)
        if ($procs.Count -eq 0) { throw "no process named '$ProcessName' (is the app running in this session?)" }
        # A portable stub plus its Electron children share the name; prefer one with a visible window.
        $proc = $procs | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
        if (-not $proc) { $proc = $procs | Select-Object -First 1 }
    }
    if ($proc.MainWindowHandle -eq 0 -or $null -eq $proc.MainWindowHandle) {
        throw "process $($proc.ProcessName) ($($proc.Id)) has no main window in session $($result.sessionId)"
    }

    # ---- attach to the root AutomationElement ------------------------------------------------
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($proc.MainWindowHandle)
    if ($null -eq $root) { throw "AutomationElement.FromHandle returned null for hwnd $($proc.MainWindowHandle)" }

    $result.window = [ordered]@{
        processName = $proc.ProcessName
        pid         = $proc.Id
        handle      = $proc.MainWindowHandle
        title       = $proc.MainWindowTitle
        name        = $root.Current.Name
        controlType = $root.Current.ControlType.ProgrammaticName
        automationId = $root.Current.AutomationId
    }

    # ---- read every descendant; TreeScope.Descendants IS the recursion ----------------------
    # A read of another process's tree can throw for a stale element (the UI rebuilt mid-walk),
    # so each field is read defensively and a failed element is skipped rather than aborting.
    $found = $root.FindAll(
        [System.Windows.Automation.TreeScope]::Descendants,
        [System.Windows.Automation.Condition]::TrueCondition)
    $result.counts.total = $found.Count

    $rows = New-Object System.Collections.ArrayList
    $types = New-Object 'System.Collections.Generic.HashSet[string]'
    $named = 0
    $limit = [Math]::Min($found.Count, $MaxControls)
    for ($i = 0; $i -lt $limit; $i++) {
        $el = $found.Item($i)
        try {
            $name = $el.Current.Name
            $type = $el.Current.ControlType.ProgrammaticName
            $auto = $el.Current.AutomationId
        } catch {
            continue
        }
        if ($null -eq $name) { $name = '' }
        $name = ([string]$name).Trim()
        if ($name.Length -gt 0) { $named++ }
        [void]$types.Add([string]$type)
        [void]$rows.Add([ordered]@{
            name         = $name
            controlType  = [string]$type
            automationId = if ($null -eq $auto) { '' } else { ([string]$auto).Trim() }
        })
    }

    $result.controls = @($rows)
    $result.counts.named = $named
    $result.counts.distinctControlTypes = $types.Count
    $result.ok = ($named -ge $MinNamed)
} catch {
    $result.error = $_.Exception.Message
}

Write-Json -payload $result -path $OutFile

$namedCount = $result.counts.named
Write-Output ("uia-smoke: window=" + $(if ($result.window) { $result.window.name + ' hwnd=' + $result.window.handle } else { '<none>' }) +
    " session=$($result.sessionId) total=$($result.counts.total) named=$namedCount minNamed=$MinNamed out=$OutFile")
if ($result.error) { Write-Output ("uia-smoke: ERROR " + $result.error) }

if ($null -eq $result.window) { exit 3 }
if ($namedCount -ge $MinNamed) { exit 0 }
exit 2
