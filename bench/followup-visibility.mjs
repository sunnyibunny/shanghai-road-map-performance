import {chromium} from 'playwright-core';
import {randomUUID} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {inspectRenderer,verifyRenderer} from './browser-evidence.mjs';

const [dir]=process.argv.slice(2);
mkdirSync(dir,{recursive:false});
const origin=process.env.SHANGHAI_BASE??'http://127.0.0.1:4173';
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH??
    'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
const thresholds=new Map(JSON.parse(readFileSync('web/roads.json'))
    .flatMap(g=>Object.keys(g.widths).map(k=>[k,g.minzoom])));
const sites={center:[121.4921,31.2404],outer:[121.9294,30.8954]};
const levels=[8,9,9.99,10,11,11.99,12,13,14,16];
const rows=[];
try {
    for(const tiles of ['base','filter','simplify','combined']){
        for(const [site,center] of Object.entries(sites)){
            const run=randomUUID();
            const page=await browser.newPage({viewport:{width:1280,height:800}});
            try {
                const query=new URLSearchParams({context:'full',source:'mvt',style:'split',tiles,run});
                await page.goto(origin+'/?'+query);
                await page.waitForFunction(()=>window.fullMap?.state.firstReady);
                const renderer=await inspectRenderer(page);
                verifyRenderer(renderer,'hardware');
                const roads=[];
                for(const zoom of levels){
                    const raw=await page.evaluate(({center,zoom})=>new Promise((resolve,reject)=>{
                        const map=window.experiment.map;
                        const start=Date.now();
                        const timeout=setTimeout(()=>reject(new Error('Idle timeout')),25000);
                        map.once('idle',()=>{
                            clearTimeout(timeout);
                            const content=window.fullMap.inspect(true);
                            const sourceIds=[...new Set(map.queryRenderedFeatures().map(f=>f.source))]
                                .filter(key=>key.startsWith('roads'));
                            resolve({start,end:Date.now(),ids:content.roadIds,categories:content.categories,sourceIds,
                                errors:window.experiment.errors});
                        });
                        map.jumpTo({center,zoom});
                        map.triggerRepaint();
                    }),{center,zoom});
                    const network=await fetch(origin+'/bench-network?run='+run).then(r=>r.json());
                    roads.push(...network.filter(r=>r.category==='roads'&&r.status==='finished'&&r.requestStart<=raw.end));
                    const zooms=entries=>[...new Set(entries.map(r=>Number(r.pathname.split('/').at(-3))))].sort((a,b)=>a-b);
                    const tileZooms=zooms(roads.filter(r=>r.requestStart>=raw.start));
                    const requestedZooms=zooms(roads);
                    const correctSource=['filter','combined'].includes(tiles)&&zoom<10?'roads-lower':'roads';
                    const baseline=rows.find(r=>r.tiles==='base'&&r.site===site&&r.zoom===zoom);
                    const set=new Set(raw.ids);
                    const baselineSet=new Set(baseline?.ids??raw.ids);
                    const lost=[...baselineSet].filter(id=>!set.has(id));
                    const added=[...set].filter(id=>!baselineSet.has(id));
                    const tolerance=['simplify','combined'].includes(tiles)&&zoom<12?.005:0;
                    const passed=raw.ids.length>0&&!raw.errors.length&&raw.sourceIds.join()===correctSource&&
                        requestedZooms.includes(Math.min(Math.floor(zoom),14))&&
                        Object.keys(raw.categories).every(k=>thresholds.get(k)<=zoom)&&
                        Object.keys(raw.categories).sort().join()===Object.keys(baseline?.categories??raw.categories).sort().join()&&
                        (lost.length+added.length)/baselineSet.size<=tolerance;
                    const name=`${tiles}-${site}-${zoom}.png`;
                    if([8,9.99,10,11.99,12,14,16].includes(zoom))await page.screenshot({path:dir+'/'+name});
                    rows.push({tiles,site,zoom,renderer:renderer.renderer,...raw,tileZooms,requestedZooms,
                        roadRequests:network.filter(r=>r.category==='roads'),lost,added,passed});
                }
            } catch(error) {
                rows.push({tiles,site,passed:false,error:String(error)});
            } finally {
                await page.close();
                writeFileSync(dir+'/visibility.json',JSON.stringify(rows));
            }
        }
    }
} finally {
    await browser.close();
}
console.log('Visibility:',rows.filter(r=>r.passed).length,'/',rows.length);
if(rows.length!==80||rows.some(r=>!r.passed))process.exitCode=1;
