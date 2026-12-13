import {chromium} from 'playwright-core';
import {randomUUID} from 'node:crypto';
import {mkdirSync,readFileSync,appendFileSync,writeFileSync,statSync} from 'node:fs';
import {inspectRenderer,verifyRenderer} from './browser-evidence.mjs';

const [dir,rounds='3',reference]=process.argv.slice(2);
if(!dir||!Number.isInteger(+rounds)||+rounds<1)
    throw new Error('Usage: node bench/next-network.mjs <new-directory> [rounds] [reference-directory-for-prefetch]');
mkdirSync(dir,{recursive:true});
const base=process.env.SHANGHAI_BASE??'http://127.0.0.1:4173';
const viewport=JSON.parse(readFileSync('bench/scenes.json')).viewport;
const {views}=JSON.parse(readFileSync('bench/task-scenes.json'));
const log=[];
const network={
    loopback:null,
    limited:{offline:false,latency:80,downloadThroughput:2500000,uploadThroughput:500000}
};
const variants=reference?['default','prefetch']:['default','retain'];
const plans={};
if(reference){
    delete network.loopback;
    const rows=readFileSync(reference+'/runs.jsonl','utf8').trim().split('\n').map(JSON.parse);
    for(const scene of ['zoom','cross']){
        const row=rows.find(r=>r.scene===scene&&r.variant==='default'&&r.ok);
        if(!row)throw new Error('Target coverage not found: '+scene);
        plans[scene]=row.camera.roadPaths.map(path=>({path,estimate:statSync('generated/variants/'+
            path.slice('/road-variants/'.length).replace('filter/','filter/tiles/')+'.gz',{throwIfNoEntry:false})?.size??20}));
    }
}
writeFileSync(dir+'/config.json',JSON.stringify({viewport,network,rounds:+rounds,tiles:'filter',starts:['overview','bund'],
    knownTargets:['square','lujiazui'],freeControl:'overview through three intermediate cameras to square',
    ...(reference&&{reference,plans,prefetch:{bytes:98304,maxTiles:3,concurrency:2,delayMs:120}})},null,2));
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH??
    'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
const pathOf=url=>new URL(url).pathname;
const isTile=path=>/\.pbf$/.test(path);
try{
    for(const [profile,limit] of Object.entries(network)){
        for(let round=1;round<=+rounds;round++){
            for(const variant of (round%2?variants:[...variants].reverse())){
                for(const scene of ['zoom','cross','continuous']){
                    const start=scene==='cross'?'bund':'overview';
                    const target=scene==='cross'?'lujiazui':'square';
                    const row={round,profile,variant,scene,start,target};
                    const context=await browser.newContext({viewport});
                    const page=await context.newPage();
                    const cdp=await context.newCDPSession(page);
                    const requests=new Map();
                    const run=randomUUID();
                    let anchor;
                    try{
                        await cdp.send('Network.enable');
                        cdp.on('Network.requestWillBeSent',e=>{
                            anchor??=e.wallTime*1000-e.timestamp*1000;
                            const path=pathOf(e.request.url);
                            const request={id:e.requestId,path,start:e.wallTime*1000,bytes:0};
                            requests.set(e.requestId,request);
                        });
                        cdp.on('Network.dataReceived',e=>{
                            const r=requests.get(e.requestId);
                            if(r)r.bytes+=Math.max(0,e.encodedDataLength);
                        });
                        for(const event of ['loadingFinished','loadingFailed']){
                            cdp.on('Network.'+event,e=>{
                                const r=requests.get(e.requestId);
                                if(!r)return;
                                r.end=anchor+e.timestamp*1000;
                                r.status=event==='loadingFinished'?'finished':e.canceled?'canceled':'failed';
                                if(r.status==='finished')r.bytes=Math.max(r.bytes,e.encodedDataLength);
                            });
                        }
                        await page.goto(base+'/?'+new URLSearchParams({context:'full',source:'mvt',style:'split',
                            tiles:'filter',view:start,tileRequests:variant,run,traceTileEvents:'1'}));
                        await page.waitForFunction(()=>window.fullMap?.state.firstReady,{},{timeout:60000});
                        const renderer=await inspectRenderer(page);
                        verifyRenderer(renderer,'hardware');
                        row.renderer=renderer.renderer;
                        if(!row.renderer.includes('Iris(R) Xe'))throw new Error('Expected Iris Xe');
                        await page.waitForFunction(()=>window.experiment.map.loaded());
                        if(limit)await cdp.send('Network.emulateNetworkConditions',limit);
                        row.camera=await page.evaluate(async ({target,scene,plan,run})=>{
                            const {map,animate}=window.experiment;
                            const origin=performance.timeOrigin;
                            const started=performance.now();
                            const samples=[];
                            const sample=()=>samples.push({time:performance.now(),zoom:map.getZoom(),
                                hasRoads:map.queryRenderedFeatures().some(f=>f.source.startsWith('roads'))});
                            const sampler=setInterval(sample,150);
                            const waypoints=scene==='continuous'?[
                                {center:[121.63,31.28],zoom:9.7,duration:260},
                                {center:[121.56,31.26],zoom:11.2,duration:280},
                                {center:[121.50,31.24],zoom:12.7,duration:270},target
                            ]:[target];
                            const have=new Set(window.experiment.tileEvents.filter(e=>e.sourceId==='roads'&&e.type==='sourcedata')
                                .map(({tile:{z,x,y}})=>`/road-variants/filter/${z}/${x}/${y}.pbf`));
                            const prefetch=[];
                            const controller=new AbortController();
                            let pending;
                            let delayed;
                            if(plan.length){
                                let budget=98304;
                                const todo=[];
                                for(const item of plan){
                                    if(have.has(item.path)||item.estimate>budget||todo.length===3)continue;
                                    budget-=item.estimate;
                                    todo.push(item);
                                }
                                const pull=async()=>{
                                    while(todo.length&&!controller.signal.aborted){
                                        const item=todo.shift();
                                        const request={...item,at:performance.now()};
                                        prefetch.push(request);
                                        try{
                                            const url=item.path+'?'+new URLSearchParams({context:'full',run});
                                            const response=await fetch(url,{priority:'low',signal:controller.signal});
                                            if(!response.ok)throw new Error('HTTP '+response.status);
                                            await response.arrayBuffer();
                                            request.doneAt=performance.now();
                                        }catch(error){request.failure=String(error);}
                                    }
                                };
                                delayed=setTimeout(()=>{pending=Promise.all([pull(),pull()]);},120);
                            }
                            let motion;
                            try {motion=await animate(waypoints);}
                            finally {clearInterval(sampler);}
                            const content=window.fullMap.inspect(false,target.anchors);
                            const source=map.getStyle().sources;
                            const roadPrefix='/road-variants/filter/';
                            const paths=kind=>map.coveringTiles({tileSize:512,minzoom:source[kind].minzoom,
                                maxzoom:source[kind].maxzoom}).map(c=>{
                                const {z,x,y}=c.canonical;
                                return (kind==='roads'?roadPrefix:'/basemap/')+`${z}/${x}/${y}.pbf`;
                            });
                            const finished=performance.now();
                            clearTimeout(delayed);
                            controller.abort();
                            await pending;
                            return {origin,started,finished,motion,samples,content,prefetch,
                                cancel:map.cancelPendingTileRequestsWhileZooming,roadPaths:paths('roads'),
                                backgroundPaths:paths('reference'),tileEvents:window.experiment.tileEvents};
                        },{target:views[target],scene,plan:variant==='prefetch'?plans[scene]??[]:[],run});
                        await page.screenshot({path:`${dir}/${profile}-${round}-${variant}-${scene}.png`});
                        const a=row.camera;
                        if(a.cancel!==(variant!=='retain'))throw new Error('Engine option differs from requested value');
                        if(!a.content.roads||views[target].required.some(k=>!a.content.themes[k])||
                            views[target].landmarks.some(l=>!a.content.labels.includes(l)))throw new Error('Target content incomplete');
                        row.waitMs=a.finished-a.motion.motionEnd;
                        row.stageMs=a.finished-a.started;
                        const response=await fetch(base+'/bench-network?run='+run);
                        if(!response.ok)throw new Error('Server request log unavailable');
                        row.serverRequests=await response.json();
                        if(!row.serverRequests.some(r=>isTile(r.pathname))||!a.tileEvents.length)
                            throw new Error('Tile evidence missing');
                        const eventPaths=a.tileEvents.map(e=>{
                            const prefix=e.sourceId==='reference'?'/basemap/':'/road-variants/filter/';
                            return {...e,path:prefix+`${e.tile.z}/${e.tile.x}/${e.tile.y}.pbf`};
                        });
                        const defineTarget=paths=>({
                            expected:paths.length,
                            observed:paths.map(path=>{
                                const matching=eventPaths.filter(r=>r.path===path);
                                const ready=matching.findLast(r=>r.type==='sourcedata');
                                const request=matching.find(r=>r.type==='sourcedataloading');
                                return {path,startFromArrival:request?request.at-a.motion.motionEnd:null,
                                    endFromArrival:ready?ready.at-a.motion.motionEnd:null};
                            })
                        });
                        row.roads=defineTarget(a.roadPaths);
                        row.background=defineTarget(a.backgroundPaths);
                        row.prefetch=a.prefetch.map(f=>{
                            const network=row.serverRequests.filter(r=>r.pathname===f.path&&r.status==='finished');
                            const requested=eventPaths.find(e=>e.path===f.path&&e.type==='sourcedataloading'&&e.at>=a.started);
                            return {...f,transfers:network.length,hit:Boolean(f.doneAt&&requested&&f.doneAt<requested.at&&network.length===1),
                                targetUsed:Boolean(requested),wireBytes:network[0]?.payloadBytes??0};
                        });
                        const destination=new Set([...a.roadPaths,...a.backgroundPaths]);
                        const moving=row.serverRequests.filter(r=>r.requestStart>=a.origin+a.started&&isTile(r.pathname));
                        const bytes=r=>r.status==='finished'?r.payloadBytes+r.headerBytes:0;
                        row.motionTileBytes=moving.reduce((sum,r)=>sum+bytes(r),0);
                        row.nonTargetTileBytes=moving.filter(r=>!destination.has(r.pathname)).reduce((sum,r)=>sum+bytes(r),0);
                        row.canceled=a.tileEvents.filter(e=>e.at>=a.started&&e.type==='sourcedataabort').length;
                        row.blankSamples=a.samples.filter(s=>!s.hasRoads).length;
                        row.ok=true;
                    }catch(error){row.ok=false;row.error=String(error);}
                    finally{
                        row.requests=[...requests.values()];
                        await context.close();
                        appendFileSync(dir+'/runs.jsonl',JSON.stringify(row)+'\n');
                        log.push(row);
                        console.log(profile,round,variant,scene,row.ok?row.waitMs.toFixed(0):row.error);
                    }
                }
            }
        }
    }
}finally{await browser.close();}
function median(values){
    if(!values.length)return null;
    const a=values.slice().sort((x,y)=>x-y);
    return (a[Math.floor((a.length-1)/2)]+a[Math.floor(a.length/2)])/2;
}
const sets=[];
for(const profile of Object.keys(network))for(const scene of ['zoom','cross','continuous']){
    const pairs=[];
    for(let round=1;round<=+rounds;round++){
        const [a,b]=variants.map(v=>log.find(r=>r.scene===scene&&r.profile===profile&&r.round===round&&r.variant===v&&r.ok));
        if(a&&b)pairs.push({round,waitMs:b.waitMs-a.waitMs,nonTargetBytes:b.nonTargetTileBytes-a.nonTargetTileBytes});
    }
    const groups={};
    for(const variant of variants){
        const rows=log.filter(r=>r.profile===profile&&r.scene===scene&&r.variant===variant&&r.ok);
        const last=(kind,row)=>Math.max(...row[kind].observed.filter(r=>r.endFromArrival!=null).map(r=>r.endFromArrival));
        groups[variant]={n:rows.length,waitMs:median(rows.map(r=>r.waitMs)),
            roadLastMs:median(rows.map(r=>last('roads',r)).filter(Number.isFinite)),
            backgroundLastMs:median(rows.map(r=>last('background',r)).filter(Number.isFinite)),
            motionTileBytes:median(rows.map(r=>r.motionTileBytes)),
            nonTargetTileBytes:median(rows.map(r=>r.nonTargetTileBytes)),
            canceled:rows.reduce((sum,r)=>sum+r.canceled,0),blankSamples:rows.reduce((sum,r)=>sum+r.blankSamples,0),
            prefetch:rows.flatMap(r=>r.prefetch)};
    }
    sets.push({profile,scene,groups,pairs,medianWaitDifference:median(pairs.map(p=>p.waitMs))});
}
writeFileSync(dir+'/statistics.json',JSON.stringify(sets,null,2));
writeFileSync(dir+'/failures.json',JSON.stringify(log.filter(r=>!r.ok),null,2));
if(log.some(r=>!r.ok))process.exitCode=1;
