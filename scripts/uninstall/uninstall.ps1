<#
==============================================================================
agens uninstaller launcher — Windows           (Linux/macOS: uninstall.sh)
------------------------------------------------------------------------------
Checks that Node.js is available, then hands the work to uninstall.mjs.
Your environments, workspaces, and projects are kept. Docker containers,
images, and volumes are not touched.

  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\uninstall\uninstall.ps1 -DryRun
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\uninstall\uninstall.ps1
==============================================================================
#>
[CmdletBinding()]
param(
  [switch]$DryRun,
  [string]$HomeDir = ""
)

$ErrorActionPreference = "Stop"
try {
  $CurrentIdentity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $CurrentPrincipal = New-Object Security.Principal.WindowsPrincipal($CurrentIdentity)
  if ($CurrentPrincipal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host ""
    Write-Host "Note: agens installs for the current user. Administrator rights are not required;" -ForegroundColor Yellow
    Write-Host "a normal PowerShell is the supported and safer way to run this." -ForegroundColor Yellow
    Write-Host ""
  }
} catch {
  # Windows-only identity check; ignore on non-Windows PowerShell hosts.
}
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Core = Join-Path $ScriptDir "uninstall.mjs"

$Node = Get-Command node -ErrorAction SilentlyContinue
if (-not $Node) {
  Write-Host ""
  Write-Host "   [xx] Node.js is required to run the agens uninstaller." -ForegroundColor Red
  Write-Host ""
  exit 1
}

if (-not (Test-Path $Core)) {
  Write-Host ""
  Write-Host "   [xx] uninstall.mjs is missing next to this launcher." -ForegroundColor Red
  Write-Host "        Run the uninstaller from a clone of the agens repository."
  Write-Host ""
  exit 1
}

$CoreArgs = @()
if ($DryRun) { $CoreArgs += "--dry-run" }
if (-not [string]::IsNullOrWhiteSpace($HomeDir)) { $CoreArgs += @("--home", $HomeDir) }

& node $Core @CoreArgs
exit $LASTEXITCODE
