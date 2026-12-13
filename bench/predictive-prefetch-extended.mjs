import {chromium} from 'playwright-core';
import {randomUUID} from 'node:crypto';
import {appendFileSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {inspectRenderer,verifyRenderer} from './browser-evidence.mjs';

const [dir,roundsArg='3',sceneArg='all',profileArg='all']=process.argv.slice(2),rounds=Number(roundsArg);
if(!dir||!Number.isInteger(rounds)||rounds<1)throw new Error('Usage: node bench/predictive-prefetch-extended.mjs <directory> [rounds]');
mkdirSync(dir,{recursive:true});
const base=process.env.SHANGHAI_BASE??'http://127.0.0.1:4173';
const viewport=JSON.parse(readFileSync('bench/scenes.json','utf8')).viewport;
const tasks=JSON.parse(readFileSync('bench/task-scenes.json','utf8')).views;
const allScenarios=[{name:'fast-pan',view:'dense-start'},{name:'zoom-in',view:'dense-start'},{name:'zoom-out',view:'yuanxiang'}];
const scenarios=sceneArg==='all'?allScenarios:allScenarios.filter(s=>sceneArg.split(',').includes(s.name));
const profiles=profileArg==='all'?[0,10,80]:profileArg.split(',').map(Number),variants=['default','predictive'],rows=[];
if(!scenarios.length||profiles.some(x=>![0,10,80].includes(x)))throw new Error('Unknown scenario or latency profile');
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH??'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
writeFileSync(`${dir}/config.json`,JSON.stringify({rounds,viewport,profilesMs:profiles,scenarios,
    operation:'fast-pan 780px/480ms; zoom-in 580 wheel; zoom-out 580 wheel',
    predictor:{sampleMs:120,stableSamples:3,horizonMs:300,maxTiles:3,budgetBytes:98304,concurrency:2}},null,2));
const median=values=>{const a=values.filter(Number.isFinite).sort((x,y)=>x-y);return a.length?(a[(a.length-1)>>1]+a[a.length>>1])/2:null;};
try{
 for(const latency of profiles)for(let round=1;round<=rounds;round++)for(const variant of round%2?variants:[...variants].reverse())for(const scenario of scenarios){
    const row={latency,round,variant,scene:scenario.name,view:scenario.view};
    const context=await browser.newContext({viewport}),page=await context.newPage(),cdp=await context.newCDPSession(page),run=randomUUID();
    const net=new Map();let anchor;
    try{
        await cdp.send('Network.enable');
        cdp.on('Network.requestWillBeSent',e=>{anchor??=e.wallTime*1000-e.timestamp*1000;net.set(e.requestId,{path:new URL(e.request.url).pathname,bytes:0});});
        cdp.on('Network.dataReceived',e=>{const r=net.get(e.requestId);if(r)r.bytes+=Math.max(0,e.encodedDataLength);});
        for(const event of ['loadingFinished','loadingFailed'])cdp.on('Network.'+event,e=>{const r=net.get(e.requestId);if(r)r.status=event==='loadingFinished'?'finished':e.canceled?'canceled':'failed';});
        const qs=new URLSearchParams({context:'full',source:'mvt',style:'split',tiles:'filter',view:scenario.view,run,traceTileEvents:'1',
            ...(variant==='predictive'&&{predictivePrefetch:'1'})});
        await page.goto(`${base}/?${qs}`);await page.waitForFunction(()=>window.fullMap?.state.firstReady,{},{timeout:60000});
        const evidence=await inspectRenderer(page);verifyRenderer(evidence,'hardware');row.renderer=evidence.renderer;
        if(!row.renderer.includes('Iris(R) Xe'))throw new Error('Expected Iris Xe');
        await page.waitForFunction(()=>window.experiment.map.loaded());
        await cdp.send('Network.emulateNetworkConditions',{offline:false,latency,downloadThroughput:2500000,uploadThroughput:500000});
        await page.waitForTimeout(300);
        row.initial=await page.evaluate(()=>({center:window.experiment.map.getCenter().toArray(),zoom:window.experiment.map.getZoom()}));
        const box=await page.locator('#map').boundingBox();
        await page.evaluate(()=>{
            const e=window.experiment,m=e.map,s=e.motionMetrics={frames:[],tiles:[],roadEmpty:[],started:performance.now()};let prev=performance.now();
            const frame=now=>{s.frames.push(now-prev);prev=now;s.raf=requestAnimationFrame(frame);};s.raf=requestAnimationFrame(frame);
            const ready=new Set();
            for(const x of e.tileEvents)if(x.sourceId==='roads'&&x.type==='sourcedata')ready.add(`${x.tile.z}/${x.tile.x}/${x.tile.y}`);
            m.on('sourcedata',x=>{if(x.sourceId==='roads'&&x.coord){const t=x.coord.canonical;ready.add(`${t.z}/${t.x}/${t.y}`);}});
            const roadLayers=m.getStyle().layers.filter(l=>(l.source==='roads'||l.source==='roads-lower')&&l.type==='line').map(l=>l.id);
            s.timer=setInterval(()=>{
                const z=Math.min(14,Math.max(8,Math.floor(m.getZoom()))),src=m.getStyle().sources.roads;
                const ids=m.coveringTiles({tileSize:512,minzoom:src.minzoom,maxzoom:src.maxzoom}).map(t=>t.canonical)
                    .filter(t=>t.z===z).map(t=>`${t.z}/${t.x}/${t.y}`);
                const missing=ids.filter(id=>!ready.has(id)).length;
                s.tiles.push({at:performance.now(),z,total:ids.length,missing,missingFraction:ids.length?missing/ids.length:0});
                s.roadEmpty.push({at:performance.now(),empty:m.queryRenderedFeatures({layers:roadLayers}).length===0});
            },40);
        });
        const cx=box.x+box.width*.5,cy=box.y+box.height*.5;await page.mouse.move(cx,cy);
        if(scenario.name==='fast-pan'){
            await page.mouse.down();for(let i=1;i<=24;i++){await page.mouse.move(cx-780*i/24,cy+70*i/24);await page.waitForTimeout(20);}await page.mouse.up();
        }else await page.mouse.wheel(0,scenario.name==='zoom-in'?-850:850);
        await page.waitForFunction(()=>!window.experiment.map.isMoving(),{},{timeout:10000}).catch(()=>{});await page.waitForTimeout(500);
        row.measure=await page.evaluate(()=>{
            const s=window.experiment.motionMetrics,m=window.experiment.map;cancelAnimationFrame(s.raf);clearInterval(s.timer);
            const frames=s.frames.filter(Number.isFinite).sort((a,b)=>a-b),q=p=>frames.length?frames[Math.min(frames.length-1,Math.floor((frames.length-1)*p))]:null;
            let missingMs=0;for(let i=0;i<s.tiles.length;i++)missingMs+=s.tiles[i].missingFraction*((s.tiles[i+1]?.at??performance.now())-s.tiles[i].at);
            let emptyMs=0;for(let i=0;i<s.roadEmpty.length;i++)if(s.roadEmpty[i].empty)emptyMs+=(s.roadEmpty[i+1]?.at??performance.now())-s.roadEmpty[i].at;
            const fractions=s.tiles.map(x=>x.missingFraction).sort((a,b)=>a-b);
            const p=window.experiment.predictivePrefetch;
            return {started:s.started,ended:performance.now(),p50:q(.5),p95:q(.95),slow33:frames.length?frames.filter(x=>x>33.3).length/frames.length:null,
                frameCount:frames.length,missingTileMs:missingMs,missingTileSamples:s.tiles.length? s.tiles.filter(x=>x.missing).length:0,
                missingTileFraction:fractions.length?fractions[(fractions.length-1)>>1]:null,roadEmptyMs:emptyMs,final:{center:m.getCenter().toArray(),zoom:m.getZoom()},
                tiles:s.tiles,events:window.experiment.tileEvents,prefetch:p?{mode:p.mode,requests:p.requests,aborted:p.aborted,
                    stopped:p.stopped,predictions:p.predictions}:null};
        });
        const response=await fetch(`${base}/bench-network?run=${run}`);if(!response.ok)throw new Error('Server request evidence unavailable');row.serverRequests=await response.json();
        const pf=row.measure.prefetch?.requests??[];row.prefetch={requests:pf.length,hits:pf.filter(x=>x.used).length,
            cacheHits:pf.filter(x=>x.used&&x.reuse==='cache').length,inflightJoins:pf.filter(x=>x.used&&x.reuse==='inflight').length,
            usedBytes:pf.filter(x=>x.used).reduce((n,x)=>n+x.bytes,0),unusedBytes:pf.filter(x=>x.done&&!x.used).reduce((n,x)=>n+x.bytes,0),
            leadMs:pf.filter(x=>x.used&&Number.isFinite(x.done)).map(x=>x.usedAt-x.done),
            duplicateTransfers:pf.reduce((n,x)=>n+Math.max(0,row.serverRequests.filter(y=>y.pathname===x.path).length-1),0)};
        row.ok=true;
    }catch(error){row.ok=false;row.error=String(error);}
    finally{await context.close();appendFileSync(`${dir}/runs.jsonl`,JSON.stringify(row)+'\n');rows.push(row);
        console.log(latency+'ms',round,variant,scenario.name,row.ok?`zoom=${row.measure.final.zoom.toFixed(2)} missing=${row.measure.missingTileMs.toFixed(0)}ms pf=${row.prefetch.requests}/${row.prefetch.hits}`:row.error);}
 }
}finally{await browser.close();}
const summary=[];
for(const latency of profiles)for(const scenario of scenarios){
    const pairs=[];for(let round=1;round<=rounds;round++){
        const a=rows.find(x=>x.ok&&x.latency===latency&&x.round===round&&x.variant==='default'&&x.scene===scenario.name);
        const b=rows.find(x=>x.ok&&x.latency===latency&&x.round===round&&x.variant==='predictive'&&x.scene===scenario.name);
        if(a&&b)pairs.push({round,missingTileMs:b.measure.missingTileMs-a.measure.missingTileMs,p95Ms:b.measure.p95-a.measure.p95,
            roadEmptyMs:b.measure.roadEmptyMs-a.measure.roadEmptyMs,unusedBytes:b.prefetch.unusedBytes,
            finalZoomDifference:b.measure.final.zoom-a.measure.final.zoom});
    }
    const group=v=>rows.filter(x=>x.ok&&x.latency===latency&&x.scene===scenario.name&&x.variant===v);
    summary.push({latency,scene:scenario.name,n:pairs.length,
        default:{missingTileMs:median(group('default').map(x=>x.measure.missingTileMs)),p95:median(group('default').map(x=>x.measure.p95)),roadEmptyMs:median(group('default').map(x=>x.measure.roadEmptyMs))},
        predictive:{missingTileMs:median(group('predictive').map(x=>x.measure.missingTileMs)),p95:median(group('predictive').map(x=>x.measure.p95)),roadEmptyMs:median(group('predictive').map(x=>x.measure.roadEmptyMs)),
            requests:group('predictive').reduce((n,x)=>n+x.prefetch.requests,0),hits:group('predictive').reduce((n,x)=>n+x.prefetch.hits,0),
            usedBytes:group('predictive').reduce((n,x)=>n+x.prefetch.usedBytes,0),unusedBytes:group('predictive').reduce((n,x)=>n+x.prefetch.unusedBytes,0)},pairs});
}
writeFileSync(`${dir}/statistics.json`,JSON.stringify(summary,null,2));writeFileSync(`${dir}/failures.json`,JSON.stringify(rows.filter(x=>!x.ok),null,2));
if(rows.some(x=>!x.ok))process.exitCode=1;
