import {chromium} from 'playwright-core';
import {existsSync,mkdirSync,readFileSync,appendFileSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {inspectRenderer,verifyRenderer} from './browser-evidence.mjs';

const [dir,route='central',rounds='5',network='limited',suite='fonts',pause='0']=process.argv.slice(2);
const tasks=JSON.parse(readFileSync('bench/task-scenes.json'));
if(!dir||!['central','outer','offroute'].includes(route)||!Number.isInteger(+rounds)||+rounds<1||
    !['loopback','limited'].includes(network)||!['fonts','schedule'].includes(suite)||
    !Number.isInteger(+pause)||+pause<0)
    throw new Error('Usage: node bench/font-experiment.mjs new-directory central|outer|offroute rounds limited|loopback [fonts|schedule] [overview pause ms]');
if(existsSync(dir+'/runs.jsonl'))throw new Error('Use a new results directory: '+dir);
mkdirSync(dir,{recursive:true});
const server=process.env.SHANGHAI_BASE??'http://127.0.0.1:4173';
const viewport=JSON.parse(readFileSync('bench/scenes.json')).viewport;
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH??
    'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
const rows=[];
const variants=suite==='schedule'?['staged','demand']:['original','subset','staged'];
writeFileSync(dir+'/config.json',JSON.stringify({route,rounds:+rounds,network,suite,pause:+pause,viewport,browser:browser.version(),
    limit:network==='limited'?{latency:80,downloadThroughput:2500000,uploadThroughput:500000}:null,
    fontManifest:JSON.parse(readFileSync('generated/fonts/manifest.json'))},null,2));
try{
    for(let round=1;round<=+rounds;round++)for(let i=0;i<variants.length;i++){
        const variant=variants[(i+round-1)%variants.length];
        const run=randomUUID();
        const row={variant,round,route,network};
        const page=await browser.newPage({viewport});
        try{
            if(network==='limited'){
                const cdp=await page.context().newCDPSession(page);
                await cdp.send('Network.enable');
                await cdp.send('Network.emulateNetworkConditions',{offline:false,latency:80,downloadThroughput:2500000,uploadThroughput:500000});
            }
            const scenes=tasks.routes[route];
            await page.goto(server+'/?'+new URLSearchParams({context:'full',source:'mvt',style:'split',
                tiles:'filter',view:scenes[0],fontExperiment:variant,traceTileEvents:'1',run}),{waitUntil:'domcontentloaded'});
            await page.waitForFunction(()=>window.fullMap?.state.firstReady||window.experiment?.errors.length,null,{timeout:45000});
            row.renderer=await inspectRenderer(page);
            verifyRenderer(row.renderer,'hardware');
            if(!row.renderer.renderer.includes('Iris(R) Xe'))throw new Error('Expected Iris Xe');
            row.stops=[];
            for(const [index,key] of scenes.entries()){
                const target=tasks.views[key];
                const stop=await page.evaluate(async ({target,index,detail,schedule})=>{
                    const {map,animate}=window.experiment;
                    const state=window.fullMap.state;
                    const checks=()=>window.fullMap.inspect(detail,target.anchors);
                    const acceptable=c=>c.roads&&target.required.every(k=>c.themes[k])&&
                        (target.landmarks??[]).every(k=>c.labels.includes(k))&&(target.anchors??[]).every(k=>c.matched.includes(k));
                    let motion,c;
                    if(index){
                        motion=await animate([target]);
                        await new Promise((resolve,reject)=>{
                            const end=setTimeout(()=>{map.off('idle',verify);reject(new Error('Target content timeout'));},25000);
                            function verify(){
                                if(window.experiment.errors.length){clearTimeout(end);map.off('idle',verify);reject(new Error(window.experiment.errors.join()));return;}
                                if((state.labelsComplete||(schedule&&target.zoom<11))&&acceptable(c=checks())){
                                    clearTimeout(end);map.off('idle',verify);resolve();
                                }
                            }
                            map.on('idle',verify);
                            verify();
                        });
                    }else c=checks();
                    if(!state.firstReady||!acceptable(c))throw new Error('Content verification failed');
                    return {at:index?performance.now():state.firstReady.at,wait:index?performance.now()-motion.motionEnd:null,
                        content:c,state:{...state},origin:performance.timeOrigin,motion:schedule?motion:undefined,
                        tileEvents:index&&!schedule?undefined:window.experiment.tileEvents.slice(),
                        fonts:performance.getEntriesByType('resource').filter(e=>e.name.includes('/fonts/')).map(e=>e.toJSON())};
                },{target,index,detail:round===1,schedule:suite==='schedule'});
                row.stops.push({key,...stop});
                if(!index&&+pause)await new Promise(resolve=>setTimeout(resolve,+pause));
            }
            if(suite==='schedule')row.workers=await Promise.all(page.workers().map(worker=>worker.evaluate(()=>{
                return {origin:performance.timeOrigin,entries:performance.getEntriesByType('resource')
                    .filter(entry=>entry.name.includes('.pbf')).map(entry=>entry.toJSON())};
            })));
            if(round===1)await page.screenshot({path:dir+'/'+variant+'-final.png'});
            row.requests=await fetch(server+'/bench-network?run='+run).then(r=>r.json());
            row.ok=true;
        }catch(error){row.ok=false;row.error=String(error);}
        finally{
            await page.context().close();
            rows.push(row);
            appendFileSync(dir+'/runs.jsonl',JSON.stringify(row)+'\n');
            console.log(round,variant,row.ok?row.stops[0].at.toFixed(1):row.error);
        }
    }
}finally{await browser.close();}
writeFileSync(dir+'/failures.json',JSON.stringify(rows.filter(r=>!r.ok),null,2));
if(rows.some(r=>!r.ok))process.exitCode=1;
