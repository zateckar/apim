<#
.SYNOPSIS
  Helpers the local stack and the demo share for running scripts/stack.sh in the WSL VM.

.DESCRIPTION
  The gateway compiles on Linux only, so the whole local stack runs in a WSL VM. WSL forwards
  localhost, so every address is the one it would be if the stack ran on Windows.

  A VM is shut down once no Windows process is attached to it, whatever is still running inside. So
  each long-running piece is a hidden wsl.exe of its own, which ends when the piece does.
#>

$StackDistro = $env:APIM_WSL_DISTRO ?? "APIM-Gateway-Lab"
$StackRepo = Split-Path $PSScriptRoot -Parent

# Settings given in the calling shell (README, "A real Kafka") go along; WSL passes on only the
# variables that WSLENV names.
$forward = @(Get-ChildItem Env: | Where-Object Name -Match '^(KAFKA|ELK|LOGS|LEANIX|AUTH|OIDC)_' | ForEach-Object Name) + "APIM_STACK_DIR"
$env:WSLENV = (@($env:WSLENV -split ":" | Where-Object { $_ }) + $forward | Select-Object -Unique) -join ":"

function Get-StackArguments { param([string[]] $Command) @("-d", $StackDistro, "-u", "root", "--cd", $StackRepo, "--", "bash", "scripts/stack.sh") + $Command }

# Runs one command to its end; the caller reads $LASTEXITCODE.
function Invoke-Stack { param([string[]] $Command) & wsl.exe (Get-StackArguments $Command) }

# Starts a command that stays, without waiting for it.
function Start-Stack {
  param([string[]] $Command, [string] $InputFile)
  # Start-Process joins its arguments with spaces and quotes none of them.
  $arguments = Get-StackArguments $Command | ForEach-Object { if ($_ -match '\s') { "`"$_`"" } else { $_ } }
  $more = if ($InputFile) { @{ RedirectStandardInput = $InputFile } } else { @{} }
  Start-Process -FilePath "wsl.exe" -ArgumentList $arguments -WindowStyle Hidden @more
}
