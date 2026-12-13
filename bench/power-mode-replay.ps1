param(
    [Parameter(Mandatory)][string]$Output,
    [switch]$Pilot,
    [string]$Base='http://127.0.0.1:4218'
)
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class MapPowerMode {
    [DllImport("powrprof.dll")]
    public static extern uint PowerGetUserConfiguredACPowerMode(out Guid mode);
    [DllImport("powrprof.dll")]
    public static extern uint PowerSetUserConfiguredACPowerMode(ref Guid mode);
    [DllImport("powrprof.dll")]
    public static extern uint PowerGetEffectiveOverlayScheme(out Guid mode);
    [StructLayout(LayoutKind.Sequential)]
    public struct PowerStatus {
        public byte ACLineStatus, BatteryFlag, BatteryLifePercent, SystemStatusFlag;
        public uint BatteryLifeTime, BatteryFullLifeTime;
    }
    [DllImport("kernel32.dll", SetLastError=true)]
    public static extern bool GetSystemPowerStatus(out PowerStatus status);
}
'@
function Get-State {
    $configured=[Guid]::Empty
    $effective=[Guid]::Empty
    $status=[MapPowerMode+PowerStatus]::new()
    $get=[MapPowerMode]::PowerGetUserConfiguredACPowerMode([ref]$configured)
    $getEffective=[MapPowerMode]::PowerGetEffectiveOverlayScheme([ref]$effective)
    if ($get -or $getEffective -or ![MapPowerMode]::GetSystemPowerStatus([ref]$status)) {
        throw "Cannot read power state: $get / $getEffective"
    }
    return @{ configured=$configured.ToString(); effective=$effective.ToString(); ac=[int]$status.ACLineStatus;
        charge=[int]$status.BatteryLifePercent; utc=[DateTime]::UtcNow.ToString('o') }
}
function Set-Mode([Guid]$target) {
    $code=[MapPowerMode]::PowerSetUserConfiguredACPowerMode([ref]$target)
    if ($code) { throw "Cannot set AC mode $target (Windows error $code)" }
}
$modeGuids=@{
    efficiency=[Guid]'961cc777-2547-4f9d-8174-7d86181b8a7a'
    balanced=[Guid]::Empty
    performance=[Guid]'ded574b5-45a0-4f42-8737-46345c09c238'
}
$orders=@(
    ,@('balanced','efficiency','performance')
    ,@('performance','balanced','efficiency')
    ,@('efficiency','performance','balanced')
    ,@('performance','efficiency','balanced')
    ,@('efficiency','balanced','performance')
    ,@('balanced','performance','efficiency')
)
$start=Get-State
if ($start.ac -ne 1) { throw 'AC power is required for the planned comparison' }
$null=Invoke-WebRequest -Uri $Base -TimeoutSec 6
if (Test-Path -LiteralPath $Output) {throw 'Use a new output directory'}
$null=New-Item -ItemType Directory -Path $Output
$log=Join-Path $Output 'power.jsonl'
function Add-Record($record) {
    $record | ConvertTo-Json -Compress -Depth 5 | Add-Content -LiteralPath $log -Encoding utf8
}
Add-Record @{event='initial';state=$start;plan=[string](powercfg /getactivescheme);pilot=[bool]$Pilot}
$env:SHANGHAI_BASE=$Base
$env:SHANGHAI_GPU_LAYERS='split-original'
$env:SHANGHAI_GPU_REPLAY='hot'
Remove-Item Env:SHANGHAI_GPU_WARM -ErrorAction SilentlyContinue
Remove-Item Env:SHANGHAI_GPU_HIGH -ErrorAction SilentlyContinue
$batches=@(
    @{phase='frames';route='dense';rounds=6}
    @{phase='frames';route='central';rounds=3}
    @{phase='gpu';route='dense';rounds=3}
)
if ($Pilot) {$batches=@(@{phase='frames';route='dense';rounds=1})}
try {
    foreach ($batch in $batches) {
        $env:SHANGHAI_GPU_PHASES=$batch.phase
        $env:SHANGHAI_GPU_ROUTE=$batch.route
        for ($round=1; $round -le $batch.rounds; $round++) {
            foreach ($mode in $orders[$round-1]) {
                $target=$modeGuids[$mode]
                Set-Mode $target
                Start-Sleep -Milliseconds 900
                $before=Get-State
                if ($before.ac -ne 1 -or $before.effective -ne $target.ToString() -or
                    $before.configured -ne $target.ToString()) {
                    throw "Power mode $mode did not become effective: $($before | ConvertTo-Json -Compress)"
                }
                $case="$($batch.phase)-$($batch.route)-$round-$mode"
                node bench/followup-gpu-diagnostic.mjs "$Output/$case" wide 1
                $code=$LASTEXITCODE
                $after=Get-State
                Add-Record @{event='run';case=$case;round=$round;phase=$batch.phase;route=$batch.route;mode=$mode;
                    before=$before;after=$after;exitCode=$code}
                if ($code -or $after.ac -ne 1 -or $after.effective -ne $target.ToString() -or
                    $after.configured -ne $target.ToString()) {throw "Invalid run $case"}
                Write-Output "Completed $case"
            }
        }
    }
} finally {
    Set-Mode ([Guid]$start.configured)
    $restored=Get-State
    Add-Record @{event='restored';state=$restored;original=$start}
    if ($restored.configured -ne $start.configured -or $restored.effective -ne $start.effective) {
        throw "Power mode restoration differed from the original: $($restored | ConvertTo-Json -Compress)"
    }
}
