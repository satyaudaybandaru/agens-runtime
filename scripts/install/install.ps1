<#
==============================================================================
agens installer launcher — Windows              (Linux/macOS: install.sh)
------------------------------------------------------------------------------
Checks that Node.js can run the shared installer core, then hands every
decision to install.mjs. Missing dependencies are collected and printed once;
nothing is installed with winget, choco, or an elevated shell.

  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install\install.ps1
  powershell -NoProfile -File scripts\install\install.ps1 -Cli -DryRun
  powershell -NoProfile -File scripts\install\install.ps1 -RepoUrl https://github.com/satyaudaybandaru/agens-runtime.git
  powershell -NoProfile -File scripts\install\install.ps1 -NoLaunch   # skip the first app launch
==============================================================================
#>
[CmdletBinding()]
param(
  [switch]$All,
  [switch]$Cli,
  [switch]$DryRun,
  [int]$Port = 0,
  [string]$HomeDir = "",
  [string]$RepoUrl = "",
  [string]$Into = "",
  [string]$Agents = "",
  [switch]$SkipDeps,
  [switch]$SkipBuild,
  [switch]$NoPath,
  [switch]$NoShortcuts,
  [switch]$NoLaunch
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
$Core = Join-Path $ScriptDir "install.mjs"
$MinMajor = 22
$MinMinor = 12

function Fail([string]$Message) {
  Write-Host ""
  Write-Host "   [xx] $Message" -ForegroundColor Red
  Write-Host ""
  exit 1
}

if ($All -and $Cli) { Fail "Choose either -All or -Cli, not both." }

$Node = Get-Command node -ErrorAction SilentlyContinue
if (-not $Node) {
  Write-Host ""
  Write-Host "Node.js 22.12 or newer is required." -ForegroundColor White
  Write-Host "   Install it from https://nodejs.org/ and run this again."
  Write-Host ""
  exit 1
}

$Version = & node -p "process.versions.node" 2>$null
$Parts = $Version.Split(".")
$Major = [int]$Parts[0]
$Minor = [int]$Parts[1]
if (($Major -lt $MinMajor) -or (($Major -eq $MinMajor) -and ($Minor -lt $MinMinor))) {
  Fail "Node $Version is too old; agens needs $MinMajor.$MinMinor+. Install a newer Node and run this again."
}

if (-not (Test-Path $Core)) {
  if ([string]::IsNullOrWhiteSpace($RepoUrl)) { $RepoUrl = $env:AGENS_REPO }
  if ([string]::IsNullOrWhiteSpace($RepoUrl)) {
    Fail "install.mjs is missing next to this launcher. Run from a clone of the repository, or pass -RepoUrl <git-url>."
  }
  if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
    Fail "Git is required to clone agens. Install Git, or run from a clone."
  }
  if ([string]::IsNullOrWhiteSpace($Into)) { $Into = Join-Path $env:USERPROFILE "agens" }
  if (Test-Path (Join-Path $Into ".git")) {
    Write-Host "Updating $Into"
    & git -C $Into pull --ff-only
    if ($LASTEXITCODE -ne 0) { Fail "could not update $Into" }
  } elseif (Test-Path $Into) {
    Fail "$Into exists but is not a git repository. Choose another location with -Into."
  } else {
    Write-Host "Cloning agens into $Into"
    $Parent = Split-Path -Parent $Into
    if (-not (Test-Path $Parent)) { New-Item -ItemType Directory -Force -Path $Parent | Out-Null }
    & git clone --depth 1 $RepoUrl $Into
    if ($LASTEXITCODE -ne 0) { Fail "could not clone $RepoUrl" }
  }
  $Core = Join-Path $Into "scripts\install\install.mjs"
  if (-not (Test-Path $Core)) { Fail "the cloned checkout has no scripts\install\install.mjs" }
}

$CoreArgs = @()
if ($Cli) { $CoreArgs += "--cli" } else { $CoreArgs += "--all" }
if ($DryRun) { $CoreArgs += "--dry-run" }
if ($Port -gt 0) { $CoreArgs += @("--port", "$Port") }
if (-not [string]::IsNullOrWhiteSpace($HomeDir)) { $CoreArgs += @("--home", $HomeDir) }
if (-not [string]::IsNullOrWhiteSpace($RepoUrl)) { $CoreArgs += @("--repo", $RepoUrl) }
if (-not [string]::IsNullOrWhiteSpace($Into)) { $CoreArgs += @("--into", $Into) }
if (-not [string]::IsNullOrWhiteSpace($Agents)) { $CoreArgs += @("--agents", $Agents) }
if ($SkipDeps) { $CoreArgs += "--skip-deps" }
if ($SkipBuild) { $CoreArgs += "--skip-build" }
if ($NoPath) { $CoreArgs += "--no-path" }
if ($NoShortcuts) { $CoreArgs += "--no-shortcuts" }
if ($NoLaunch) { $CoreArgs += "--no-launch" }

& node $Core @CoreArgs
exit $LASTEXITCODE
