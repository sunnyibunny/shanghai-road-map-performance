import {chromium} from 'playwright-core';
import {randomUUID} from 'node:crypto';
import {appendFileSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {inspectRenderer,verifyRenderer} from './browser-evidence.mjs';

const [dir,roundsArg='3']=process.argv.slice(2),rounds=Number(roundsArg);
if(!dir||!Number.isInteger(rounds)||rounds<1)throw new Error('Usage: node bench/predictive-prefetch.mjs <directory> [rounds]');
mkdirSync(dir,{recursive:true});
const base=process.env.SHANGHAI_BASE??'http://127.0.0.1:4173';
const viewport=JSON.parse(readFileSync('bench/scenes.json','utf8')).viewport;
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH??'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
const variants=['default','predictive'],scenes=['steady','stop','reverse','zoom'],rows=[];
const limit={offline:false,latency:80,downloadThroughput:2500000,uploadThroughput:500000};
writeFileSync(`${dir}/config.json`,JSON.stringify({rounds,viewport,route:'bund',network:limit,scenes,
    predictor:{sampleMs:120,stableSamples:3,horizonMs:250,maxTiles:3,budgetBytes:98304,concurrency:2},
    selection:'predictive controller is page-local and reads past camera samples only; replay input is held by harness'},null,2));
const getPath=url=>new URL(url).pathname;
try{
 for(let round=1;round<=rounds;round++)for(const variant of round%2?variants:[...variants].reverse())for(const scene of scenes){
    const row={round,variant,scene,route:'bund'};const context=await browser.newContext({viewport});const page=await context.newPage();
    const cdp=await context.newCDPSession(page),net=new Map(),run=randomUUID();let anchor;
    try{
        await cdp.send('Network.enable');
        cdp.on('Network.requestWillBeSent',e=>{anchor??=e.wallTime*1000-e.timestamp*1000;const r={path:getPath(e.request.url),start:anchor+e.timestamp*1000,bytes:0};net.set(e.requestId,r);});
        cdp.on('Network.dataReceived',e=>{const r=net.get(e.requestId);if(r)r.bytes+=Math.max(0,e.encodedDataLength);});
        for(const event of ['loadingFinished','loadingFailed'])cdp.on('Network.'+event,e=>{const r=net.get(e.requestId);if(r){r.end=anchor+e.timestamp*1000;r.status=event==='loadingFinished'?'finished':e.canceled?'canceled':'failed';if(event==='loadingFinished')r.bytes=Math.max(r.bytes,e.encodedDataLength);}});
        const query=new URLSearchParams({context:'full',source:'mvt',style:'split',tiles:'filter',view:'bund',run,traceTileEvents:'1',...(variant==='predictive'&&{predictivePrefetch:'1'})});
        await page.goto(`${base}/?${query}`);await page.waitForFunction(()=>window.fullMap?.state.firstReady,{},{timeout:60000});
        const renderer=await inspectRenderer(page);verifyRenderer(renderer,'hardware');row.renderer=renderer.renderer;
        if(!row.renderer.includes('Iris(R) Xe'))throw new Error('Expected Iris Xe');
        await page.waitForFunction(()=>window.experiment.map.loaded());await cdp.send('Network.emulateNetworkConditions',limit);
        await page.waitForTimeout(400);
        const box=await page.locator('#map').boundingBox();
        const start=await page.evaluate(()=>({center:window.experiment.map.getCenter().toArray(),zoom:window.experiment.map.getZoom()}));
        await page.evaluate(()=>{
            const s=window.experiment.motionMetrics={frames:[],roads:[],start:performance.now()};let previous=performance.now();
            const frame=now=>{s.frames.push(now-previous);previous=now;s.raf=requestAnimationFrame(frame);};s.raf=requestAnimationFrame(frame);
            const layerIds=window.experiment.map.getStyle().layers.filter(l=>(l.source==='roads'||l.source==='roads-lower')&&l.type==='line').map(l=>l.id);
            s.timer=setInterval(()=>{const at=performance.now();s.roads.push({at,visible:window.experiment.map.queryRenderedFeatures({layers:layerIds}).length>0});},50);
        });
        const cx=box.x+box.width*0.55,cy=box.y+box.height*0.54;
        if(scene==='zoom'){
            await page.mouse.move(cx,cy);await page.mouse.wheel(0,-420);await page.waitForTimeout(900);
        }else{
            await page.mouse.move(cx,cy);await page.mouse.down();
            const move=async(dx,dy,duration,steps)=>{for(let i=1;i<=steps;i++){await page.mouse.move(cx+dx*i/steps,cy+dy*i/steps);await page.waitForTimeout(duration/steps);}};
            if(scene==='steady') {await move(-340,42,1200,20);await page.waitForTimeout(250);}
            if(scene==='stop') {await move(-340,42,600,12);}
            if(scene==='reverse') {await move(-270,25,650,13);await move(240,-20,600,12);}
            await page.mouse.up();
        }
        await page.waitForFunction(()=>!window.experiment.map.isMoving(),{},{timeout:10000}).catch(()=>{});
        await page.waitForTimeout(450);
        row.measure=await page.evaluate(()=>{
            const s=window.experiment.motionMetrics;cancelAnimationFrame(s.raf);clearInterval(s.timer);
            const f=s.frames.filter(Number.isFinite).sort((a,b)=>a-b),q=p=>f.length?f[Math.min(f.length-1,Math.floor((f.length-1)*p))]:null;
            const visible=s.roads.filter(x=>x.visible).length,blank=s.roads.filter(x=>!x.visible).length;
            let blankMs=0;for(let i=0;i<s.roads.length;i++)if(!s.roads[i].visible)blankMs+=(s.roads[i+1]?.at??performance.now())-s.roads[i].at;
            const p=window.experiment.predictivePrefetch;
            return {start:s.start,end:performance.now(),samples:s.roads.length,blankSamples:blank,blankMs,
                frameCount:f.length,p50:q(.5),p95:q(.95),slowOver16Fraction:f.length?f.filter(v=>v>16.7).length/f.length:null,
                slowFraction:f.length?f.filter(v=>v>33.3).length/f.length:null,
                finalCamera:{center:window.experiment.map.getCenter().toArray(),zoom:window.experiment.map.getZoom()},
                prefetch:p?{candidateTiles:p.candidateTiles,aborted:p.aborted,stopped:p.stopped,spentBytes:p.spentBytes,
                    requests:p.requests,usedPaths:p.usedPaths,samples:p.samples}:null,
                tileEvents:window.experiment.tileEvents};
        });
        row.startCamera=start;
        const resp=await fetch(`${base}/bench-network?run=${run}`);if(!resp.ok)throw new Error('server request evidence unavailable');row.serverRequests=await resp.json();
        row.network=[...net.values()].filter(r=>r.path.endsWith('.pbf'));
        const seen=new Set(row.measure.tileEvents.filter(e=>['roads','roads-lower'].includes(e.sourceId)&&e.type==='sourcedataloading').map(e=>{
            const {z,x,y}=e.tile;return `/road-variants/filter/${z}/${x}/${y}.pbf`;
        }));
        const prefetch=row.measure.prefetch?.requests??[];
        const tileEvents=row.measure.tileEvents.filter(e=>['roads','roads-lower'].includes(e.sourceId));
        const loads=new Map();
        for(const e of tileEvents){const key=`${e.sourceId}/${e.tile.z}/${e.tile.x}/${e.tile.y}`;let t=loads.get(key);
            if(!t)loads.set(key,t={});if(e.type==='sourcedataloading')t.start??=e.at;else if(e.type==='sourcedata')t.end=e.at;}
        const durations=[...loads.values()].filter(t=>t.start>=row.measure.start&&Number.isFinite(t.end)).map(t=>t.end-t.start);
        const prefetchedDurations=prefetch.filter(r=>r.used).map(r=>{
            const t=loads.get(`roads/${r.z}/${r.x}/${r.y}`);return t?.start>=row.measure.start&&Number.isFinite(t.end)?t.end-t.start:null;
        }).filter(Number.isFinite);
        row.prefetchSummary={requests:prefetch.length,completed:prefetch.filter(r=>r.done).length,
            used:prefetch.filter(r=>r.used).length,unused:prefetch.filter(r=>r.done&&!r.used).length,
            bytes:prefetch.reduce((a,r)=>a+(r.bytes||0),0),usefulBytes:prefetch.filter(r=>r.used).reduce((a,r)=>a+(r.bytes||0),0),
            unusedBytes:prefetch.filter(r=>r.done&&!r.used).reduce((a,r)=>a+(r.bytes||0),0),
            usedPaths:prefetch.filter(r=>r.used).map(r=>r.path),observedRoadRequests:seen.size,
            leadMs:prefetch.filter(r=>r.used&&Number.isFinite(r.done)).map(r=>r.usedAt-r.done),
            prefetchedTileReadyMs:prefetchedDurations,allNewRoadTileReadyMs:durations};
        row.ok=true;
    }catch(error){row.ok=false;row.error=String(error);}
    finally{await context.close();appendFileSync(`${dir}/runs.jsonl`,JSON.stringify(row)+'\n');rows.push(row);
        console.log(round,variant,scene,row.ok?`p95=${row.measure.p95?.toFixed(1)} slow=${(row.measure.slowFraction*100).toFixed(1)}% blank=${row.measure.blankMs.toFixed(0)}ms prefetch=${row.prefetchSummary.requests}/${row.prefetchSummary.used}`:row.error);}
 }
}finally{await browser.close();}
const median=xs=>{const a=xs.filter(Number.isFinite).sort((x,y)=>x-y);return a.length?(a[(a.length-1)>>1]+a[a.length>>1])/2:null;};
const summary=[];
for(const scene of scenes){const pairs=[];for(let r=1;r<=rounds;r++){
    const a=rows.find(x=>x.ok&&x.round===r&&x.variant==='default'&&x.scene===scene),b=rows.find(x=>x.ok&&x.round===r&&x.variant==='predictive'&&x.scene===scene);
    if(a&&b)pairs.push({round:r,p95Ms:b.measure.p95-a.measure.p95,slowFraction:b.measure.slowFraction-a.measure.slowFraction,
        blankMs:b.measure.blankMs-a.measure.blankMs,unusedBytes:b.prefetchSummary.unusedBytes,
        tileReadyMs:median(b.prefetchSummary.allNewRoadTileReadyMs)-median(a.prefetchSummary.allNewRoadTileReadyMs),
        usefulLeadMs:median((b.measure.prefetch?.requests??[]).filter(x=>x.used&&Number.isFinite(x.done)).map(x=>x.usedAt-x.done))});
 }
 const group=variant=>rows.filter(x=>x.ok&&x.scene===scene&&x.variant===variant);
 summary.push({scene,n:pairs.length,default:{p95:median(group('default').map(x=>x.measure.p95)),slow:median(group('default').map(x=>x.measure.slowFraction)),blankMs:median(group('default').map(x=>x.measure.blankMs)),
     tileReadyMs:median(group('default').map(x=>median(x.prefetchSummary.allNewRoadTileReadyMs)))},
    predictive:{p95:median(group('predictive').map(x=>x.measure.p95)),slow:median(group('predictive').map(x=>x.measure.slowFraction)),blankMs:median(group('predictive').map(x=>x.measure.blankMs)),
        tileReadyMs:median(group('predictive').map(x=>median(x.prefetchSummary.allNewRoadTileReadyMs))),
        prefetchRequests:group('predictive').reduce((n,x)=>n+x.prefetchSummary.requests,0),hits:group('predictive').reduce((n,x)=>n+x.prefetchSummary.used,0),unusedBytes:group('predictive').reduce((n,x)=>n+x.prefetchSummary.unusedBytes,0)},pairs});
}
writeFileSync(`${dir}/statistics.json`,JSON.stringify(summary,null,2));writeFileSync(`${dir}/failures.json`,JSON.stringify(rows.filter(r=>!r.ok),null,2));
if(rows.some(r=>!r.ok))process.exitCode=1;
