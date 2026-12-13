import {chromium} from 'playwright-core';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {saveTrace,inspectRenderer,verifyRenderer} from './browser-evidence.mjs';
const [label='b-startup-trace-r1']=process.argv.slice(2),dir=`results/b-external-comparison/${label}`;
if(existsSync(dir))throw Error(`Run label exists: ${dir}`);mkdirSync(dir,{recursive:true});
const base=process.env.SHANGHAI_BASE??'http://127.0.0.1:4173',chrome=process.env.CHROME_PATH??'C:/Program Files/Google/Chrome/Application/chrome.exe';
const browser=await chromium.launch({executablePath:chrome,headless:true}),rows=[];
const methods=['maplibre_prefab','mapbox_prefab'];
try{for(const method of methods){const run=randomUUID(),context=await browser.newContext({viewport:{width:1280,height:800},deviceScaleFactor:1}),page=await context.newPage(),cdp=await context.newCDPSession(page),row={method,run,status:'ok'};
 try{await cdp.send('Network.enable');await cdp.send('Network.setCacheDisabled',{cacheDisabled:true});
  await cdp.send('Tracing.start',{transferMode:'ReturnAsStream',categories:'devtools.timeline,disabled-by-default-devtools.timeline.frame,toplevel,blink.user_timing,loading,v8,gpu'});
  const url=method==='mapbox_prefab'?`${base}/mapbox-baseline?prefab=1&run=${run}`:`${base}/maplibre-v6-baseline?prefab=1&workers=2&run=${run}`;
  await page.goto(url,{waitUntil:'domcontentloaded',timeout:90000});
  await page.waitForFunction(name=>{const m=window[name]?.map;return m?.isStyleLoaded()&&m.loaded()&&m.queryRenderedFeatures().some(f=>f.source==='roads')},method==='mapbox_prefab'?'mapboxExperiment':'experiment',{timeout:90000});
  row.initial_idle_ms=method==='mapbox_prefab'?await page.evaluate(async()=>{const x=window.mapboxExperiment,e=x.events.find(v=>v.type==='idle');return e?.at??await new Promise(resolve=>x.map.once('idle',()=>resolve(performance.now()))) }):await page.evaluate(()=>window.experiment.events.filter(e=>e.type==='idle').at(-1)?.at);
  row.renderer=method==='mapbox_prefab'?await page.evaluate(()=>{const gl=mapboxExperiment.map.painter.context.gl,d=gl.getExtension('WEBGL_debug_renderer_info');return d&&gl.getParameter(d.UNMASKED_RENDERER_WEBGL)}):(await inspectRenderer(page)).renderer;
  verifyRenderer(method==='mapbox_prefab'?{renderer:row.renderer,context_lost:false}:await inspectRenderer(page),'hardware');
  await saveTrace(cdp,`${dir}/${method}.json.gz`);row.nav=await page.evaluate(()=>performance.getEntriesByType('navigation')[0].toJSON());
 }catch(error){row.status='failed';row.error=String(error);try{await saveTrace(cdp,`${dir}/${method}.json.gz`)}catch{}}
 try{row.network=await(await fetch(`${base}/bench-network?run=${run}`)).json()}catch{}rows.push(row);writeFileSync(`${dir}/runs.jsonl`,rows.map(x=>JSON.stringify(x)).join('\n')+'\n');await context.close();
}}finally{await browser.close()}
console.log(JSON.stringify({dir,rows:rows.map(({method,status,initial_idle_ms,renderer,error})=>({method,status,initial_idle_ms,renderer,error}))},null,2));
