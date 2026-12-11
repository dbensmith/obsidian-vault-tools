<#
.SYNOPSIS
  Bootstrap a Windows machine without mise: install mise with its official
  installer, `mise trust`, `mise install`, then `mise run setup`.
  Idempotent; safe to re-run.

.PARAMETER Role
  Machine role passed through to setup: desktop|headless. Accepts both
  `-Role headless` and `--role headless` / `--role=headless`.

.DESCRIPTION
  The 1Password CLI is NOT installed or logged into by this script. If `op`
  is missing, the official install link is printed and the script stops
  before setup. On a headless machine `op` uses `op signin` or a service
  account token (OP_SERVICE_ACCOUNT_TOKEN).

.EXAMPLE
  .\bootstrap.ps1 --role headless
#>
[CmdletBinding()]
param(
  [Parameter(Position = 0)]
  [string]$Role,

  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$RemainingArgs
)

$ErrorActionPreference = 'Stop'

# --role may arrive via $RemainingArgs (PowerShell does not bind `--role`).
for ($i = 0; $i -lt $RemainingArgs.Count; $i++) {
  $arg = $RemainingArgs[$i]
  if ($arg -eq '--role') {
    if ($i + 1 -ge $RemainingArgs.Count) {
      [Console]::Error.WriteLine('bootstrap: --role requires desktop|headless')
      exit 2
    }
    $Role = $RemainingArgs[$i + 1]
    $i++
  } elseif ($arg -like '--role=*') {
    $Role = $arg.Substring('--role='.Length)
  } elseif ($arg -eq '--help' -or $arg -eq '-h') {
    Get-Help $PSCommandPath -Detailed
    exit 0
  } else {
    [Console]::Error.WriteLine("bootstrap: unknown argument: $arg (try --help)")
    exit 2
  }
}
if ($Role -and $Role -notin @('desktop', 'headless')) {
  [Console]::Error.WriteLine("bootstrap: --role must be desktop|headless (got: $Role)")
  exit 2
}

# Run everything from the repo root (this script's directory).
Push-Location $PSScriptRoot
try {
  # --- mise (official installer only; no package-manager-specific paths) ---
  if (-not (Get-Command mise -ErrorAction SilentlyContinue)) {
    $miseExe = Join-Path $HOME '.local\bin\mise.exe'
    if (Test-Path $miseExe) {
      # Installed by a previous run but not on this session's PATH yet.
      $env:Path = "$HOME\.local\bin;$env:Path"
    } else {
      Write-Host '==> mise not found; installing with the official installer (https://mise.run/powershell)'
      Invoke-Expression (Invoke-RestMethod https://mise.run/powershell)
      # The installer adds ~/.local/bin to the USER Path; refresh this session.
      $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
      if ($userPath) { $env:Path = "$userPath;$env:Path" }
      if (-not (Get-Command mise -ErrorAction SilentlyContinue) -and (Test-Path $miseExe)) {
        $env:Path = "$HOME\.local\bin;$env:Path"
      }
    }
  }
  if (-not (Get-Command mise -ErrorAction SilentlyContinue)) {
    throw 'mise still not on PATH after install (expected ~/.local/bin/mise.exe). Open a new terminal and re-run.'
  }

  Write-Host '==> mise trust'
  mise trust
  if ($LASTEXITCODE -ne 0) { throw "mise trust failed (exit $LASTEXITCODE)" }
  Write-Host '==> mise install'
  mise install
  if ($LASTEXITCODE -ne 0) { throw "mise install failed (exit $LASTEXITCODE)" }

  # --- 1Password CLI: never installed/logged into here; stop before setup ---
  if (-not (Get-Command op -ErrorAction SilentlyContinue)) {
    [Console]::Error.WriteLine('bootstrap: the 1Password CLI (`op`) is not installed; setup needs it to seed local config.')
    [Console]::Error.WriteLine('Install it from the official instructions: https://developer.1password.com/docs/cli/get-started/')
    [Console]::Error.WriteLine('On a headless machine, sign in with `op signin` or set OP_SERVICE_ACCOUNT_TOKEN.')
    exit 1
  }

  if ($Role) {
    Write-Host "==> mise run setup -- --role $Role"
    mise run setup -- --role $Role
  } else {
    Write-Host '==> mise run setup'
    mise run setup
  }
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  Write-Host '==> bootstrap complete'
}
finally {
  Pop-Location
}
