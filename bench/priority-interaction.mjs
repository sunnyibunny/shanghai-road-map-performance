import {chromium} from 'playwright-core';
import {existsSync,mkdirSync,readFileSync,appendFileSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {inspectRenderer,verifyRenderer,saveTrace} from './browser-evidence.mjs';
import {applyExperimentalFills,applyTrimmedFills,warmRoute} from './experimental-fills.mjs';

const [dir,suite,rounds='5',route='dense']=process.argv.slice(2);
if(!dir||!['frames','trace','fill-screen','fill-raster','fill-trim','halo-screen','halo-combined','fill-antialias','cache'].includes(suite)||!['dense','central'].includes(route)||
    !Number.isInteger(+rounds)||+rounds<1)
    throw new Error('Usage: node bench/priority-interaction.mjs new-directory frames|trace|fill-screen|fill-raster|fill-trim|halo-screen|halo-combined|cache [rounds] [dense|central]');
const tasks=JSON.parse(readFileSync('bench/task-scenes.json'));
const cache=suite==='cache';
const trace=suite==='trace';
const fillScreen=suite==='fill-screen';
const fillRaster=suite==='fill-raster';
const fillTrim=suite==='fill-trim';
const haloScreen=suite==='halo-screen';
const haloCombined=suite==='halo-combined';
const fillAntialias=suite==='fill-antialias';
const keys=cache?(process.env.SHANGHAI_CACHE_VIEWS?.split(',')??['square','lingang','jiading','square']):
    tasks.routes[route].slice(route==='central'?1:0);
if(keys.length<2||keys.some(key=>!Object.hasOwn(tasks.views,key)))throw new Error('Invalid route views');
const cacheSweep=cache&&process.env.SHANGHAI_CACHE_SWEEP==='1';
const cacheZooms=cacheSweep?(process.env.SHANGHAI_CACHE_ZOOMS?.split(',').map(Number)??[11.25,12.5]):[];
if(cacheZooms.some(zoom=>!Number.isFinite(zoom)||zoom<0||zoom>24))throw new Error('Invalid cache zoom sweep');
const stopsToVisit=keys.flatMap((key,index)=>{
    const target=tasks.views[key];
    const stop={key,target};
    if(!cacheSweep||index===0||index===keys.length-1)return [stop];
    return [...cacheZooms.map(zoom=>({key:key+'-z'+zoom,target:{center:target.center,zoom,required:[]}})),stop];
});
const viewport=cache?JSON.parse(readFileSync('bench/scenes.json')).viewport:{width:2250,height:1660};
const dpr=cache?1:2;
const cachePolicy=cache&&process.env.SHANGHAI_CACHE_POLICY==='1';
const variants=cache?(cachePolicy?(process.env.SHANGHAI_CACHE_VARIANTS?.split(',')??
    ['default','reuse-priority','reuse-priority-byte-aware','reuse-priority-repeat']):
    (process.env.SHANGHAI_CACHE_VARIANTS?.split(',')??['small','default','large'])):
    fillScreen?['warm','no-fills']:fillRaster?['warm','raster']:
    fillTrim?['warm','trim-water','trim-both']:haloScreen?['warm','no-halos']:
    haloCombined?['warm','halo-two-pass','halo-combined']:fillAntialias?
        ['warm','no-fill-aa','no-admin-aa','no-watergreen-aa']:['first','warm'];
const levels={small:1,large:10,large150:12.5,xlarge:15};
const cacheFactorial={
    filter120:{style:'merged',tiles:'filter',levels:10},
    filter150:{style:'merged',tiles:'filter',levels:12.5},
    grouped120:{style:'merged',tiles:'grouped',levels:10},
    grouped150:{style:'merged',tiles:'grouped',levels:12.5},
    groupedFilter120:{style:'merged',tiles:'grouped-filter',levels:10},
    groupedFilter150:{style:'merged',tiles:'grouped-filter',levels:12.5}
};
const cacheLevelOverride=process.env.SHANGHAI_CACHE_LEVELS===undefined?undefined:Number(process.env.SHANGHAI_CACHE_LEVELS);
if(cacheLevelOverride!==undefined&&(!Number.isFinite(cacheLevelOverride)||cacheLevelOverride<=0||cacheLevelOverride>24))
    throw new Error('Invalid SHANGHAI_CACHE_LEVELS');
const base=process.env.SHANGHAI_BASE??'http://127.0.0.1:4173';
if(existsSync(dir+'/runs.jsonl'))throw new Error('Use a new results directory: '+dir);
mkdirSync(dir,{recursive:true});
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH??
    'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
const runCommand=promisify(execFile);
const browserCdp=cache?await browser.newBrowserCDPSession():null;
async function chromeProcessMemory(){
    const {processInfo}=await browserCdp.send('SystemInfo.getProcessInfo');
    const pids=processInfo.map(item=>item.id);
    const script=`$ids=@(${pids.join(',')})
$items=@(Get-CimInstance -ClassName Win32_Process | Where-Object {$ids -contains [int]$_.ProcessId} |
    ForEach-Object {[pscustomobject]@{pid=[int]$_.ProcessId;workingBytes=[int64]$_.WorkingSetSize;privateBytes=[int64]$_.PrivatePageCount}})
ConvertTo-Json -InputObject $items -Depth 3 -Compress`;
    const {stdout}=await runCommand('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],
        {windowsHide:true,timeout:20000});
    const samples=JSON.parse(stdout);
    const byPid=new Map(samples.map(item=>[item.pid,item]));
    return {at:new Date().toISOString(),processes:processInfo.map(item=>({type:item.type,pid:item.id,
        ...(byPid.get(item.id)??{})})),totalWorkingMiB:samples.reduce((sum,item)=>sum+item.workingBytes,0)/2**20,
        totalPrivateMiB:samples.reduce((sum,item)=>sum+item.privateBytes,0)/2**20};
}
async function chromeProcessMemoryPeak(sampleCount=32){
    const {processInfo}=await browserCdp.send('SystemInfo.getProcessInfo');
    const pids=processInfo.map(item=>item.id);
    const script=`$ids=@(${pids.join(',')})
$samples=@(foreach($i in 1..${sampleCount}){
    $items=@(Get-CimInstance -ClassName Win32_Process | Where-Object {$ids -contains [int]$_.ProcessId} |
        ForEach-Object {[pscustomobject]@{pid=[int]$_.ProcessId;workingBytes=[int64]$_.WorkingSetSize;privateBytes=[int64]$_.PrivatePageCount}})
    [pscustomobject]@{at=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds();items=$items}
    Start-Sleep -Milliseconds 250
})
ConvertTo-Json -InputObject $samples -Depth 4 -Compress`;
    const {stdout}=await runCommand('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],
        {windowsHide:true,timeout:20000,maxBuffer:8*1024*1024});
    const samples=JSON.parse(stdout).map(sample=>({...sample,items:Array.isArray(sample.items)?sample.items:
        sample.items?[sample.items]:[]}));
    const totals=samples.map(sample=>({workingBytes:sample.items.reduce((sum,item)=>sum+item.workingBytes,0),
        privateBytes:sample.items.reduce((sum,item)=>sum+item.privateBytes,0)}));
    return {sampleCount:samples.length,intervalMs:250,processTypes:processInfo.map(item=>item.type),
        peakWorkingMiB:Math.max(...totals.map(item=>item.workingBytes))/2**20,
        peakPrivateMiB:Math.max(...totals.map(item=>item.privateBytes))/2**20,
        finalWorkingMiB:totals.at(-1).workingBytes/2**20,finalPrivateMiB:totals.at(-1).privateBytes/2**20};
}
writeFileSync(dir+'/config.json',JSON.stringify({suite,rounds:+rounds,route,keys,viewport,dpr,
    ...(cacheSweep&&{cacheSweep,cacheZooms,stopsToVisit}),...(cachePolicy&&{cachePolicy,cacheLevelOverride,variants}),
    browser:browser.version(),levels,worker:cache||trace?'instrumented':'production'},null,2));
let failures=0;
try{
    for(let round=1;round<=+rounds;round++)for(let order=0;order<variants.length;order++){
        const variant=variants[(round-1+order)%variants.length];
        const run=randomUUID();
        const context=await browser.newContext({viewport,deviceScaleFactor:dpr});
        const page=await context.newPage();
        const row={variant,round,order,run,ok:false,...(cacheFactorial[variant]&&{
            cacheStyle:cacheFactorial[variant].style,tileStrategy:cacheFactorial[variant].tiles,
            tileCacheLevels:cacheLevelOverride??cacheFactorial[variant].levels})};
        const cdp=await context.newCDPSession(page);
        let tracing=false;
        try{
            const query=new URLSearchParams({context:'full',source:'mvt',
                style:cacheFactorial[variant]?.style??'split',tiles:cacheFactorial[variant]?.tiles??'filter',
                view:keys[0],fontExperiment:'staged',run,traceTileEvents:'1',l8:cache||trace?'worker':'main',
                ...(variant.startsWith('halo-')&&{haloProbe:'1',haloMode:variant.slice('halo-'.length)}),
                ...(cache&&(cacheLevelOverride??cacheFactorial[variant]?.levels??levels[variant])!==undefined&&
                    {tileCacheLevels:cacheLevelOverride??cacheFactorial[variant]?.levels??levels[variant]})});
            await page.goto(base+'/?'+query,{waitUntil:'domcontentloaded'});
            await page.waitForFunction(()=>window.fullMap?.state.firstReady,null,{timeout:45000});
            if(variant.startsWith('halo-')&&!await page.evaluate(()=>!!document.querySelector('script[src*="haloProbe=1"]')))
                throw new Error('Experimental halo bundle was not selected');
            row.renderer=await inspectRenderer(page);
            verifyRenderer(row.renderer,'hardware');
            if(!row.renderer.renderer.includes('Iris(R) Xe'))throw new Error('Expected Iris Xe');
            if(cacheFactorial[variant]){
                row.roadSourceLayers=await page.evaluate(()=>window.experiment.map.getStyle().layers
                    .filter(layer=>layer.source==='roads').map(layer=>layer['source-layer']));
                if(cacheFactorial[variant].tiles.startsWith('grouped')&&
                    row.roadSourceLayers.some(layer=>!['local','collector','arterial','expressway'].includes(layer)))
                    throw new Error('Grouped MVT source-layer routing was not applied');
                if(cacheFactorial[variant].tiles==='filter'&&row.roadSourceLayers.some(layer=>layer!=='roads'))
                    throw new Error('Filtered MVT source-layer routing was not applied');
            }
            if(cachePolicy)await page.evaluate(({policy})=>{
                const {map}=window.experiment;
                const cache=map.style.tileManagers.roads._outOfViewCache;
                const reuseCount=new WeakMap();
                const evidence=window.cachePolicyEvidence={capacityEvictions:0,protectedEvictions:0,
                    reuseHits:0,evictedRawBytes:0};
                const add=cache.add;
                const getAndRemove=cache.getAndRemove;
                const removeByKey=cache._getAndRemoveByKey;
                let inserting=false;
                cache.getAndRemove=function(...args){
                    const tile=getAndRemove.apply(this,args);
                    if(tile){
                        reuseCount.set(tile,(reuseCount.get(tile)??0)+1);
                        evidence.reuseHits++;
                    }
                    return tile;
                };
                cache.add=function(...args){
                    inserting=true;
                    try{return add.apply(this,args);}
                    finally{inserting=false;}
                };
                cache._getAndRemoveByKey=function(key){
                    if(inserting&&this.order.length>this.max){
                        evidence.capacityEvictions++;
                        const candidate=this.getByKey(key);
                        const candidateReuseCount=candidate?(reuseCount.get(candidate)??0):0;
                        const shouldProtect=policy==='byte-aware'||policy==='reuse'||policy==='repeat'? 
                            (policy==='repeat'?candidateReuseCount>=2:candidateReuseCount>0):false;
                        if(shouldProtect){
                            // Keep a previously reused tile if an older half of the cache
                            // still contains a tile that has only been seen once.
                            const limit=Math.floor(this.max/2);
                            let selected=null;
                            for(let i=1;i<limit;i++){
                                const other=this.order[i];
                                const otherTile=this.getByKey(other);
                                const otherReuseCount=otherTile?(reuseCount.get(otherTile)??0):0;
                                if(policy==='repeat'?otherReuseCount>=2:otherReuseCount>0)continue;
                                const bytes=otherTile?.latestRawTileData?.byteLength??0;
                                if(!selected||policy==='byte-aware'&&bytes>selected.bytes)
                                    selected={key:other,bytes};
                                if(policy!=='byte-aware')break;
                            }
                            if(selected){
                                key=selected.key;
                                evidence.protectedEvictions++;
                                evidence.evictedRawBytes+=selected.bytes;
                            }
                        }
                    }
                    return removeByKey.call(this,key);
                };
            },{policy:variant==='reuse-priority-byte-aware'?'byte-aware':
                variant==='reuse-priority'?'reuse':variant==='reuse-priority-repeat'?'repeat':'default'});
            const processPeakPromise=cache&&process.env.SHANGHAI_CACHE_PROCESS_PEAK==='1'?
                chromeProcessMemoryPeak():null;
            if(variant==='no-fills'||variant==='raster')await applyExperimentalFills(page,{
                url:variant==='raster'?base+'/experimental-fills/{z}/{x}/{y}.png?context=full&run='+run:null,
                z:route==='dense'?13:14});
            if(variant.startsWith('trim-'))
                await applyTrimmedFills(page,base+'/experimental-trim/{z}/{x}/{y}.pbf?context=full&run='+run,variant);
            if(variant==='no-halos')await page.evaluate(async ()=>{
                const {map}=window.experiment;
                for(const id of ['town-name','local-name','facility-name','river-name'])
                    map.setPaintProperty(id,'text-halo-width',0);
                await new Promise(resolve=>{map.once('idle',resolve);map.triggerRepaint();});
            });
            if(variant.startsWith('no-')&&variant.endsWith('-aa'))await page.evaluate(async variant=>{
                const {map}=window.experiment;
                const groups={
                    'no-fill-aa':['admin-land','open-water','local-water','parks','local-green'],
                    'no-admin-aa':['admin-land'],
                    'no-watergreen-aa':['open-water','local-water','parks','local-green']
                };
                for(const id of groups[variant])map.setPaintProperty(id,'fill-antialias',false);
                await new Promise(resolve=>{map.once('idle',resolve);map.triggerRepaint();});
            },variant);
            if(variant==='warm'||fillScreen||fillRaster||fillTrim||haloScreen||haloCombined||fillAntialias)
                await warmRoute(page,tasks.views[keys[0]],keys.slice(1).map(key=>tasks.views[key]));
            if(trace){
                await cdp.send('Tracing.start',{transferMode:'ReturnAsStream',
                    categories:'devtools.timeline,toplevel,loading,gpu,cc,viz,benchmark,blink.user_timing'});
                tracing=true;
            }
            const stops=[];
            for(const [index,{key,target}] of stopsToVisit.entries()){
                if(!cache&&!index)continue;
                const stop=await page.evaluate(async ({key,target,index,cache,cachePolicy,removeFills})=>{
                    const {map,animate,tileEvents,painterSpans,errors}=window.experiment;
                    const start=performance.now();
                    const label='priority:'+index+':'+key;
                    if(!cache)performance.mark(label+':start');
                    let motion;
                    if(index){
                        if(cache)await new Promise((resolve,reject)=>{
                            const timeout=setTimeout(()=>reject(new Error('Target idle timeout')),30000);
                            map.once('idle',()=>{clearTimeout(timeout);resolve();});
                            map.jumpTo(target);
                            map.triggerRepaint();
                        });
                        else motion=await animate([target]);
                    }
                    const at=performance.now();
                    if(!cache)performance.mark(label+':end');
                    const content=window.fullMap.inspect(true,target.anchors);
                    if(errors.length||!content.roads||!content.labels.length||
                        (!removeFills&&!target.required.every(theme=>content.themes[theme]))||
                        !(target.landmarks??[]).every(name=>content.labels.includes(name))||
                        (!removeFills&&!(target.anchors??[]).every(anchor=>content.matched.includes(anchor))))
                        throw new Error('Content verification failed at '+key+': '+errors.join());
                    const caches=cache?Object.fromEntries(Object.entries(map.style.tileManagers).map(([id,manager])=>{
                        const {data,max,order}=manager._outOfViewCache;
                        const rawBytes=cache?Object.values(data).flat().reduce((sum,{value})=>
                            sum+(value.latestRawTileData?.byteLength??0),0):null;
                        return [id,{max,retained:order.length,...(cache&&{rawBytes})}];
                    })):undefined;
                    const gl=map.painter.context.gl;
                    return {key,start,at,origin:performance.timeOrigin,motion,content,caches,
                        buffer:[gl.drawingBufferWidth,gl.drawingBufferHeight],
                        tiles:tileEvents.filter(event=>event.at>=start&&event.at<=at),
                        painter:painterSpans.filter(([begin,end])=>begin>=start&&end<=at)};
                },{key,target,index,cache,cachePolicy,removeFills:variant==='no-fills'});
                if(cache)stop.heap=await cdp.send('Runtime.getHeapUsage');
                stops.push(stop);
            }
            row.stops=stops;
            if(cachePolicy)row.cachePolicy=await page.evaluate(()=>window.cachePolicyEvidence);
            if(cache||trace)row.workers=await Promise.all(page.workers().map(worker=>worker.evaluate(()=>{
                return {origin:performance.timeOrigin,entries:performance.getEntriesByType('measure')
                    .filter(entry=>entry.name.startsWith('l8:buckets:')).map(entry=>entry.toJSON())};
            })));
            if((cache||trace)&&!row.workers.some(worker=>worker.entries.length))
                throw new Error('Missing Worker spans');
            if(cache)row.processMemory=await chromeProcessMemory();
            if(processPeakPromise)row.processMemoryPeak=await processPeakPromise;
            const requests=await fetch(base+'/bench-network?run='+run).then(r=>r.json());
            if(cache||trace||fillRaster||fillTrim)row.requests=requests;
            if(cache&&round===1)await page.screenshot({path:dir+'/'+variant+'-return.png'});
            if((fillRaster||fillTrim||haloCombined||fillAntialias)&&round===1){
                await page.screenshot({path:dir+'/'+variant+'-final.png'});
                const [a,b]=keys.slice(0,2).map(key=>tasks.views[key]);
                await page.evaluate(({center,zoom})=>new Promise(resolve=>{
                    const {map}=window.experiment;
                    map.once('idle',resolve);
                    map.jumpTo({center,zoom});
                    map.triggerRepaint();
                }),{center:a.center.map((coordinate,i)=>(coordinate+b.center[i])/2),zoom:(a.zoom+b.zoom)/2});
                await page.screenshot({path:dir+'/'+variant+'-mid-zoom.png'});
            }
            row.ok=true;
        }catch(error){
            row.error=String(error);
        }finally{
            if(tracing)await saveTrace(cdp,dir+'/'+round+'-'+variant+'.json.gz').catch(error=>{
                row.traceError=String(error);
                row.ok=false;
            });
            await context.close();
            if(!row.ok)failures++;
            appendFileSync(dir+'/runs.jsonl',JSON.stringify(row)+'\n');
            console.log(round,variant,row.ok?'ok':row.error??row.traceError);
        }
    }
}finally{await browser.close();}
if(failures)process.exitCode=1;
