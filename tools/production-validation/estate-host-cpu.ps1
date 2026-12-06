param(
    [Parameter(Mandatory)] [string] $OutputDirectory,
    [ValidateRange(1, 1800)] [int] $Seconds = 600
)

$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class EstateHostCpu {
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GetSystemCpuSetInformation(
        IntPtr information, uint size, out uint returnedLength, IntPtr process, uint flags);
}
'@

$null = New-Item -Path $OutputDirectory -ItemType Directory -Force
$topologyPath = Join-Path $OutputDirectory 'windows-cpu-topology.csv'
$samplesPath = Join-Path $OutputDirectory 'windows-hyperv-guest-cpu.csv'
$guestSamplesPath = Join-Path $OutputDirectory 'windows-hyperv-virtual-cpu.csv'
[uint32] $length = 0
$null = [EstateHostCpu]::GetSystemCpuSetInformation([IntPtr]::Zero, 0, [ref] $length, [IntPtr]::Zero, 0)
if ($length -eq 0) { throw 'Windows returned no CPU set information.' }
$buffer = [Runtime.InteropServices.Marshal]::AllocHGlobal([int] $length)
try {
    if (-not [EstateHostCpu]::GetSystemCpuSetInformation($buffer, $length, [ref] $length, [IntPtr]::Zero, 0)) {
        throw [ComponentModel.Win32Exception]::new([Runtime.InteropServices.Marshal]::GetLastWin32Error())
    }
    $topology = for ($offset = 0; $offset -lt $length; $offset += $size) {
        $size = [Runtime.InteropServices.Marshal]::ReadInt32($buffer, $offset)
        if ($size -lt 8 -or ($offset + $size) -gt $length) { throw 'Invalid CPU set size.' }
        if ([Runtime.InteropServices.Marshal]::ReadInt32($buffer, $offset + 4) -eq 0 -and $size -ge 20) {
            [pscustomobject] @{
                Group           = [Runtime.InteropServices.Marshal]::ReadInt16($buffer, $offset + 12)
                HostLogicalCpu  = [Runtime.InteropServices.Marshal]::ReadByte($buffer, $offset + 14)
                HostCore        = [Runtime.InteropServices.Marshal]::ReadByte($buffer, $offset + 15)
                EfficiencyClass = [Runtime.InteropServices.Marshal]::ReadByte($buffer, $offset + 18)
            }
        }
    }
    $topology | Export-Csv -LiteralPath $topologyPath -NoTypeInformation
} finally {
    [Runtime.InteropServices.Marshal]::FreeHGlobal($buffer)
}

if (@($topology.Group | Sort-Object -Unique).Count -ne 1 -or $topology[0].Group -ne 0) {
    throw 'Counter attribution requires a single Windows processor group.'
}
$byCpu = @{}
foreach ($cpu in $topology) { $byCpu[[int] $cpu.HostLogicalCpu] = $cpu }
$counters = '\Hyper-V Hypervisor Logical Processor(*)\% Guest Run Time',
            '\Hyper-V Hypervisor Virtual Processor(*)\% Guest Run Time'
$guestWriter = [System.IO.StreamWriter]::new($guestSamplesPath)
try {
    $guestWriter.WriteLine('UnixMs,GuestId,VirtualCpu,GuestRuntimePct')
    Get-Counter -Counter $counters -SampleInterval 1 -MaxSamples $Seconds | ForEach-Object {
        $timestamp = ([DateTimeOffset] $_.Timestamp).ToUnixTimeMilliseconds()
        foreach ($sample in $_.CounterSamples) {
            if ($sample.InstanceName -match '^([a-f0-9-]+):hv vp (\d+)$') {
                $runtime = $sample.CookedValue.ToString([Globalization.CultureInfo]::InvariantCulture)
                $guestWriter.WriteLine("$timestamp,$($Matches[1]),$($Matches[2]),$runtime")
                continue
            }
            if ($sample.InstanceName -notmatch '^hv lp (\d+)$') { continue }
            $id = [int] $Matches[1]
            if (-not $byCpu.ContainsKey($id)) { throw "Windows CPU $id has no matching CPU set." }
            [pscustomobject] @{
                UnixMs          = $timestamp
                HostLogicalCpu  = $id
                EfficiencyClass = $byCpu[$id].EfficiencyClass
                GuestRuntimePct = $sample.CookedValue
            }
        }
        $guestWriter.Flush()
    } | Export-Csv -LiteralPath $samplesPath -NoTypeInformation
} finally {
    $guestWriter.Dispose()
}
