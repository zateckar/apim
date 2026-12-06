param(
    [Parameter(Mandatory)] [string] $Reports,
    [string[]] $Labels = @('rust-a', 'go-a', 'go-b', 'rust-b'),
    [string[]] $SampleDirectories = @('gateway-secure-cpu', 'gateway-secure-cpu-late')
)

$ErrorActionPreference = 'Stop'
$sources = @{}
foreach ($directory in $SampleDirectories) {
    $file = Join-Path $Reports "$directory/windows-hyperv-guest-cpu.csv"
    if (Test-Path -LiteralPath $file) { $sources[$directory] = Import-Csv -LiteralPath $file }
}
$culture = [Globalization.CultureInfo]::InvariantCulture

foreach ($label in $Labels) {
    $run = Get-Content -LiteralPath (Join-Path $Reports "gateway-secure-$label.json") -Raw | ConvertFrom-Json
    $start = [long] $run.startedAt
    $end = $start + 1000L * $run.seconds
    $best = $null
    foreach ($source in $sources.Keys) {
        $physical = @{}
        $timestamps = @{}
        foreach ($sample in $sources[$source]) {
            $at = [long] $sample.UnixMs
            if ($at -lt $start -or $at -ge $end) { continue }
            $class = [int] $sample.EfficiencyClass
            $physical[$class] += [double]::Parse($sample.GuestRuntimePct, $culture)
            $timestamps[$at] = $true
        }
        if ($physical.Count -eq 2 -and ($null -eq $best -or $timestamps.Count -gt $best.Count)) {
            $best = @{ Count = $timestamps.Count; Times = $physical; Source = $source }
        }
    }
    if ($null -eq $best) {
        throw "The physical CPU counter did not sample both classes for $label."
    }
    $physical = $best.Times
    $classes = @($physical.Keys | Sort-Object)
    $guestTime = $physical[$classes[0]] + $physical[$classes[1]]
    $gatewayCpuMs = 0
    for ($i = 0; $i -lt $run.before.Count; $i++) {
        $before = $run.before[$i]
        $after = $run.after[$i]
        if (!$after -or $before.port -ne $after.port -or $before.runId -ne $after.runId -or $before.configDigest -ne $after.configDigest) {
            throw "Replica identity or config changed while $label was measured."
        }
        $gatewayCpuMs += $after.process.cpuUserMs + $after.process.cpuSystemMs - $before.process.cpuUserMs - $before.process.cpuSystemMs
    }
    [pscustomobject] @{
        Trial                = $label
        Samples              = $best.Count
        CounterDirectory     = $best.Source
        PerformanceCpuShare = [math]::Round(100 * $physical[$classes[1]] / $guestTime, 2)
        PhysicalGuestCores   = [math]::Round($guestTime / (100 * $best.Count), 2)
        GatewayCoreSeconds   = [math]::Round($gatewayCpuMs / 1000, 3)
        CoreMsPerVerified    = [math]::Round($gatewayCpuMs / $run.verified, 3)
    }
}
