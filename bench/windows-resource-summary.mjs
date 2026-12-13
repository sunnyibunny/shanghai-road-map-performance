import {readFileSync,writeFileSync} from 'node:fs';

const [counterCsv,diagnosticJson,output]=process.argv.slice(2);
if(!counterCsv||!diagnosticJson||!output)throw new Error('Usage: node bench/windows-resource-summary.mjs <counter.csv> <gpu-diagnostic.json> <output.json>');
const parseCsvLine=line=>[...line.matchAll(/("(?:[^"]|"")*"|[^,]*)(?:,|$)/g)].slice(0,-1)
    .map(m=>m[1].startsWith('"')?m[1].slice(1,-1).replaceAll('""','"'):m[1]);
const [header,...lines]=readFileSync(counterCsv,'utf8').replace(/^\uFEFF/,'').trim().split(/\r?\n/);
const keys=parseCsvLine(header),counterRows=lines.map(line=>Object.fromEntries(parseCsvLine(line).map((value,i)=>[keys[i],value])));
const rows=JSON.parse(readFileSync(diagnosticJson,'utf8'));
const quantile=(a,p=.5)=>{const b=a.filter(Number.isFinite).sort((x,y)=>x-y);if(!b.length)return null;const i=(b.length-1)*p;return b[Math.floor(i)]*(1-i%1)+b[Math.ceil(i)]*(i%1);};
const cpuMetric=name=>counterRows.filter(r=>r.kind==='cpu-os'&&r.path.toLowerCase().includes(name.toLowerCase())).map(r=>Number(r.value));
const gpuChrome=counterRows.filter(r=>r.kind==='gpu-engine-3d'&&r.process==='chrome'&&r.path.includes('luid_0x00000000_0x000134ad'));
const pageErrors=rows.flatMap(r=>r.runtimeErrors?.pageErrors??[]),consoleErrors=rows.flatMap(r=>r.runtimeErrors?.consoleErrors??[]);
const requestFailures=rows.flatMap(r=>r.runtimeErrors?.requestFailures??[]),httpErrors=rows.flatMap(r=>r.runtimeErrors?.httpErrors??[]);
const summary={
    scope:{adapter:'Renderer verified as Intel Iris Xe; Chrome GPU Engine LUID 0x134ad',route:'dense fresh-route',viewport:'2250x1660 CSS px, DPR 2',renderBuffer:'4096x2905',rounds:rows.length,sampler:'Windows Get-Counter snapshots collected concurrently with the replay; low-rate diagnostic sampling'},
    cpu:{processorUtilityPercent:{n:cpuMetric('% processor utility').length,median:quantile(cpuMetric('% processor utility')),mean:cpuMetric('% processor utility').length?cpuMetric('% processor utility').reduce((a,b)=>a+b,0)/cpuMetric('% processor utility').length:null},
        processorQueueLength:{n:cpuMetric('processor queue length').length,median:quantile(cpuMetric('processor queue length')),max:cpuMetric('processor queue length').length?Math.max(...cpuMetric('processor queue length')):null},
        pmu:{availableEvents:['TotalCycles','InstructionRetired','BranchMispredictions','LLCMisses'],measured:false,reason:'WPR PMU start returned 0x80070005; current token is not Administrator'}},
    gpu:{chrome3dEngineUtilizationPercent:{n:gpuChrome.length,median:quantile(gpuChrome.map(r=>Number(r.value))),max:gpuChrome.length?Math.max(...gpuChrome.map(r=>Number(r.value))):null,luid:'0x134ad'},
        hardwareBusyCounterMeasured:false,queueDepthMeasured:false,reason:'Windows GPU Engine utilization is an OS active-time proxy; no hardware busy or queue-depth counter was exposed'},
    errors:{successfulRuns:rows.filter(r=>r.passed).length,totalRuns:rows.length,pageExceptions:pageErrors.length,requestFailures:requestFailures.length,httpResponsesAtLeast400:null,httpResponseErrorsObserved:httpErrors.length,httpResponseStatusComplete:false,
        consoleErrors:consoleErrors.map(e=>({text:e.text,location:e.location?.url??null})),webglContextLost:rows.filter(r=>r.renderer?.context_lost).length,
        drawErrorCounterMeasured:false,uploadApiErrorCounterMeasured:false,presentationErrorCounterMeasured:false},
    memory:{dramBandwidthMeasured:false,llcMissesMeasured:false,gpuDedicatedAndSharedAllocationAvailable:true,bandwidthReason:'No memory-controller bandwidth counter was available; allocation bytes do not measure traffic'},
    sources:{counters:counterCsv,replay:diagnosticJson,pmuStart:'results/course-confirmation/pmc-start.txt'}
};
writeFileSync(output,JSON.stringify(summary,null,2));
console.log(JSON.stringify({cpu:summary.cpu,gpu:summary.gpu,errors:summary.errors},null,2));
