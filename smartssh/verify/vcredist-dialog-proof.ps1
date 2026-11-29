# Smart SSH — prove the VC++ runtime dialog on a real Electron main process (VM 210, session 0).
#
# Why this exists: the app-side failure was "splash forever, no window, nothing said". The unit test
# (vcredistStartup.test.mjs) proves the decision loop; this proves the *wiring* — that the shipped main
# process, when the runtime looks missing, creates exactly one native message box and no application
# window, and that closing that box ends the process with exit code 3.
#
# SSH lands in session 0, so the window is on a non-interactive window station: visible=False is normal
# and there is nothing to screenshot. Enumerate the windows of the pid we started, assert on class +
# title, then close the dialog with WM_CLOSE and read the exit code.
#
# Two traps this script paid for, both of which produced a confident wrong answer first:
#   1. `GetWindowTextW` declared without CharSet=Unicode is marshalled as ANSI, so the title of a wide
#      window arrives as its first character ("Smart SSH · 需要…" reads as "S") and every title assertion
#      fails against a dialog that is in fact correct.
#   2. Electron creates Chrome_WidgetWin_0 / Base_PowerMessageWindow / the preferences host during
#      start-up. Waiting for "any Chrome_WidgetWin_*" returns on the first poll, before app.on('ready')
#      has shown the message box, so the run reports "no dialog" while a dialog is about to appear.
#      The application window is Chrome_WidgetWin_1.
param(
    [Parameter(Mandatory = $true)][string]$Electron,
    [Parameter(Mandatory = $true)][string]$AppDir,
    [switch]$Simulate,
    [int]$WaitSeconds = 60
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

Add-Type @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class SmartSshWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr h, uint msg, IntPtr w, IntPtr l);
  public class Win {
    public long Hwnd; public uint Pid; public string Class; public string Title; public bool Visible;
  }
  public static List<Win> List() {
    var outp = new List<Win>();
    EnumWindows((h, l) => {
      var t = new StringBuilder(1024); GetWindowTextW(h, t, 1024);
      var c = new StringBuilder(256); GetClassNameW(h, c, 256);
      uint pid; GetWindowThreadProcessId(h, out pid);
      outp.Add(new Win { Hwnd = h.ToInt64(), Pid = pid, Class = c.ToString(), Title = t.ToString(), Visible = IsWindowVisible(h) });
      return true;
    }, IntPtr.Zero);
    return outp;
  }
  public static void Close(long hwnd) { PostMessageW(new IntPtr(hwnd), 0x0010, IntPtr.Zero, IntPtr.Zero); }
}
"@

function Windows-Of([int]$processId) {
    [SmartSshWin]::List() | Where-Object { $_.Pid -eq $processId }
}

$startInfo = New-Object System.Diagnostics.ProcessStartInfo
$startInfo.FileName = $Electron
$startInfo.Arguments = '"' + $AppDir + '"'
$startInfo.UseShellExecute = $false
if ($Simulate) { $startInfo.EnvironmentVariables['SMARTSSH_SIMULATE_MISSING_VCRUNTIME'] = '1' }
else { $startInfo.EnvironmentVariables.Remove('SMARTSSH_SIMULATE_MISSING_VCRUNTIME') }

$proc = [System.Diagnostics.Process]::Start($startInfo)
Write-Output ('PROC  pid=' + $proc.Id + ' simulate=' + [bool]$Simulate)

$deadline = (Get-Date).AddSeconds($WaitSeconds)
$dialog = $null
$mainWindow = $null
$seen = @()
# Electron always creates Chrome_WidgetWin_0 / Base_PowerMessageWindow / the preferences host at start-up,
# so break on the *app* window only (Chrome_WidgetWin_1) and, in the simulated case, wait the full window
# for the message box: breaking on any Chrome_WidgetWin_* left the dialog unexamined and the process hung.
while ((Get-Date) -lt $deadline) {
    $wins = @(Windows-Of $proc.Id)
    foreach ($w in $wins) { $seen += ($w.Class + '|' + $w.Title) }
    $dialog = $wins | Where-Object { $_.Class -eq '#32770' } | Select-Object -First 1
    $mainWindow = $wins | Where-Object { $_.Class -eq 'Chrome_WidgetWin_1' } | Select-Object -First 1
    if ($dialog) { break }
    if (-not $Simulate -and $mainWindow) { break }
    if ($proc.HasExited) { break }
    Start-Sleep -Milliseconds 400
}

foreach ($line in ($seen | Select-Object -Unique)) { Write-Output ('WINDOW ' + $line) }
Write-Output ('DIALOG=' + [bool]$dialog + ' MAINWINDOW=' + [bool]$mainWindow)

if ($dialog) {
    Write-Output ('DIALOG_CLASS=' + $dialog.Class)
    Write-Output ('DIALOG_TITLE=' + $dialog.Title)
    [SmartSshWin]::Close($dialog.Hwnd)
}

# Only a run whose dialog was closed should end: the control run is a healthy app that keeps running.
if ($Simulate -or $dialog) {
    if (-not $proc.WaitForExit($WaitSeconds * 1000)) {
        Write-Output 'EXITCODE=timeout'
        Write-Output 'VERDICT=FAIL process did not exit after the dialog was closed'
        try { $proc.Kill() } catch {}
        exit 1
    }
    Write-Output ('EXITCODE=' + $proc.ExitCode)
} else {
    Write-Output 'EXITCODE=running'
}

if ($Simulate) {
    $ok = $dialog -and ($dialog.Class -eq '#32770') -and ($dialog.Title -like '*Smart SSH*') -and
          ($dialog.Title -like '*Visual C++*') -and (-not $mainWindow) -and ($proc.ExitCode -eq 3)
    if ($ok) { Write-Output 'VERDICT=PASS dialog only, no main window, exit 3' }
    else { Write-Output 'VERDICT=FAIL expected one #32770 dialog, no Chrome_WidgetWin_1, exit 3'; exit 1 }
} else {
    # A healthy start does NOT exit: the point of the control run is that the runtime dialog never appears
    # and an application window does. Waiting for an exit code here would mark a working app as a failure.
    if ($mainWindow -and -not $dialog) {
        Write-Output 'VERDICT=PASS main window created, no runtime dialog'
        try { $proc.Kill() } catch {}
    } else {
        Write-Output 'VERDICT=FAIL expected a Chrome_WidgetWin_1 app window and no #32770 dialog'
        try { $proc.Kill() } catch {}
        exit 1
    }
}
exit 0
