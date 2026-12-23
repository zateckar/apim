<#
.SYNOPSIS
  Start, stop or inspect the whole stack on Windows. It runs in a WSL VM: scripts/stack.sh is the
  stack, and this passes the command on.

.DESCRIPTION
  -Up returns once every piece has answered, and the stack then runs until -Down. -Rebuild also seeds
  again, which mints new gateway tokens. The VM is APIM-Gateway-Lab, or the one APIM_WSL_DISTRO names.

.EXAMPLE
  pwsh -File scripts/stack.ps1 -Setup     # once: Bun and Rust in the VM
  pwsh -File scripts/stack.ps1 -Up
  pwsh -File scripts/stack.ps1 -Status
  pwsh -File scripts/stack.ps1 -Down
#>
[CmdletBinding()]
param(
  [switch] $Setup,
  [switch] $Up,
  [switch] $Down,
  [switch] $Status,
  [switch] $Rebuild
)

$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "wsl.ps1")

if ($Setup) { Invoke-Stack setup; exit $LASTEXITCODE }
if ($Down) { Invoke-Stack down; exit $LASTEXITCODE }
if ($Status) { Invoke-Stack status; exit $LASTEXITCODE }
if (-not $Up) {
  Write-Host "usage: stack.ps1 -Setup | -Up [-Rebuild] | -Down | -Status"
  exit 1
}

# A Windows program on one of these ports would answer in the stack's place, and WSL says nothing
# when it cannot forward one. wslrelay is WSL's own forwarding, and scripts/stack.sh checks the VM.
$taken = Get-NetTCPConnection -State Listen -LocalPort 8080, 8081, 8082, 8083, 8084, 9080, 9081, 9085, 9086, 9087 -ErrorAction SilentlyContinue |
  ForEach-Object { [pscustomobject]@{ Port = $_.LocalPort; Program = (Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue).ProcessName } } |
  Where-Object Program -NE "wslrelay" | Sort-Object Port -Unique
if ($taken) { throw "these ports are taken on Windows: $(($taken | ForEach-Object { "$($_.Port) ($($_.Program))" }) -join ', ')" }

Start-Stack (@("run") + @(if ($Rebuild) { "--rebuild" }))
Invoke-Stack wait
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Write-Host "  walkthrough pwsh -File scripts/demo.ps1"
Write-Host "  stop        pwsh -File scripts/stack.ps1 -Down"
