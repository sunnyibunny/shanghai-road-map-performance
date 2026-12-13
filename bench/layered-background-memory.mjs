import {chromium} from 'playwright-core';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {applyLayeredBackground} from './layered-background.mjs';
import {warmRoute} from './experimental-fills.mjs';
import {inspectRenderer,verifyRenderer} from './browser-evidence.mjs';

const [dir='results/layered-background-validation',profileFilter,adminRounds]=process.argv.slice(2);
const base=process.env.SHANGHAI_BASE??'http://127.0.0.1:4218';
const executablePath=process.env.CHROME_PATH??'C:/Program Files/Google/Chrome/Application/chrome.exe';
const {views}=JSON.parse(readFileSync('bench/task-scenes.json','utf8'));
mkdirSync(dir,{recursive:true});
const run=promisify(execFile);
const counterScript=`
$needle='pid_'+$env:LAYER_PROBE_GPU_PID+'_'
$samples=@(foreach ($sample in 1..16) {
    $items=@(Get-CimInstance -ClassName Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory |
        Where-Object {$_.Name.StartsWith($needle)} | Select-Object Name,DedicatedUsage,SharedUsage,TotalCommitted)
    [pscustomobject]@{ at=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); items=$items }
    Start-Sleep -Milliseconds 250
})
ConvertTo-Json -InputObject $samples -Depth 4 -Compress
`;
const results=[];
async function measure(caseName,viewport,dpr,layered,preferDiscrete=false,adminOnly=false,backgroundScale=.5) {
    const browser=await chromium.launch({executablePath,args:preferDiscrete?['--force-high-performance-gpu']:[]});
    try{
        const page=await browser.newPage({viewport,deviceScaleFactor:dpr});
        await page.goto(base+'/?context=full&source=mvt&style=split&view=dense-start&resolution=original');
        await page.waitForFunction(()=>window.fullMap?.state.firstReady);
        const renderer=await inspectRenderer(page);
        verifyRenderer(renderer,'hardware');
        if(layered)await applyLayeredBackground(page,backgroundScale,{adminOnly,noTransitions:true});
        const cdp=await browser.newBrowserCDPSession();
        const {processInfo}=await cdp.send('SystemInfo.getProcessInfo');
        const gpu=processInfo.find(item=>item.type.toLowerCase()==='gpu');
        if(!gpu)throw new Error('GPU process unavailable');
        const buffers=await page.evaluate(()=>{
            const {resolution,layeredBackground}=window.experiment;
            return {foreground:resolution.size(),background:layeredBackground?.size()};
        });
        // Prime the Windows counter before starting the measurement window.
        const options={
            windowsHide:true,timeout:25000,env:{...process.env,LAYER_PROBE_GPU_PID:String(gpu.id)}
        };
        await run('powershell.exe',['-NoProfile','-NonInteractive','-Command',
            'Get-CimInstance -ClassName Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory | Out-Null'],options);
        const counter=run('powershell.exe',['-NoProfile','-NonInteractive','-Command',counterScript],options)
            .then(({stdout})=>JSON.parse(stdout),error=>({error:String(error)}));
        // Let the sampler start before replaying the route in this separate browser.
        await new Promise(resolve=>setTimeout(resolve,1200));
        const replayStart=Date.now();
        await warmRoute(page,views['dense-start'],[views['dense-east'],views['dense-bund'],views['dense-return']]);
        if(layered)await page.evaluate(()=>window.experiment.layeredBackground.settle());
        const replayEnd=Date.now();
        const counters=await counter;
        if(counters.error)throw new Error(counters.error);
        const covered=counters.filter(sample=>sample.at>=replayStart&&sample.at<=replayEnd&&sample.items.length);
        if(!covered.length)throw new Error('No GPU process samples during replay');
        const peaks=Object.fromEntries(['DedicatedUsage','SharedUsage','TotalCommitted'].map(field=>[
            field,Math.max(...covered.map(sample=>sample.items.reduce((sum,item)=>sum+Number(item[field]),0)))
        ]));
        return {caseName,renderer,buffers,dpr,viewport,backgroundScale:layered?backgroundScale:null,gpuPid:gpu.id,replayStart,replayEnd,
            coveredSamples:covered.length,peaks,counters};
    }finally{await browser.close();}
}
if(profileFilter==='resolution-sweep'){
    const rounds=Number(adminRounds);
    if(!Number.isInteger(rounds)||rounds<1)throw new Error('Use resolution-sweep and a positive round count');
    for(let round=1;round<=rounds;round++){
        const order=[.5,.375,.25,.125];
        const scales=order.map((_,index)=>order[(index+round-1)%order.length]);
        for(const scale of scales){
            const caseName='dual-'+scale;
            try{results.push({round,...await measure(caseName,{width:2250,height:1660},2,true,false,false,scale)});}
            catch(error){results.push({round,caseName,error:String(error)});}
            writeFileSync(dir+'/memory.json',JSON.stringify(results,null,2));
        }
    }
    if(results.some(item=>item.error||!item.renderer.renderer.includes('Iris(R) Xe')))process.exitCode=1;
}else if(adminRounds!==undefined){
    const rounds=Number(adminRounds);
    if(profileFilter!=='wide'||!Number.isInteger(rounds)||rounds<1)throw new Error('Use wide and a positive round count');
    for(let round=1;round<=rounds;round++){
        for(const adminOnly of round%2?[false,true]:[true,false]){
            const caseName=adminOnly?'admin-only':'full-source';
            try{results.push({round,...await measure(caseName,{width:2250,height:1660},2,true,false,adminOnly)});}
            catch(error){results.push({round,caseName,error:String(error)});}
            writeFileSync(dir+'/memory.json',JSON.stringify(results,null,2));
        }
    }
    if(results.some(item=>item.error||!item.renderer.renderer.includes('Iris(R) Xe')))process.exitCode=1;
}else{
for(const [profile,viewport,dpr] of [['wide',{width:2250,height:1660},2],['normal',{width:1280,height:800},1]]){
    if(profileFilter&&profile!==profileFilter)continue;
    for(const layered of [false,true]){
        const name=profile+'-'+(layered?'layered':'original');
        try{results.push(await measure(name,viewport,dpr,layered));}
        catch(error){results.push({caseName:name,error:String(error)});}
        writeFileSync(dir+'/memory.json',JSON.stringify(results,null,2));
    }
}
for(const layered of [false,true]){
    const name='alternate-'+(layered?'layered':'original');
    try{results.push(await measure(name,{width:2250,height:1660},2,layered,true));}
    catch(error){results.push({caseName:name,error:String(error)});}
    writeFileSync(dir+'/memory.json',JSON.stringify(results,null,2));
}
}
