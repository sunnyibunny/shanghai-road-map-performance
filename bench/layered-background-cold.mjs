import {chromium} from 'playwright-core';
import {randomUUID} from 'node:crypto';
import {mkdirSync,readFileSync,appendFileSync,existsSync} from 'node:fs';
import {applyLayeredBackground} from './layered-background.mjs';
import {inspectRenderer,verifyRenderer} from './browser-evidence.mjs';

const [dir='results/layered-background-validation/cold', rounds='10', profile='wide']=process.argv.slice(2);
if(!Number.isInteger(+rounds)||+rounds<1||!['wide','normal'].includes(profile))throw new Error('Invalid cold batch');
mkdirSync(dir,{recursive:true});
const output=dir+'/runs.jsonl';
if(existsSync(output))throw new Error('Use a new batch directory');
const base=process.env.SHANGHAI_BASE??'http://127.0.0.1:4218';
const {routes,views}=JSON.parse(readFileSync('bench/task-scenes.json','utf8'));
const availableVariants=['original','layered','deferred','deferred-overlap','deferred-idle','deferred-cancel',
    'deferred-cancel-repeat'];
const variants=(process.env.SHANGHAI_LAYERED_VARIANTS?.split(',')??availableVariants);
const dragDelay=Number(process.env.SHANGHAI_LAYERED_DRAG_DELAY??80);
if(!Number.isFinite(dragDelay)||dragDelay<0)throw new Error('Invalid layered drag delay');
if(!variants.length||variants.some(variant=>!availableVariants.includes(variant)&&
    !['deferred-admin','deferred-cancel-short','deferred-cancel-gap','deferred-cancel-short-gap',
        'deferred-cancel-repeat-no-transition'].includes(variant)))
    throw new Error('Invalid SHANGHAI_LAYERED_VARIANTS');
const routesToTest=['dense','central'];
const viewport=profile==='wide'?{width:2250,height:1660}:{width:1280,height:800};
const dpr=profile==='wide'?2:1;
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH??
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    args:process.env.SHANGHAI_GPU_HIGH==='1'?['--force-high-performance-gpu']:[]});
const verify=(content,point)=>{
    const target=views[point];
    if(!content.roads||!content.labels.length||!target.required.every(k=>content.themes[k])||
        !(target.landmarks??[]).every(name=>content.labels.includes(name))||
        !(target.anchors??[]).every(anchor=>content.matched.includes(anchor))){
        throw new Error('Content check failed at '+point);
    }
};
async function firstDrag(page){
    await page.evaluate(()=>{
        const probe=window.initialDrag={active:true,frames:[],previous:null,start:performance.now(),end:null};
        function sample(at){
            if(!probe.active)return;
            if(probe.previous!==null)probe.frames.push(at-probe.previous);
            probe.previous=at;
            requestAnimationFrame(sample);
        }
        requestAnimationFrame(sample);
    });
    const point=await page.evaluate(()=>{
        const r=window.experiment.map.getCanvas().getBoundingClientRect();
        return {x:r.x+r.width*.65,y:r.y+r.height*.52};
    });
    await page.mouse.move(point.x,point.y);
    await page.mouse.down();
    await page.mouse.move(point.x-180,point.y+12,{steps:18});
    await page.mouse.up();
    await page.waitForTimeout(180);
    return page.evaluate(()=>{
        const p=window.initialDrag;p.active=false;p.end=performance.now();
        return {start:p.start,end:p.end,duration:p.end-p.start,frames:p.frames,
            camera:window.experiment.map.getCenter().toArray()};
    });
}
let failed=false;
try{
    for(let round=1;round<=+rounds;round++)for(const [direction,routeName] of routesToTest.entries()){
        const points=routes[routeName].slice(routeName==='dense'?0:1);
        for(let order=0;order<variants.length;order++){
            const variant=variants[(round-1+order+direction)%variants.length];
            const context=await browser.newContext({viewport,deviceScaleFactor:dpr});
            const page=await context.newPage();
            const run=randomUUID();
            const row={profile,dpr,viewport,route:routeName,variant,round,order,run,checkpoints:[]};
            const pageErrors=[];
            page.on('pageerror',error=>pageErrors.push(String(error)));
            try{
                const params=new URLSearchParams({context:'full',source:'mvt',style:'split',view:points[0],
                    resolution:variant==='balanced'?'balanced':'original',run});
                await page.goto(base+'/?'+params,{waitUntil:'domcontentloaded',timeout:45000});
                row.origin=await page.evaluate(()=>performance.timeOrigin);
                if(variant==='layered'){
                    await page.waitForFunction(()=>window.experiment?.map.getLayer('admin-land'),null,{timeout:45000});
                    row.backgroundSetupStart=await page.evaluate(()=>performance.now());
                    row.layered=await applyLayeredBackground(page,.5);
                }
                await page.waitForFunction(()=>window.fullMap?.state.firstReady||window.experiment?.errors.length,
                    null,{timeout:45000});
                const first=await page.evaluate(anchors=>{
                    const {state,inspect}=window.fullMap;
                    const {layeredBackground,resolution,errors}=window.experiment;
                    if(errors.length||!state.firstReady)throw new Error(errors.join(' | ')||'No first-frame validation');
                    return {content:inspect(true,anchors),earliestForeground:state.firstReady.at,
                        layeredAt:layeredBackground?.readyAt,buffer:resolution.size()};
                },views[points[0]].anchors);
                row.foregroundReady=first.earliestForeground;
                row.initialContent=first.content;
                verify(first.content,points[0]);
                row.checkpoints.push({point:points[0],content:first.content,readyAt:row.foregroundReady,
                    buffer:first.buffer});
                row.renderer=await inspectRenderer(page);
                verifyRenderer(row.renderer,'hardware');
                if(variant==='deferred'||variant==='deferred-admin'||variant==='deferred-overlap'||variant==='deferred-idle'||
                    variant.startsWith('deferred-cancel')){
                    if(variant==='deferred-idle'){
                        row.firstDrag=await firstDrag(page);
                        await page.waitForFunction(()=>!window.experiment.map.isMoving(),null,{timeout:10000});
                        await page.waitForTimeout(500);
                    }
                    row.backgroundSetupStart=await page.evaluate(()=>performance.now());
                    const cancelAware=variant.startsWith('deferred-cancel');
                    const noTransitions=variant.endsWith('-no-transition');
                    const setup=applyLayeredBackground(page,.5,{cancelOnMove:cancelAware,
                        adminOnly:variant==='deferred-admin',noTransitions});
                    if(variant==='deferred-overlap'||cancelAware){
                        await page.waitForTimeout(dragDelay);
                        row.firstDrag=await firstDrag(page);
                        row.backgroundSetup=await setup;
                        if(cancelAware){
                            row.cancelledAttempt=row.backgroundSetup;
                            row.cancelledAttempts=[row.backgroundSetup];
                            row.cancelledAttemptOverlapMs=Math.max(0,Math.min(row.firstDrag.end,
                                row.backgroundSetupStart+row.cancelledAttempt.attemptMs)-
                                Math.max(row.firstDrag.start,row.backgroundSetupStart));
                            if(!row.backgroundSetup.cancelled)throw new Error('Expected setup cancellation during drag');
                            await page.waitForFunction(()=>!window.experiment.map.isMoving(),null,{timeout:10000});
                            const quietStart=await page.evaluate(()=>performance.now());
                            const quietMs=variant.includes('-short')?200:500;
                            if(variant.endsWith('-gap')){
                                // Offer the same second input 350 ms into the first idle period.
                                // Only the shorter policy starts preparing before that input.
                                let earlySetup;
                                if(quietMs<350){
                                    await page.waitForTimeout(quietMs);
                                    row.retryStart=await page.evaluate(()=>performance.now());
                                    earlySetup=applyLayeredBackground(page,.5,{cancelOnMove:true});
                                }
                                await page.waitForTimeout(350-(earlySetup?quietMs:0));
                                row.secondDrag=await firstDrag(page);
                                if(earlySetup){
                                    const earlyAttempt=await earlySetup;
                                    if(!earlyAttempt.cancelled)throw new Error('Second drag missed early preparation');
                                    row.cancelledAttempts.push(earlyAttempt);
                                    row.secondCancelledAttemptOverlapMs=Math.max(0,Math.min(row.secondDrag.end,
                                        row.retryStart+earlyAttempt.attemptMs)-row.secondDrag.start);
                                }
                                await page.waitForFunction(()=>!window.experiment.map.isMoving(),null,{timeout:10000});
                            }
                            await page.waitForTimeout(quietMs);
                            row.retryQuietMs=await page.evaluate(()=>performance.now())-quietStart;
                            if(variant.startsWith('deferred-cancel-repeat')){
                                row.retryStart=await page.evaluate(()=>performance.now());
                                const secondSetup=applyLayeredBackground(page,.5,{cancelOnMove:true,noTransitions});
                                await page.waitForTimeout(dragDelay);
                                row.secondDrag=await firstDrag(page);
                                const secondAttempt=await secondSetup;
                                if(!secondAttempt.cancelled)throw new Error('Expected retry setup cancellation during second drag');
                                row.cancelledAttempts.push(secondAttempt);
                                row.secondCancelledAttemptOverlapMs=Math.max(0,Math.min(row.secondDrag.end,
                                    row.retryStart+secondAttempt.attemptMs)-
                                    Math.max(row.secondDrag.start,row.retryStart));
                                await page.waitForFunction(()=>!window.experiment.map.isMoving(),null,{timeout:10000});
                                const secondQuietStart=await page.evaluate(()=>performance.now());
                                await page.waitForTimeout(500);
                                row.secondRetryQuietMs=await page.evaluate(()=>performance.now())-secondQuietStart;
                            }
                            row.finalRetryStart=await page.evaluate(()=>performance.now());
                            row.backgroundSetup=await applyLayeredBackground(page,.5,{cancelOnMove:cancelAware,noTransitions});
                            if(row.backgroundSetup.cancelled)throw new Error('Retry canceled while map was idle');
                        }
                    }else row.backgroundSetup=await setup;
                    row.backgroundReady=await page.evaluate(()=>window.experiment.layeredBackground.readyAt);
                    row.firstDrag??=await firstDrag(page);
                    row.backgroundPhases=await page.evaluate(()=>window.experiment.layeredBackground.phases);
                    row.backgroundSetupOverlapMs=Math.max(0,Math.min(row.firstDrag.end,row.backgroundReady)-
                        Math.max(row.firstDrag.start,row.backgroundSetupStart));
                    if(cancelAware)row.backgroundSetupOverlapMs=row.cancelledAttempts.reduce((sum,attempt,index)=>
                        sum+(index===0?row.cancelledAttemptOverlapMs:(row.secondCancelledAttemptOverlapMs??0)),0);
                    const post=await page.evaluate(anchors=>window.fullMap.inspect(true,anchors),views[points[0]].anchors);
                    verify(post,points[0]);
                    row.deferredContent=post;
                }else{
                    row.firstDrag=await firstDrag(page);
                    if(variant==='original'&&process.env.SHANGHAI_REPEAT_DRAG==='1'){
                        await page.waitForFunction(()=>!window.experiment.map.isMoving(),null,{timeout:10000});
                        await page.waitForTimeout(580);
                        row.secondDrag=await firstDrag(page);
                    }
                    row.backgroundReady=first.layeredAt??null;
                    row.backgroundSetupOverlapMs=0;
                }
                row.firstReady=row.foregroundReady;
                row.enhancedReady=Math.max(row.foregroundReady,row.backgroundReady??0);
                row.backgroundSetupMs=row.backgroundReady===null?0:row.backgroundReady-(row.backgroundSetupStart??row.foregroundReady);
                row.firstDrag.thresholdMs=20.875;
                row.firstDrag.frameP95=row.firstDrag.frames.toSorted((a,b)=>a-b)[Math.floor((row.firstDrag.frames.length-1)*.95)];
                row.firstDrag.slowFraction=row.firstDrag.frames.filter(ms=>ms>20.875).length/row.firstDrag.frames.length;
                if(row.secondDrag){
                    row.secondDrag.thresholdMs=20.875;
                    row.secondDrag.frameP95=row.secondDrag.frames.toSorted((a,b)=>a-b)[Math.floor((row.secondDrag.frames.length-1)*.95)];
                    row.secondDrag.slowFraction=row.secondDrag.frames.filter(ms=>ms>20.875).length/row.secondDrag.frames.length;
                }
                for(const point of points.slice(1)){
                    const checkpoint=await page.evaluate(target=>new Promise((resolve,reject)=>{
                        const timer=setTimeout(()=>reject(new Error('Checkpoint timed out')),25000);
                        async function capture(){
                            const {animate,layeredBackground}=window.experiment;
                            const motion=await animate([target]);
                            if(layeredBackground&&(!layeredBackground.background.loaded()||
                                !layeredBackground.background.areTilesLoaded()))await layeredBackground.settle();
                            return {motion,readyAt:performance.now(),content:window.fullMap.inspect(true,target.anchors)};
                        }
                        capture().then(resolve,reject).finally(()=>clearTimeout(timer));
                    }),views[point]);
                    verify(checkpoint.content,point);
                    row.checkpoints.push({point,...checkpoint});
                }
                const faults=await page.evaluate(()=>[...window.experiment.errors,
                    ...(window.experiment.layeredBackground?.faults??[])]);
                if(faults.length||pageErrors.length)throw new Error([...faults,...pageErrors].join(' | '));
                row.ok=true;
            }catch(error){
                row.ok=false;
                row.error=String(error);
            }finally{
                try{
                    const response=await fetch(base+'/bench-network?'+new URLSearchParams({run}),
                        {signal:AbortSignal.timeout(6000)});
                    if(!response.ok)throw new Error('Server timings unavailable');
                    row.requests=await response.json();
                    if(row.ok&&!row.requests.some(r=>r.pathname.startsWith('/basemap/')))
                        throw new Error('Basemap requests missing');
                }catch(error){
                    row.ok=false;
                    row.error=[row.error,String(error)].filter(Boolean).join(' | ');
                }
                await context.close();
                appendFileSync(output,JSON.stringify(row)+'\n');
                failed||=!row.ok;
                console.log(profile,round,routeName,variant,row.ok?row.firstReady.toFixed(1)+' ms':row.error);
            }
        }
    }
}finally{
    await browser.close();
}
if(failed)process.exitCode=1;
