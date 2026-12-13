import {chromium} from 'playwright-core';
import {spawnSync} from 'node:child_process';
import {appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import os from 'node:os';
import {inspectRenderer, verifyRenderer, saveTrace, softwareArgs} from './browser-evidence.mjs';

const [mode='pilot',label=mode,routeName='central',count=mode==='formal'?'10':'1'] = process.argv.slice(2);
const read = file => JSON.parse(readFileSync(file));
const tasks = read(process.env.SHANGHAI_TASK_SCENES ?? 'bench/task-scenes.json');
const generated = process.env.SHANGHAI_GENERATED ?? 'generated';
const scenes = read('bench/scenes.json');
if (!['pilot','formal','trace','smoke'].includes(mode) || !/^[\w-]+$/.test(label) ||
    !Object.hasOwn(tasks.routes,routeName) || !/^[1-9]\d*$/.test(count)) {
    throw new Error('Usage: node bench/full-map.mjs pilot|formal|trace|smoke <new-label> central|outer|offroute [rounds]');
}
const detail = mode !== 'formal';
const matrix=process.env.SHANGHAI_FOLLOWUP_MATRIX?JSON.parse(process.env.SHANGHAI_FOLLOWUP_MATRIX):null;
const dpr=process.env.SHANGHAI_FOLLOWUP_DPR?Number(process.env.SHANGHAI_FOLLOWUP_DPR):scenes.scale;
const route = tasks.routes[routeName];
const dir = `${process.env.SHANGHAI_FULL_RESULTS ?? 'results/full-map'}/${label}`;
if (existsSync(dir)) throw new Error('Use a new label: '+dir);
mkdirSync(dir,{recursive:true});
const save = (name,data) => writeFileSync(`${dir}/${name}`,JSON.stringify(data,null,2));
const log = (name,data) => appendFileSync(`${dir}/${name}`,JSON.stringify(data)+'\n');
const base = process.env.SHANGHAI_BASE ?? 'http://127.0.0.1:4173';
const chrome = process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const timeout = 45000;
const traceCategories = 'devtools.timeline,disabled-by-default-devtools.timeline.frame,toplevel,blink.user_timing,loading,v8,gpu';
const q95 = frames => frames.slice().sort((a,b)=>a-b)[Math.ceil(frames.length*.95)-1];
const categories = ['roads','background','glyph_font','page'];
const account = rows => Object.fromEntries(categories.map(category => {
    const subset = rows.filter(r=>r.category===category);
    const finished = subset.filter(r=>r.status==='finished');
    return [category,{requests:subset.length,finished:finished.length,
        bytes:finished.reduce((sum,r)=>sum+r.payloadBytes+r.headerBytes,0),
        aborted:subset.length-finished.length}];
}));
function power() {
    const result = spawnSync('powershell.exe',['-NoProfile','-Command',
        "$b=@(Get-CimInstance Win32_Battery | Select BatteryStatus,EstimatedChargeRemaining); $p=[regex]::Match((powercfg /getactivescheme),'[0-9a-fA-F-]{36}').Value; [pscustomobject]@{battery=$b;plan=$p}|ConvertTo-Json -Compress -Depth 3"
    ],{encoding:'utf8',windowsHide:true,timeout:12000});
    try {return JSON.parse(result.stdout);}
    catch {return {unavailable:result.error?.message ?? result.stderr};}
}
const powerKey = p => JSON.stringify([p.plan,p.battery?.map(b=>b.BatteryStatus)]);

save('environment.json',{mode,routeName,route,config:tasks,viewport:scenes.viewport,deviceScaleFactor:dpr,matrix,
    executable:chrome,node:process.version,os:os.version(),cpu:os.cpus()[0].model,memory:os.totalmem(),
    basemap:read(generated+'/basemap/tile-meta.json'),roads:read(generated+'/tiles-meta.json'),
    versions:read('package.json').dependencies});

function verifyContent(point,content) {
    const target = tasks.views[point];
    if (!content.roads) throw new Error(point+': no rendered roads');
    const missing = target.required.filter(k=>!content.themes[k]);
    if (missing.length) throw new Error(point+': missing themes '+missing.join(', '));
    if (!content.labels.length) throw new Error(point+': no rendered labels');
    if (target.landmarks && !target.landmarks.every(label=>content.labels.includes(label))) {
        throw new Error(point+': missing required landmark '+target.landmarks.filter(label=>!content.labels.includes(label)).join(', '));
    }
    if ((target.anchors??[]).some(a=>!content.matched.includes(a))) throw new Error(point+': missing source anchor');
    if (Math.abs(content.camera.zoom-target.zoom)>1e-8 ||
        content.camera.center.some((x,i)=>Math.abs(x-target.center[i])>1e-8)) throw new Error(point+': camera mismatch');
}

async function run(browser,backend,source,round,attempt,order,variant,options={}) {
    const id = `${routeName}-${round}-${attempt}-${backend}-${variant??source}`;
    const row = {id,route:routeName,round,attempt,order,backend,source,checkpoints:[],status:'ok',
        started_utc:new Date().toISOString()};
    if(variant)Object.assign(row,{variant,options,deviceScaleFactor:dpr});
    const context = await browser.newContext({viewport:scenes.viewport,deviceScaleFactor:dpr});
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    const runKey = randomUUID();
    const pageErrors = [];
    page.on('pageerror',error=>pageErrors.push(String(error)));
    let tracing = false;
    try {
        const budget=options.resolution?await page.evaluate(()=>new Promise(resolve=>{
            let previous;const intervals=[];
            function tick(now){
                if(previous!==undefined)intervals.push(now-previous);
                previous=now;
                if(intervals.length===24){intervals.sort((a,b)=>a-b);resolve(intervals[12]);}
                else requestAnimationFrame(tick);
            }
            requestAnimationFrame(tick);
        })):null;
        if(variant)row.frame_budget_ms=budget??16.7;
        if (mode === 'trace') {
            await cdp.send('Tracing.start',{transferMode:'ReturnAsStream',categories:traceCategories});
            tracing = true;
        }
        const query=new URLSearchParams({source,style:'split',view:route[0],context:'full',run:runKey,
            ...options,...(budget&&{budget})});
        await page.goto(`${base}/?${query}`,
            {waitUntil:'domcontentloaded',timeout});
        await page.waitForFunction(()=>window.fullMap?.state.firstReady ||
            window.experiment?.errors.length,null,{timeout});
        const first = await page.evaluate(({detail,anchors}) => ({
            state:window.fullMap.state,content:window.fullMap.inspect(detail,anchors),errors:window.experiment.errors,
            origin:performance.timeOrigin
        }),{detail,anchors:tasks.views[route[0]].anchors});
        row.origin = first.origin;
        if (first.errors.length) throw new Error(first.errors.join('; '));
        if (!first.state.firstReady) {
            row.initialMissing = first.state.initialMissing;
            throw new Error('Initial whole map did not pass content check');
        }
        verifyContent(route[0],first.content);
        row.road_ready_ms = first.state.roadReady;
        row.whole_ready_ms = first.state.firstReady.at;
        row.font_ready_ms = first.state.fontReady;
        row.renderer = await inspectRenderer(page);
        verifyRenderer(row.renderer,backend);
        if (variant&&!row.renderer.renderer.includes('Iris(R) Xe')) throw new Error('Follow-up requires the original Iris Xe adapter');
        if (variant&&detail) row.roadStyle=await page.evaluate(()=>{
            const map=window.experiment.map;
            const style=map.getStyle();
            return {version:style.version,zoom_domain:[map.getMinZoom(),map.getMaxZoom()],source:style.sources.roads,
                layers:style.layers.filter(l=>l.source==='roads')};
        });
        row.checkpoints.push({point:route[0],ready_ms:row.whole_ready_ms,content:first.content});
        if (detail) await page.screenshot({path:`${dir}/${id}-${route[0]}.png`,timeout});
        for (const point of route.slice(1)) {
            const captured = await page.evaluate(({target,detail,timeout})=>new Promise((resolve,reject)=>{
                const timer = setTimeout(()=>reject(new Error('Animation idle timeout')),timeout);
                const {center,zoom,duration} = target;
                window.experiment.animate([{center,zoom,duration}]).then(async motion=>{
                    try {
                        const resolution=window.experiment.resolution;
                        const recovery=resolution?.afterRestore();
                        if(recovery)await recovery;
                        const content = window.fullMap.inspect(detail,target.anchors);
                        resolve({motion,content,ready_ms:performance.now(),...(resolution&&{buffer:resolution.size()})});
                    } catch(error) {reject(error);}
                    finally {clearTimeout(timer);}
                },error=>{clearTimeout(timer);reject(error);});
            }),{target:tasks.views[point],detail,timeout});
            row.checkpoints.push({point,...captured,arrival_wait_ms:captured.ready_ms-captured.motion.motionEnd});
            verifyContent(point,captured.content);
            if (detail) await page.screenshot({path:`${dir}/${id}-${point}.png`,timeout});
        }
        row.task_ms = row.checkpoints.at(-1).ready_ms;
        const motions = row.checkpoints.slice(1).map(p=>p.motion);
        row.motion = {start:motions[0].start,motionEnd:motions.at(-1).motionEnd,end:row.task_ms,
            renderCount:motions.reduce((sum,m)=>sum+m.renderCount,0),frames:motions.flatMap(m=>m.frames)};
        row.animation_ms = motions.reduce((sum,m)=>sum+m.motionEnd-m.start,0);
        row.wait_ms = row.checkpoints.slice(1).reduce((sum,p)=>sum+p.arrival_wait_ms,0);
        row.frame_samples = row.motion.frames.length;
        if (!row.frame_samples) throw new Error('No animation frame samples');
        row.frame_p95_ms = q95(row.motion.frames);
        if(variant){
            row.over_budget_fraction=row.motion.frames.filter(ms=>ms>row.frame_budget_ms*1.25).length/row.frame_samples;
            if(options.resolution){
                row.resolution=await page.evaluate(()=>window.experiment.resolution.state);
                if(options.resolution==='dynamic'&&row.checkpoints.slice(1).some(p=>
                    p.buffer?.some((n,i)=>n!==row.resolution.original[i]))) throw new Error('Resolution not restored at checkpoint');
                const restores=row.resolution.changes.filter(c=>c.reason==='restore');
                row.recoveries_ms=restores.flatMap(c=>{
                    const checkpoint=row.checkpoints.find(k=>k.ready_ms>=c.at&&k.motion?.start<=c.at);
                    return checkpoint?[checkpoint.ready_ms-checkpoint.motion.motionEnd]:[];
                });
            }
        }
        row.renderer_after = await inspectRenderer(page);
        verifyRenderer(row.renderer_after,backend);
        if (row.renderer_after.renderer !== row.renderer.renderer) throw new Error('WebGL renderer changed');
        const details = await page.evaluate(()=>({
            errors:window.experiment.errors,events:window.experiment.events,
            resourceTiming:[...performance.getEntriesByType('navigation'),...performance.getEntriesByType('resource')]
                .map(e=>e.toJSON())
        }));
        Object.assign(row,details);
        if (row.errors.length || pageErrors.length) throw new Error([...row.errors,...pageErrors].join('; '));
    } catch (error) {
        row.status = 'failed'; row.error = String(error);
        row.diagnostics = await page.evaluate(()=>({state:window.fullMap?.state,errors:window.experiment?.errors,
            lastEvents:window.experiment?.events.slice(-8)})).catch(()=>null);
    } finally {
        try {
            if (row.origin == null) row.origin = await page.evaluate(()=>performance.timeOrigin).catch(()=>null);
            const response = await fetch(`${base}/bench-network?run=${runKey}`,{signal:AbortSignal.timeout(6000)});
            if (!response.ok) throw new Error('Server request log unavailable');
            row.network = (await response.json()).map(r=>({...r,start_ms:row.origin==null?null:r.requestStart-row.origin,
                end_ms:row.origin==null?null:r.end-row.origin}));
            row.transfer = account(row.network);
            if (row.status==='ok') {
                row.first_transfer = account(row.network.filter(r=>r.start_ms<=row.whole_ready_ms));
                if (!categories.every(k=>row.first_transfer[k].bytes>0)) throw new Error('Incomplete cold resource observations');
            }
        } catch(error) {
            row.status='failed'; row.error=[row.error,String(error)].filter(Boolean).join(' | ');
        }
        if (tracing) {
            try {await saveTrace(cdp,`${dir}/${id}.json.gz`);}
            catch(error) {row.status='failed'; row.trace_error=String(error);}
        }
        await context.close();
    }
    return row;
}

let accepted = 0;
const initialPower = power();
for(let round=1;round<=Number(count);round++) {
    const order = matrix ? ['hardware'] : round%2 ? ['software','hardware'] : ['hardware','software'];
    const primary = (round-1)%4<2 ? ['geojson','mvt'] : ['mvt','geojson'];
    for(let attempt=1;attempt<=(mode==='formal'?3:1);attempt++) {
        const before = power();
        const rows = [];
        const errors = [];
        for(const [index,backend] of order.entries()) {
            const args = backend==='software' ? softwareArgs : [];
            let browser;
            try {
                browser = await chromium.launch({executablePath:chrome,args,headless:true});
                const session = await browser.newBrowserCDPSession();
                save(`system-${round}-${attempt}-${backend}.json`,{backend,args,browser:browser.version(),
                    info:await session.send('SystemInfo.getInfo')});
                const variants=matrix?Object.entries(matrix):(index===0?primary:[...primary].reverse()).map(source=>[source,{}]);
                if(matrix){
                    const offset=(round-1)%variants.length;
                    variants.push(...variants.splice(0,offset));
                    if(Math.floor((round-1)/variants.length)%2)variants.reverse();
                }
                for (const [name,options] of variants) {
                    const row = await run(browser,backend,matrix?'mvt':name,round,attempt,rows.length+1,matrix?name:null,options);
                    rows.push(row);
                    console.log(row.id,row.status,row.task_ms?.toFixed(1),row.frame_p95_ms?.toFixed(1),row.error??'');
                    log('attempts.jsonl',row);
                }
            } catch(error) {errors.push(`${backend}: ${error}`);}
            finally {await browser?.close();}
        }
        const after = power();
        if ([before,after].some(p=>powerKey(p)!==powerKey(initialPower))) errors.push('Power supply/plan changed');
        const valid = rows.length===(matrix?Object.keys(matrix).length:4) && rows.every(r=>r.status==='ok') && !errors.length;
        log('rounds.jsonl',{round,attempt,valid,order,primary,before,after,errors});
        for (const row of rows) log('runs.jsonl',{...row,valid_round:valid});
        if(valid){accepted++;break;}
    }
}
save('batch.json',{mode,label,routeName,requested:Number(count),accepted});
if(accepted!==Number(count)) process.exitCode=1;
