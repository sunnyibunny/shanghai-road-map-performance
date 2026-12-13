import {chromium} from 'playwright-core';
import {appendFileSync,existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import os from 'node:os';
import {PNG} from 'pngjs';
import {inspectRenderer,verifyRenderer} from './browser-evidence.mjs';

const [roundsArg='1',label='leaflet-pilot']=process.argv.slice(2);
if(!/^[1-9]\d*$/.test(roundsArg)||!/^[\w-]+$/.test(label))
 throw new Error('Usage: node bench/leaflet-comparison.mjs <rounds> <new-label>');
const dir=`results/leaflet-comparison/${label}`;
if(existsSync(dir))throw new Error(`Use a new run label: ${dir}`);
mkdirSync(`${dir}/images`,{recursive:true});
const scenes=JSON.parse(readFileSync('bench/scenes.json'));
const base=process.env.SHANGHAI_BASE??'http://127.0.0.1:4173';
const chrome=process.env.CHROME_PATH??'C:/Program Files/Google/Chrome/Application/chrome.exe';
const browser=await chromium.launch({executablePath:chrome,headless:true});
const system=await (await browser.newBrowserCDPSession()).send('SystemInfo.getInfo');
writeFileSync(`${dir}/environment.json`,JSON.stringify({started_utc:new Date().toISOString(),browser:browser.version(),
 os:os.version(),cpu:os.cpus()[0].model,rounds:Number(roundsArg),viewport:scenes.viewport,scale:scenes.scale,
 methods:['MapLibre 5.19.0 hardware WebGL with GeoJSON','Leaflet 1.9.4 Canvas with same GeoJSON'],system},null,2));
const methods=['maplibre','leaflet'],schedules=[methods,['leaflet','maplibre']];
const percentile=(values,p)=>values.slice().sort((a,b)=>a-b)[Math.ceil(values.length*p)-1];
function diff(aPath,bPath){
 const a=PNG.sync.read(readFileSync(aPath)),b=PNG.sync.read(readFileSync(bPath));
 if(a.width!==b.width||a.height!==b.height)throw new Error('Screenshot dimensions differ');
 let changed=0,sumSquares=0,max=0;
 for(let i=0;i<a.data.length;i+=4){let pixelMax=0;
  for(let c=0;c<3;c++){const d=Math.abs(a.data[i+c]-b.data[i+c]);pixelMax=Math.max(pixelMax,d);sumSquares+=d*d;max=Math.max(max,d);}
  if(pixelMax>16)changed++;
 }
 return {pixels:a.width*a.height,changedOver16:changed,changedPercent:100*changed/(a.width*a.height),
  rgbRmse:Math.sqrt(sumSquares/(a.width*a.height*3)),maxChannelDifference:max};
}
try{
 for(let round=1;round<=Number(roundsArg);round++)for(const [order,method] of schedules[(round-1)%2].entries()){
  const run=randomUUID(),context=await browser.newContext({viewport:scenes.viewport,deviceScaleFactor:scenes.scale});
  const page=await context.newPage(),cdp=await context.newCDPSession(page),errors=[];
  page.on('pageerror',error=>errors.push(String(error)));
  await cdp.send('Network.enable');await cdp.send('Network.setCacheDisabled',{cacheDisabled:true});
  const row={round,order:order+1,method,status:'ok',started_utc:new Date().toISOString()};
  try{
   const url=method==='maplibre'?`${base}/?source=geojson&style=split&view=square&run=${run}`:
    `${base}/leaflet-baseline?view=square&run=${run}`;
   await page.goto(url,{waitUntil:'domcontentloaded',timeout:90000});
   if(method==='maplibre'){
    await page.waitForFunction(()=>{const map=window.experiment?.map;
     return map?.isStyleLoaded()&&map.loaded()&&map.queryRenderedFeatures().some(f=>f.source==='roads');},null,
     {timeout:90000});
    row.renderer=await inspectRenderer(page);verifyRenderer(row.renderer,'hardware');
    if(!row.renderer.renderer.includes('Iris(R) Xe'))throw new Error(`Unexpected renderer: ${row.renderer.renderer}`);
    const initial=await page.evaluate(()=>({ready:window.experiment.events.filter(e=>e.type==='idle').at(-1).at,
     camera:{center:window.experiment.map.getCenter().toArray(),zoom:window.experiment.map.getZoom()},
     bounds:window.experiment.map.getBounds().toArray()}));
    row.initial_ready_ms=initial.ready;row.initial_camera=initial.camera;row.initial_bounds=initial.bounds;
   }else{
    await page.waitForFunction(()=>window.leafletExperiment?.readyAt!=null,null,{timeout:120000});
    const initial=await page.evaluate(()=>({ready:window.leafletExperiment.readyAt,
     camera:{center:[window.leafletExperiment.map.getCenter().lng,window.leafletExperiment.map.getCenter().lat],
      zoom:window.leafletExperiment.map.getZoom()},
     bounds:window.leafletExperiment.map.getBounds().toBBoxString()}));
    row.initial_ready_ms=initial.ready;row.initial_camera=initial.camera;row.initial_bounds=initial.bounds;
    row.feature_count=await page.evaluate(()=>window.leafletExperiment.featureCount);
   }
   await page.addStyleTag({content:'.maplibregl-ctrl,.leaflet-control{display:none!important}'});
   row.time_origin_ms=await page.evaluate(()=>performance.timeOrigin);
   await page.locator('#map').screenshot({path:`${dir}/images/${round}-${method}-initial.png`,timeout:30000});
   const motion=method==='maplibre'?
    await page.evaluate(targets=>window.experiment.animate(targets),[scenes.cross]):
    await page.evaluate(target=>window.leafletExperiment.animate(target),scenes.cross);
   row.cross_ready_ms=motion.end-motion.motionEnd;row.frame_p95_ms=percentile(motion.frames,.95);
   row.frame_samples=motion.frames.length;
   row.final_camera=await page.evaluate(method=>method==='maplibre'?
    {center:window.experiment.map.getCenter().toArray(),zoom:window.experiment.map.getZoom()}:
    {center:[window.leafletExperiment.map.getCenter().lng,window.leafletExperiment.map.getCenter().lat],
     zoom:window.leafletExperiment.map.getZoom()},method);
   await page.locator('#map').screenshot({path:`${dir}/images/${round}-${method}-final.png`,timeout:30000});
  }catch(error){row.status='failed';row.error=String(error);}
  try{
   const response=await fetch(`${base}/bench-network?run=${run}`);row.network=await response.json();
   const roads=row.network.filter(item=>item.pathname==='/data/roads.geojson');
   row.road_requests=roads.length;
   row.road_bytes=roads.filter(item=>item.status==='finished')
    .reduce((sum,item)=>sum+item.payloadBytes+item.headerBytes,0);
   if(row.road_requests!==1||!row.road_bytes)throw new Error('Expected one complete GeoJSON transfer');
  }catch(error){row.status='failed';row.error=[row.error,String(error)].filter(Boolean).join(' | ');}
  appendFileSync(`${dir}/runs.jsonl`,JSON.stringify(row)+'\n');
  await context.close();console.log(round,method,row.status,row.initial_ready_ms?.toFixed(1),row.frame_p95_ms?.toFixed(1),
   row.road_bytes,row.error??'');
 }
}finally{await browser.close();}
const rows=readFileSync(`${dir}/runs.jsonl`,'utf8').trim().split(/\r?\n/).map(line=>JSON.parse(line));
const summary={rounds:Number(roundsArg),methods:{},paired:{},imageQuality:{}};
for(const method of methods){
 const group=rows.filter(row=>row.method===method&&row.status==='ok');summary.methods[method]={n:group.length,metrics:{}};
 for(const field of ['initial_ready_ms','cross_ready_ms','frame_p95_ms','frame_samples','road_bytes']){
  const values=group.map(row=>row[field]).filter(Number.isFinite);
  if(values.length)summary.methods[method].metrics[field]={median:percentile(values,.5),q1:percentile(values,.25),q3:percentile(values,.75)};
 }
}
for(const method of methods){summary.imageQuality[method]={};for(const stage of ['initial','final']){
 const values=[];
 for(let round=1;round<=Number(roundsArg);round++)try{
  values.push(diff(`${dir}/images/${round}-maplibre-${stage}.png`,`${dir}/images/${round}-${method}-${stage}.png`));
 }catch{}
 if(values.length)summary.imageQuality[method][stage]={n:values.length,
  changedPercentMedian:percentile(values.map(value=>value.changedPercent),.5),
  rgbRmseMedian:percentile(values.map(value=>value.rgbRmse),.5),
  maxChannelDifference:Math.max(...values.map(value=>value.maxChannelDifference))};
}}
for(const field of ['initial_ready_ms','cross_ready_ms','frame_p95_ms','road_bytes']){
 const values=Array.from({length:Number(roundsArg)},(_,i)=>{
  const a=rows.find(row=>row.round===i+1&&row.method==='maplibre'),b=rows.find(row=>row.round===i+1&&row.method==='leaflet');
  return a&&b&&Number.isFinite(a[field])&&Number.isFinite(b[field])?b[field]-a[field]:null;
 }).filter(Number.isFinite);
 if(values.length)summary.paired[field]={medianLeafletMinusMapLibre:percentile(values,.5),
  q1:percentile(values,.25),q3:percentile(values,.75)};
}
writeFileSync(`${dir}/summary.json`,JSON.stringify(summary,null,2)+'\n');
console.log('summary',JSON.stringify(summary));
