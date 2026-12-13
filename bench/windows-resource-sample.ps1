param(
    [Parameter(Mandatory=$true)][string]$OutputCsv,
    [Parameter(Mandatory=$true)][string]$BenchmarkDirectory,
    [int]$Rounds=5
)
$ErrorActionPreference='Continue'
$outDir=Split-Path -Parent $OutputCsv
New-Item -ItemType Directory -Force $outDir | Out-Null
$resolvedCsv=[System.IO.Path]::GetFullPath($OutputCsv)
$benchDir=[System.IO.Path]::GetFullPath($BenchmarkDirectory)
$env:SHANGHAI_BASE=$env:SHANGHAI_BASE ?? 'http://127.0.0.1:4218'
$env:SHANGHAI_GPU_ROUTE='dense'
$env:SHANGHAI_GPU_LAYERS='split-original'
$env:SHANGHAI_GPU_PHASES='frames'

$node=(Get-Command node).Source
$args=@('bench/followup-gpu-diagnostic.mjs',$benchDir,'wide',"$Rounds")
$bench=Start-Process -FilePath $node -ArgumentList $args -PassThru -NoNewWindow
$counterPaths=@(
    '\System\Processor Queue Length',
    '\Processor Information(_Total)\% Processor Utility',
    '\GPU Engine(*)\Utilization Percentage'
)
$rows=[System.Collections.Generic.List[object]]::new()
$failures=[System.Collections.Generic.List[object]]::new()
while(-not $bench.HasExited){
    $stamp=[DateTime]::UtcNow.ToString('o')
    foreach($cpuCounter in @($counterPaths[0],$counterPaths[1])){
        try{
            $set=Get-Counter -Counter $cpuCounter -MaxSamples 1 -ErrorAction Stop
            foreach($sample in $set.CounterSamples){
                $rows.Add([pscustomobject]@{timestamp=$set.Timestamp.ToUniversalTime().ToString('o');kind='cpu-os';path=$sample.Path;value=$sample.CookedValue;raw=$sample.RawValue;pid=$null;process=$null})
            }
        }catch{$failures.Add([pscustomobject]@{timestamp=$stamp;counter=$cpuCounter;error=$_.Exception.Message})}
    }
    try{
        $set=Get-Counter -Counter $counterPaths[2] -MaxSamples 1 -ErrorAction Stop
        foreach($sample in $set.CounterSamples | Where-Object {$_.Path -match 'engtype_3d'} ){
            $pidValue=$null;$procName=$null
            if($sample.Path -match 'pid_(\d+)_'){
                $pidValue=[int]$Matches[1]
                try{$procName=(Get-Process -Id $pidValue -ErrorAction Stop).ProcessName}catch{$procName='exited-or-protected'}
            }
            $rows.Add([pscustomobject]@{timestamp=$set.Timestamp.ToUniversalTime().ToString('o');kind='gpu-engine-3d';path=$sample.Path;value=$sample.CookedValue;raw=$sample.RawValue;pid=$pidValue;process=$procName})
        }
    }catch{$failures.Add([pscustomobject]@{timestamp=$stamp;counter=$counterPaths[2];error=$_.Exception.Message})}
    if($rows.Count -gt 0){$rows | Export-Csv -Path $resolvedCsv -Append -Encoding utf8;$rows.Clear()}
    Start-Sleep -Milliseconds 200
    $bench.Refresh()
}
$bench.WaitForExit()
$failures | ConvertTo-Json -Depth 5 | Set-Content -Encoding utf8 ($resolvedCsv+'.errors.json')
exit $bench.ExitCode
