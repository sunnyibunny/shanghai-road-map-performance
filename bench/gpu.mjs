import {spawnSync} from 'node:child_process';
import {appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';

const [mode = 'pilot', label = mode, requested = mode === 'formal' ? '10' : '1'] = process.argv.slice(2);
if (!['check','pilot','formal','trace','smoke'].includes(mode) ||
    !/^[\w-]+$/.test(label) || !/^[1-9]\d*$/.test(requested) || (mode !== 'formal' && requested !== '1')) {
    throw new Error('Usage: node bench/gpu.mjs check|pilot|formal|trace|smoke <new-label> [rounds]');
}
const directory = join(process.env.SHANGHAI_GPU_RESULTS ?? 'results/gpu',label);
if (existsSync(directory)) throw new Error(`Use a new GPU batch label: ${directory}`);
mkdirSync(directory,{recursive:true});
const log = (file,value) => appendFileSync(join(directory,file), JSON.stringify(value)+'\n');
const nrounds = Number(requested);
const inner = mode === 'check' ? 'gpu-check' : ['pilot','trace'].includes(mode) ? 'gpu-trace' : 'gpu-hot';

function power() {
    const query = spawnSync('powershell.exe',['-NoProfile','-Command',[
        '$battery=@(Get-CimInstance -Namespace root/WMI -ClassName BatteryStatus -ErrorAction SilentlyContinue | Select-Object PowerOnline,Charging,Discharging)',
        '$charge=@(Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue | Select-Object EstimatedChargeRemaining)',
        "$scheme=[regex]::Match((powercfg /getactivescheme), '[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}').Value",
        '[pscustomobject]@{source=$battery; charge=$charge; scheme=$scheme} | ConvertTo-Json -Depth 4 -Compress'
    ].join('; ')],{encoding:'utf8',windowsHide:true,timeout:12000});
    try { return JSON.parse(query.stdout); }
    catch { return {unavailable:query.error?.message ?? query.stderr ?? 'unknown'}; }
}

const supply = status => JSON.stringify({source:status.source, scheme:status.scheme});
let invalid = 0;
let batchSupply;
for (let round = 1; round <= nrounds; round++) {
    const order = round % 2 ? ['software','hardware'] : ['hardware','software'];
    const leadStyle = (round-1)%4 < 2 ? 'split' : 'merged';
    let accepted = false;
    for (let attempt = 1; attempt <= (mode === 'formal' ? 3 : 1); attempt++) {
        const before = power();
        batchSupply ??= supply(before);
        const rows = [];
        const blockErrors = [];
        for (const [position,backend] of order.entries()) {
            const style = position === 0 ? leadStyle : leadStyle === 'split' ? 'merged' : 'split';
            const runLabel = `round-${round}-try-${attempt}-${backend}`;
            const part = `parts/raw/${runLabel}`;
            const result = spawnSync(process.execPath,['bench/run.mjs',inner,'1',runLabel,backend,style],{
                env:{...process.env,SHANGHAI_RESULTS:join(directory,'parts')}, stdio:'inherit', windowsHide:true
            });
            const file = join(directory,part,'runs.jsonl');
            const group = existsSync(file) ? readFileSync(file,'utf8').trim().split('\n').map(JSON.parse) : [];
            if (result.status !== 0 || group.length !== (mode === 'check' ? 8 : 2)) {
                blockErrors.push(`${backend}: child exit ${result.status}, rows ${group.length}${result.error ? `, ${result.error.message}` : ''}`);
            }
            for (const row of group) {
                rows.push({...row, round, attempt, backend_order:position+1, global_order:position*2+row.order,
                    artifact_dir:part});
            }
        }
        const after = power();
        if (batchSupply !== supply(before) || batchSupply !== supply(after)) {
            blockErrors.push('Power source or plan differs from batch start');
        }
        accepted = !blockErrors.length && rows.every(row => row.status === 'ok' && !row.trace_error);
        for (const row of rows) log('runs.jsonl',{...row, round_accepted:accepted});
        log('rounds.jsonl',{round, attempt, order, leadStyle, accepted, blockErrors, power_before:before, power_after:after});
        if (accepted) break;
    }
    if (!accepted) invalid++;
}
writeFileSync(join(directory,'batch.json'),JSON.stringify({mode,label,requested:nrounds,
    valid_rounds:nrounds-invalid,invalid_rounds:invalid},null,2));
if (invalid) process.exitCode = 1;
