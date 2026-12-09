<#
.SYNOPSIS
  Helpers the local stack and the demo share for starting a data-plane gateway.

.DESCRIPTION
  The gateway is the Rust one in data-plane-rust/ (the only gateway this repository ships). On a
  workstation it runs as a cargo-built binary rather than from its container image, because the
  local stack's upstreams listen on 127.0.0.1 and a container cannot reach them there.

  The env file written by scripts/seed.ts is `KEY=VALUE` lines. The binary has no --env-file
  option, so the variables are put into this process's environment for the child to inherit and
  taken back out afterwards. The token therefore never reaches argv (review V1-12), as before.
#>

$GatewayCrate = "data-plane-rust"
$GatewayBinary = Join-Path $GatewayCrate "target/release/apim-gateway-qualification.exe"

function Get-GatewayBinary {
  param([switch] $Rebuild)
  if ($Rebuild -or -not (Test-Path $GatewayBinary)) {
    Write-Host "building the Rust gateway (cargo build --release --locked)"
    cargo build --release --locked --manifest-path "$GatewayCrate/Cargo.toml"
    if ($LASTEXITCODE -ne 0) { throw "cargo build of the Rust gateway failed" }
  }
  return (Resolve-Path $GatewayBinary).Path
}

function Start-GatewayProcess {
  param(
    [string] $Name,
    [string] $EnvFile,
    [string] $Binary,
    [string] $LogDir = ".data"
  )
  $set = @()
  foreach ($line in Get-Content $EnvFile) {
    $trimmed = $line.Trim()
    if ($trimmed -eq "" -or $trimmed.StartsWith("#") -or -not $trimmed.Contains("=")) { continue }
    $key, $value = $trimmed.Split("=", 2)
    [Environment]::SetEnvironmentVariable($key.Trim(), $value.Trim(), "Process")
    $set += $key.Trim()
  }
  try {
    $proc = Start-Process -FilePath $Binary -NoNewWindow -PassThru `
      -RedirectStandardOutput "$LogDir/$Name.out.log" -RedirectStandardError "$LogDir/$Name.err.log"
  } finally {
    foreach ($key in $set) { [Environment]::SetEnvironmentVariable($key, $null, "Process") }
  }
  return $proc
}
