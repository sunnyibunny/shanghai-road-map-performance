import {chromium} from 'playwright-core';
import {appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import os from 'node:os';
import {softwareArgs} from './browser-evidence.mjs';

const [roundsArg='1', label='bbox-pilot'] = process.argv.slice(2);
if (!/^[1-9]\d*$/.test(roundsArg) || !/^[\w-]+$/.test(label))
    throw new Error('Usage: node bench/bbox-comparison.mjs <rounds> <new-label>');
const dir=`results/bbox-comparison/${label}`;
if(existsSync(dir))throw new Error(`Use a new run label: ${dir}`);
mkdirSync(dir,{recursive:true});
const scenes=JSON.parse(readFileSync('bench/scenes.json'));
const base=process.env.SHANGHAI_BASE??'http://127.0.0.1:4173';
const chrome=process.env.CHROME_PATH??'C:/Program Files/Google/Chrome/Application/chrome.exe';
const browser=await chromium.launch({executablePath:chrome,args:softwareArgs,headless:true});
writeFileSync(`${dir}/environment.json`,JSON.stringify({started_utc:new Date().toISOString(),browser:browser.version(),
    os:os.version(),cpu:os.cpus()[0].model,rounds:Number(roundsArg),viewport:scenes.viewport,scale:scenes.scale,
    methods:['geojson','bbox','mvt']},null,2));
const methods=['geojson','bbox','mvt'];
const schedules=[methods,['bbox','mvt','geojson'],['mvt','geojson','bbox']];
const percentile=(values,p)=>values.slice().sort((a,b)=>a-b)[Math.ceil(values.length*p)-1];
try{
 for(let round=1;round<=Number(roundsArg);round++){
  const roundRows=[];
  for(const [order,source] of schedules[(round-1)%schedules.length].entries()){
  const run=randomUUID(),context=await browser.newContext({viewport:scenes.viewport,deviceScaleFactor:scenes.scale});
  const page=await context.newPage(),cdp=await context.newCDPSession(page),errors=[];
  page.on('pageerror',e=>errors.push(String(e)));
  await cdp.send('Network.enable');await cdp.send('Network.setCacheDisabled',{cacheDisabled:true});
  const row={round,order:order+1,source,started_utc:new Date().toISOString(),status:'ok'};
  try{
   const origin=await page.goto(`${base}/?source=${source}&style=split&view=square&run=${run}`,{waitUntil:'domcontentloaded'});
   await page.waitForFunction(source=>window.experiment?.map.queryRenderedFeatures().some(f=>f.source==='roads')&&
    (source==='bbox'?window.experiment.bboxReadyAt!=null:window.experiment.events.some(e=>e.type==='idle')),
    source,{timeout:45000});
   const initial=await page.evaluate(()=>{
    const {map,events}=window.experiment;const ids=[...new Set(map.queryRenderedFeatures()
      .filter(f=>f.source==='roads').map(f=>f.id).filter(Number.isFinite))].sort((a,b)=>a-b);
    return {ids,bounds:map.getBounds().toArray(),idle:events.filter(e=>e.type==='idle').at(-1).at,
     timeOrigin:performance.timeOrigin};
   });
   row.time_origin_ms=initial.timeOrigin;
   row.initial_idle_ms=source==='bbox'?await page.evaluate(()=>window.experiment.bboxReadyAt):initial.idle;
   row.initial_roads=initial.ids.length;row.initial_bounds=initial.bounds;row.initial_ids=initial.ids;
   const previousBBoxReady=source==='bbox'?await page.evaluate(()=>window.experiment.bboxReadyAt):null;
   const motion=await page.evaluate(route=>window.experiment.animate(route),[scenes.cross]);
   let bboxReadyAt=null;
   if(source==='bbox'){
    await page.waitForFunction(previous=>window.experiment.bboxReadyAt>previous,previousBBoxReady,{timeout:45000});
    bboxReadyAt=await page.evaluate(()=>window.experiment.bboxReadyAt);
   }
   const final=await page.evaluate(()=>{
    const {map,errors}=window.experiment;const ids=[...new Set(map.queryRenderedFeatures()
      .filter(f=>f.source==='roads').map(f=>f.id).filter(Number.isFinite))].sort((a,b)=>a-b);
    return {ids,errors,camera:{center:map.getCenter().toArray(),zoom:map.getZoom()}};
   });
   row.cross_ready_ms=source==='bbox'?Math.max(0,bboxReadyAt-motion.motionEnd):motion.end-motion.motionEnd;
   row.frame_p95_ms=percentile(motion.frames,.95);
   row.final_roads=final.ids.length;row.final_ids=final.ids;row.camera=final.camera;
   if(!row.initial_roads||!row.final_roads||final.errors.length||errors.length)throw new Error('Map content or page error');
  }catch(e){row.status='failed';row.error=String(e);}
  try{
   const response=await fetch(`${base}/bench-network?run=${run}`);row.network=await response.json();
   const roadRows=row.network.filter(x=>x.pathname==='/data/roads.geojson'||x.pathname==='/data/roads-bbox.geojson'||x.pathname.startsWith('/tiles/'));
   row.road_requests=roadRows.length;
   row.road_encoded_bytes=roadRows.filter(x=>x.status==='finished').reduce((s,x)=>s+x.payloadBytes,0);
   row.road_transfer_bytes=roadRows.filter(x=>x.status==='finished').reduce((s,x)=>s+x.payloadBytes+x.headerBytes,0);
   const initialRows=roadRows.filter(x=>x.requestStart-row.time_origin_ms<=row.initial_idle_ms);
   const crossRows=roadRows.filter(x=>x.requestStart-row.time_origin_ms>row.initial_idle_ms);
   row.initial_road_requests=initialRows.length;
   row.initial_road_bytes=initialRows.filter(x=>x.status==='finished').reduce((s,x)=>s+x.payloadBytes+x.headerBytes,0);
   row.cross_road_requests=crossRows.length;
   row.cross_road_bytes=crossRows.filter(x=>x.status==='finished').reduce((s,x)=>s+x.payloadBytes+x.headerBytes,0);
  }catch(e){row.status='failed';row.error=[row.error,String(e)].filter(Boolean).join(' | ');}
  appendFileSync(`${dir}/runs.jsonl`,JSON.stringify(row)+'\n');
  roundRows.push(row);
  await context.close();console.log(round,source,row.status,row.initial_idle_ms?.toFixed(1),row.cross_ready_ms?.toFixed(1),row.road_transfer_bytes,row.error??'');
  }
  const reference=roundRows.find(row=>row.source==='geojson');
  const quality=roundRows.map(row=>({round,source:row.source,status:row.status,
   initialIdsMatchGeoJSON:JSON.stringify(row.initial_ids)===JSON.stringify(reference?.initial_ids),
   finalIdsMatchGeoJSON:JSON.stringify(row.final_ids)===JSON.stringify(reference?.final_ids),
   initialCount:row.initial_ids?.length,finalCount:row.final_ids?.length}));
  appendFileSync(`${dir}/quality.jsonl`,JSON.stringify({round,quality})+'\n');
  if(quality.some(item=>!item.initialIdsMatchGeoJSON||!item.finalIdsMatchGeoJSON))
   console.error('Quality mismatch in round',round,JSON.stringify(quality));
 }
}finally{await browser.close();}
const rows=readFileSync(`${dir}/runs.jsonl`,'utf8').trim().split(/\r?\n/).map(line=>JSON.parse(line));
const q1=values=>percentile(values,.25),q3=values=>percentile(values,.75),median=values=>percentile(values,.5);
const summary={rounds:Number(roundsArg),methods:{}};
for(const method of methods){
 const group=rows.filter(row=>row.source===method&&row.status==='ok');
 summary.methods[method]={n:group.length,metrics:{}};
 for(const field of ['initial_idle_ms','cross_ready_ms','frame_p95_ms','initial_road_requests','initial_road_bytes',
  'cross_road_requests','cross_road_bytes','road_requests','road_transfer_bytes']){
  const values=group.map(row=>row[field]).filter(Number.isFinite);
  if(values.length)summary.methods[method].metrics[field]={median:median(values),q1:q1(values),q3:q3(values)};
 }
}
summary.paired={};
for(const method of ['bbox','mvt']){
 summary.paired[method]={};
 for(const field of ['initial_idle_ms','cross_ready_ms','frame_p95_ms','initial_road_requests','initial_road_bytes',
  'cross_road_requests','cross_road_bytes','road_requests','road_transfer_bytes']){
  const diffs=Array.from({length:Number(roundsArg)},(_,i)=>{
   const ref=rows.find(row=>row.round===i+1&&row.source==='geojson');
   const candidate=rows.find(row=>row.round===i+1&&row.source===method);
   return ref&&candidate&&Number.isFinite(ref[field])&&Number.isFinite(candidate[field])?
    candidate[field]-ref[field]:null;
  }).filter(Number.isFinite);
  if(diffs.length)summary.paired[method][field]={medianDifference:median(diffs),q1:q1(diffs),q3:q3(diffs)};
 }
}
writeFileSync(`${dir}/summary.json`,JSON.stringify(summary,null,2)+'\n');
console.log('summary',JSON.stringify(summary));
