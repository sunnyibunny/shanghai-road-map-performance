import {chromium} from 'playwright-core';
import {randomUUID} from 'node:crypto';
import {mkdirSync,readFileSync,appendFileSync,writeFileSync} from 'node:fs';
import {inspectRenderer,verifyRenderer,saveTrace} from './browser-evidence.mjs';

const [dir,suite='A',count='3']=process.argv.slice(2);
if(!dir||!['A','B','C','D','E','F'].includes(suite)||!Number.isInteger(+count)||+count<1)
    throw new Error('Usage: node bench/l8-phases.mjs new-directory A|B|C|D|E|F [rounds]');
const groupedSuite=['C','D','E'].includes(suite);
mkdirSync(dir,{recursive:true});
const base=process.env.SHANGHAI_BASE??'http://127.0.0.1:4173';
const viewport=JSON.parse(readFileSync('bench/scenes.json')).viewport;
const views=JSON.parse(readFileSync('bench/task-scenes.json')).views;
const viewKey=suite==='A'?'overview':suite==='B'?'lingang':process.env.SHANGHAI_L8_VIEW??'dense-start';
if(!Object.hasOwn(views,viewKey))throw new Error('Unknown L8 view '+viewKey);
const targetKey=suite==='B'?'dense-start':viewKey;
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH??
    'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
writeFileSync(dir+'/environment.json',JSON.stringify({browser:browser.version(),viewport,suite,rounds:+count,
    maplibre:JSON.parse(readFileSync('package.json')).dependencies['maplibre-gl'],
    roads:JSON.parse(readFileSync('generated/tiles-meta.json')),worker:'instrumented MapLibre CSP development worker'},null,2));
const keys=suite==='A'?['geojson','mvt']:suite==='B'?['split','in','match']:
    suite==='C'?['base','grouped']:suite==='E'?['grouped','repaint']:
    suite==='F'?['filter-split','filter','grouped-filter']:['grouped','grouped-width'];
const rows=[];
try{
    for(let round=1;round<=+count;round++){
        for(let order=0;order<keys.length;order++){
            const variant=keys[(round-1+order)%keys.length];
            const row={suite,round,order,variant};
            const run=randomUUID();
            const name=round+'-'+variant;
            const context=await browser.newContext({viewport});
            const page=await context.newPage();
            const cdp=await context.newCDPSession(page);
            let tracing=false;
            try{
                if(round===1){
                    await cdp.send('Tracing.start',{transferMode:'ReturnAsStream',
                        categories:'devtools.timeline,toplevel,loading,v8,gpu,blink.user_timing,cc,viz,benchmark,disabled-by-default-devtools.timeline.frame'});
                    tracing=true;
                }
                const q=new URLSearchParams({context:'full',l8:'worker',traceTileEvents:'1',run,
                    source:suite==='A'?variant:'mvt',
                    style:groupedSuite||suite==='B'&&variant!=='split'?'merged':'split',
                    ...(groupedSuite&&{roadPhases:'1',tiles:variant==='repaint'?'grouped':variant}),
                    ...(suite==='F'&&{roadPhases:'1',roadTimeline:'1',style:variant==='filter-split'?'split':'merged',
                        tiles:variant==='filter-split'?'filter':variant}),
                    ...(variant==='repaint'&&{roadRepaintProbe:'1'}),
                    roadFilter:variant,view:viewKey});
                await page.goto(base+'/?'+q,{waitUntil:'domcontentloaded'});
                await page.waitForFunction(()=>window.fullMap?.state.firstReady,null,{timeout:60000});
                const renderer=await inspectRenderer(page);
                verifyRenderer(renderer,'hardware');
                if(!renderer.renderer.includes('Iris(R) Xe'))throw new Error('Expected Intel Iris Xe');
                row.renderer=renderer;
                row.page=await page.evaluate(async ({suite,target})=>{
                    const {map,events,tileEvents,painterSpans,errors}=window.experiment;
                    let arrival=0;
                    const previouslyReady=new Set(tileEvents.filter(e=>e.sourceId==='roads'&&e.type==='sourcedata')
                        .map(e=>[e.tile.z,e.tile.x,e.tile.y].join('/')));
                    if(suite==='B'){
                        arrival=performance.now();
                        await new Promise((resolve,reject)=>{
                            const timer=setTimeout(()=>reject(new Error('Target idle timeout')),30000);
                            map.once('idle',()=>{clearTimeout(timer);resolve();});
                            map.jumpTo({center:target.center,zoom:target.zoom});
                        });
                    }
                    const choice=map.coveringTiles({tileSize:512,minzoom:8,maxzoom:14})
                        .map(({canonical:{z,x,y}})=>[z,x,y].join('/'));
                    return {arrival,at:suite==='A'?window.fullMap.state.firstReady.at:performance.now(),
                        origin:performance.timeOrigin,initial:window.fullMap.state,
                        targetTiles:choice,reused:choice.filter(k=>previouslyReady.has(k)),
                        content:window.fullMap.inspect(true,target.anchors),
                        events,tileEvents,painterSpans,errors,roadTileSpans:window.experiment.roadTileSpans};
                },{suite,target:views[targetKey]});
                row.workers=await Promise.all(page.workers().filter(w=>w.url().includes('l8-worker.js')).map(w=>w.evaluate(()=>{
                    return {origin:performance.timeOrigin,entries:performance.getEntries().filter(e=>
                        e.name.startsWith('l8:')||e.entryType==='resource').map(e=>e.toJSON())};
                })));
                row.server=await fetch(base+'/bench-network?run='+run).then(r=>r.json());
                const {page:p,workers}=row;
                const entries=workers.flatMap(w=>w.entries.map(e=>({...e,offset:w.origin-p.origin})));
                if(!workers.length||!entries.some(e=>e.name.startsWith('l8:buckets:')))throw new Error('Worker spans missing');
                if(p.errors.length||!p.content.roads||!p.content.labels.length||
                    (suite==='B'&&(p.reused.length||views['dense-start'].required.some(key=>!p.content.themes[key]))))
                    throw new Error('Content or cold target coverage failed');
                const range=(start,end)=>[start-p.arrival,end-p.arrival];
                const roadBuckets=entries.filter(e=>e.name.startsWith('l8:buckets:')).filter(e=>
                    suite==='A'?e.startTime+e.offset<=p.initial.roadReady:
                        p.targetTiles.includes(e.name.slice('l8:buckets:'.length))&&e.startTime+e.offset>=p.arrival);
                const span=e=>range(e.startTime+e.offset,e.startTime+e.offset+e.duration);
                const targetTileVariant=variant==='repaint'?'grouped':variant;
                const targetTilePrefix=suite==='F'?'/road-variants/'+(variant==='filter-split'?'filter':variant)+'/':
                    groupedSuite&&variant!=='base'?`/road-variants/${targetTileVariant}/`:'/tiles/';
                const targetReplies=entries.filter(e=>e.entryType==='resource'&&
                    suite!=='A'&&p.targetTiles.some(k=>
                        new URL(e.name).pathname===targetTilePrefix+k+'.pbf'));
                const receive=entries.find(e=>e.entryType==='resource'&&new URL(e.name).pathname==='/data/roads.geojson');
                const json=entries.find(e=>e.name==='l8:json-ready');
                const index=entries.find(e=>e.name==='l8:index');
                const sender=row.server.find(e=>e.pathname==='/data/roads.geojson'&&e.status==='finished');
                if(variant==='geojson'&&(!receive?.responseEnd||!json||!index||!sender))throw new Error('GeoJSON stages missing');
                if(suite!=='A'&&(!roadBuckets.length||!targetReplies.length))
                    throw new Error('Target stage evidence missing');
                const painter=p.painterSpans.filter(([start,end])=>start>=p.arrival&&end<=p.at).map(([start,end])=>range(start,end));
                row.stages={serverDone:sender?sender.end-p.origin:null,
                    receiveDone:receive?receive.responseEnd+receive.offset:null,
                    jsonReady:json?json.startTime+json.offset:null,index:index?span(index):null,
                    sourceMetadata:p.tileEvents.find(e=>e.sourceId==='roads'&&e.type==='metadata')?.at??null,
                    firstRoadVisible:p.initial.roadFirstVisible??null,
                    firstRoadEvidence:p.initial.roadFirstVisibleEvidence??null,
                    roadVisible:suite!=='B'?p.initial.roadReady:null,
                    wholeReady:suite!=='B'?p.initial.firstReady.at:p.at-p.arrival,
                    buckets:roadBuckets.map(span),painter,
                    getTiles:entries.filter(e=>e.name.startsWith('l8:get-tile:')&&e.startTime+e.offset<=p.initial.roadReady).map(span),
                    targetReplies:targetReplies.filter(e=>e.responseEnd>0).map(e=>e.responseEnd+e.offset-p.arrival)};
                if(round===1)await page.screenshot({path:dir+'/'+name+'.png'});
                row.ok=true;
            }catch(error){row.error=String(error);row.ok=false;}
            finally{
                if(tracing)await saveTrace(cdp,dir+'/'+name+'.json.gz').catch(error=>{row.traceError=String(error);row.ok=false;});
                await context.close();
                rows.push(row);
                appendFileSync(dir+'/runs.jsonl',JSON.stringify(row)+'\n');
                console.log(suite,round,variant,row.ok?row.stages.wholeReady.toFixed(1):row.error??row.traceError);
            }
        }
    }
}finally{await browser.close();}
writeFileSync(dir+'/failures.json',JSON.stringify(rows.filter(r=>!r.ok),null,2));
if(rows.some(r=>!r.ok))process.exitCode=1;
