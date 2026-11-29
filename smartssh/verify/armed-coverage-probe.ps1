# Behavioural probe for armedCoverage.test.mjs; also runnable directly on PowerShell.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'judgeFailure.ps1')

$name = 'armed coverage is exercised (>=1 armed case or an explicit waiver)'
$failure = 'armed coverage: 0/3 cases armed (armed>=1 required) no armed case: every case is unarmed and armedWaived.reason is not set'
$waiver = 'armed coverage: 0/3 cases armed (explicitly waived:fixture pushes no relay token)'
$live = 'live measurements: 1/3 (measured:true only; declared cases excluded)'
$without = @("FAIL     $name  $failure", 'JUDGE FAILED (1):', "  JUDGE FAIL: $name  $failure", '50 pass / 1 fail / 1 skipped', $live)
$failed = @("FAIL     $name  $failure", "  $failure  ") + $without[1..4]
$waived = @("PASS     $name  $waiver", $waiver, '51 pass / 0 fail / 1 skipped', $live)

if ((Get-ArmedCoverageLine -Lines $failed) -cne $failure) { throw 'armed coverage: failed to extract the standalone failure line' }
if ((Get-ArmedCoverageLine -Lines $waived) -cne $waiver) { throw 'armed coverage: failed to extract the standalone waiver line' }
if ($null -ne (Get-ArmedCoverageLine -Lines $without)) { throw 'armed coverage: accepted a transcript without a standalone line' }
$reasons = @(Get-JudgeFailureLines -Lines $failed)
if ($reasons.Count -ne 1 -or $reasons[0] -notmatch 'no armed case') { throw 'armed coverage: the Windows failure summary lost the no armed case reason' }
Write-Output 'PASS  PowerShell armed-coverage transcript probe'
