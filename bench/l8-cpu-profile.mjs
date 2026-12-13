import {chromium} from 'playwright-core';
import {mkdirSync,writeFileSync,appendFileSync,readFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import {SourceMapConsumer} from 'source-map';
import {saveTrace,inspectRenderer,verifyRenderer} from './browser-evidence.mjs';

const [dir,roundsArg='3']=process.argv.slice(2),rounds=Number(roundsArg);
if(!dir||!Number.isInteger(rounds)||rounds<1)throw new Error('Usage: node bench/l8-cpu-profile.mjs <new-directory> [rounds]');
mkdirSync(dir,{recursive:true});
const base=process.env.SHANGHAI_BASE??'http://127.0.0.1:4173';
const viewport=JSON.parse(readFileSync('bench/scenes.json','utf8')).viewport;
const view=JSON.parse(readFileSync('bench/task-scenes.json','utf8')).views.overview;
const mapConsumer=new SourceMapConsumer(JSON.parse(readFileSync('node_modules/maplibre-gl/dist/maplibre-gl.js.map','utf8')));
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH??'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
const rows=[];
try{
 for(let round=1;round<=rounds;round++){
    const context=await browser.newContext({viewport}),page=await context.newPage(),cdp=await context.newCDPSession(page);
    const row={round,variant:'geojson',thread:'main-renderer-v8',view:'overview'};let tracing=false,profile=null;
    try{
        await cdp.send('Profiler.enable');await cdp.send('Profiler.setSamplingInterval',{interval:5000});await cdp.send('Profiler.start');
        await cdp.send('Tracing.start',{transferMode:'ReturnAsStream',categories:'blink.user_timing,loading'});tracing=true;
        const run=`cpu-profile-${round}-${Date.now()}`;
        const q=new URLSearchParams({context:'full',l8:'worker',traceTileEvents:'1',source:'geojson',style:'split',view:'overview',roadFilter:'geojson',run});
        await page.goto(`${base}/?${q}`,{waitUntil:'domcontentloaded'});
        await page.waitForFunction(()=>window.fullMap?.state.firstReady,null,{timeout:60000});
        const renderer=await inspectRenderer(page);verifyRenderer(renderer,'hardware');row.renderer=renderer.renderer;
        if(!row.renderer.includes('Iris(R) Xe'))throw new Error('Expected Iris Xe');
        row.page=await page.evaluate(()=>({origin:performance.timeOrigin,firstReady:window.fullMap.state.firstReady.at,
            state:window.fullMap.state,errors:window.experiment.errors,
            sourceMetadata:window.experiment.tileEvents.find(e=>e.sourceId==='roads'&&e.type==='metadata')?.at??null,
            content:window.fullMap.inspect(true,[])}));
        const workers=await Promise.all(page.workers().filter(w=>w.url().includes('l8-worker.js')).map(w=>w.evaluate(()=>({
            origin:performance.timeOrigin,index:performance.getEntriesByName('l8:index').map(e=>e.toJSON()),
            json:performance.getEntriesByName('l8:json-ready').map(e=>e.toJSON())}))));
        row.worker=workers[0]??null;
        if(!row.worker?.index?.length||!Number.isFinite(row.page.sourceMetadata)||row.page.errors.length||!row.page.content.roads)
            throw new Error('Missing phase or content evidence');
        row.phase={start:row.worker.index.at(-1).startTime+row.worker.index.at(-1).duration+row.worker.origin-row.page.origin,
            end:row.page.sourceMetadata};
        if(!(row.phase.end>row.phase.start))throw new Error('Invalid index-to-metadata profile interval');
        const stopped=await cdp.send('Profiler.stop');profile=stopped.profile;
        row.profile={startTime:profile.startTime,endTime:profile.endTime,nodes:profile.nodes.length,samples:profile.samples?.length??0,
            timeDeltas:profile.timeDeltas?.length??0};
        writeFileSync(`${dir}/${round}-main-profile.json`,JSON.stringify(profile));
        if(tracing){await saveTrace(cdp,`${dir}/${round}-trace.json.gz`);tracing=false;}
        const trace=JSON.parse(gunzipSync(readFileSync(`${dir}/${round}-trace.json.gz`))).traceEvents;
        const navigation=trace.find(e=>e.name==='navigationStart'&&e.ph==='R'&&
            e.args?.data?.documentLoaderURL?.includes('source=geojson'));
        if(!navigation)throw new Error('Trace navigation clock missing');
        row.navigation={ts:navigation.ts,pid:navigation.pid,tid:navigation.tid};
        if(Math.abs(profile.startTime-navigation.ts)>1e12)throw new Error('CPU profile and trace clocks are not aligned');
        row.phaseTraceUs={start:navigation.ts+row.phase.start*1000,end:navigation.ts+row.phase.end*1000};
        row.phaseSamples=[];
        let sampleAt=profile.startTime;
        const nodes=new Map(profile.nodes.map(node=>[node.id,node]));
        const parent=new Map();for(const node of profile.nodes)for(const child of node.children??[])parent.set(child,node.id);
        const folded=new Map(),top=new Map();let includedWeight=0;
        for(let i=0;i<(profile.samples??[]).length;i++){
            sampleAt+=profile.timeDeltas?.[i]??0;
            if(sampleAt<row.phaseTraceUs.start||sampleAt>row.phaseTraceUs.end)continue;
            const leaf=nodes.get(profile.samples[i]);if(!leaf)continue;
            const stack=[];let node=leaf;
            while(node){
                const f=node.callFrame;let name=f.functionName||'(anonymous)',file=f.url||'(native)',line=Math.max(0,(f.lineNumber??-1)+1);
                if(file.includes('/vendor/maplibre.js')&&f.lineNumber>=0){
                    const original=mapConsumer.originalPositionFor({line:line,column:Math.max(0,f.columnNumber??0)});
                    if(original.source){file=original.source;line=original.line??line;name=original.name??name;}
                }
                stack.push({file,name,line});node=parent.has(node.id)?nodes.get(parent.get(node.id)):null;
            }
            stack.reverse();const weight=profile.timeDeltas?.[i]??5000;
            if(stack.at(-1).name==='(idle)'){row.idleWeight=(row.idleWeight??0)+weight;continue;}
            const fold=stack.map(frame=>`${frame.file}:${frame.name}:${frame.line}`).join(';');
            folded.set(fold,(folded.get(fold)??0)+weight);includedWeight+=weight;
            const key=`${stack.at(-1).file}:${stack.at(-1).name}:${stack.at(-1).line}`;top.set(key,(top.get(key)??0)+weight);
            row.phaseSamples.push({at:sampleAt-navigation.ts,weight,stack});
        }
        if(!row.phaseSamples.length)throw new Error('No main-thread CPU samples fell inside the handoff phase');
        row.phaseProfile={samples:row.phaseSamples.length,cpuSampleMs:includedWeight/1000,idleSampleMs:(row.idleWeight??0)/1000,
            topSelf:[...top].sort((a,b)=>b[1]-a[1]).slice(0,30).map(([frame,weight])=>({frame,ms:weight/1000,share:weight/includedWeight}))};
        row.foldedFile=`${round}-handoff.folded`;
        writeFileSync(`${dir}/${row.foldedFile}`,[...folded].map(([stack,weight])=>`${stack} ${weight}`).join('\n')+'\n');
        row.ok=true;
    }catch(error){row.ok=false;row.error=String(error);}
    finally{
        if(tracing)await saveTrace(cdp,`${dir}/${round}-trace.json.gz`).catch(()=>{});
        if(profile===null)await cdp.send('Profiler.stop').catch(()=>{});
        appendFileSync(`${dir}/runs.jsonl`,JSON.stringify(row)+'\n');rows.push(row);
        await context.close();console.log(round,row.ok?`phase=${(row.phase.end-row.phase.start).toFixed(0)}ms samples=${row.phaseProfile.samples}`:row.error);
    }
 }
}finally{await browser.close();}

const valid=rows.filter(x=>x.ok);
if(valid.length){
    const frames=[],frameIds=new Map(),samples=[],weights=[],foldedTotal=new Map();let startValue=0;
    const frameId=frame=>{
        const key=JSON.stringify(frame);if(frameIds.has(key))return frameIds.get(key);
        const id=frames.length;frameIds.set(key,id);frames.push({name:frame.name,file:frame.file,line:frame.line,col:frame.col});return id;
    };
    for(const row of valid)for(const sample of row.phaseSamples){
        samples.push(sample.stack.map(frameId));weights.push(sample.weight);startValue+=sample.weight;
        const stack=sample.stack.map(frame=>`${frame.file}:${frame.name}:${frame.line}`).join(';');
        foldedTotal.set(stack,(foldedTotal.get(stack)??0)+sample.weight);
    }
    writeFileSync(`${dir}/handoff.folded`,[...foldedTotal].map(([stack,weight])=>`${stack} ${weight}`).join('\n')+'\n');
    writeFileSync(`${dir}/handoff.speedscope.json`,JSON.stringify({
        '$schema':'https://www.speedscope.app/file-format-schema.json',exporter:'shanghai-road-map-performance l8-cpu-profile',
        name:'GeoJSON index complete to main-thread road source metadata ready',activeProfileIndex:0,
        shared:{frames},profiles:[{type:'sampled',name:`Main renderer JS samples (${valid.length} cold runs)`,unit:'microseconds',
            startValue:0,endValue:startValue,samples,weights}]},null,2));
}
writeFileSync(`${dir}/failures.json`,JSON.stringify(rows.filter(x=>!x.ok),null,2));
writeFileSync(`${dir}/profile-summary.json`,JSON.stringify({rounds,valid:valid.length,
    phaseMs:valid.map(x=>({round:x.round,ms:x.phase.end-x.phase.start,cpuSampleMs:x.phaseProfile.cpuSampleMs,
        samples:x.phaseProfile.samples,topSelf:x.phaseProfile.topSelf})),
    note:'CPU sampled time is an estimate of on-CPU JS stack time. The phase interval is aligned to Chrome trace navigationStart and worker/main-thread performance clocks. Profiling runs are diagnostic and are not used as unprofiled performance comparisons.'},null,2));
if(rows.some(x=>!x.ok))process.exitCode=1;
