import {chromium} from 'playwright-core';
import {appendFileSync,existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import os from 'node:os';
import {PNG} from 'pngjs';
import {softwareArgs} from './browser-evidence.mjs';

const [roundsArg='1',label='road-raster-pilot']=process.argv.slice(2);
if(!/^[1-9]\d*$/.test(roundsArg)||!/^[\w-]+$/.test(label))
 throw new Error('Usage: node bench/road-raster-comparison.mjs <rounds> <new-label>');
const dir=`results/road-raster-comparison/${label}`;
if(existsSync(dir))throw new Error(`Use a new run label: ${dir}`);
mkdirSync(`${dir}/images`,{recursive:true});
const scenes=JSON.parse(readFileSync('bench/scenes.json'));
const base=process.env.SHANGHAI_BASE??'http://127.0.0.1:4173';
const chrome=process.env.CHROME_PATH??'C:/Program Files/Google/Chrome/Application/chrome.exe';
const browser=await chromium.launch({executablePath:chrome,args:softwareArgs,headless:true});
writeFileSync(`${dir}/environment.json`,JSON.stringify({started_utc:new Date().toISOString(),browser:browser.version(),
 os:os.version(),cpu:os.cpus()[0].model,rounds:Number(roundsArg),viewport:scenes.viewport,scale:scenes.scale,
 route:'square to lujiazui',methods:['mvt','pre-rendered-raster'],rasterManifest:'generated/experimental-road-raster/manifest.json'},null,2));
const methods=['mvt','raster'],schedules=[methods,['raster','mvt']];
const percentile=(values,p)=>values.slice().sort((a,b)=>a-b)[Math.ceil(values.length*p)-1];
function imageDiff(aPath,bPath){
 const a=PNG.sync.read(readFileSync(aPath)),b=PNG.sync.read(readFileSync(bPath));
 if(a.width!==b.width||a.height!==b.height)throw new Error('Screenshot dimensions differ');
 let differing=0,sumSquares=0,max=0;
 for(let i=0;i<a.data.length;i+=4){let pixelMax=0;
  for(let c=0;c<3;c++){const d=Math.abs(a.data[i+c]-b.data[i+c]);pixelMax=Math.max(pixelMax,d);sumSquares+=d*d;max=Math.max(max,d);}
  if(pixelMax>16) differing++;
 }
 return {pixels:a.width*a.height,differingPixelsOver16:differing,
  differingPercent:100*differing/(a.width*a.height),rgbRmse:Math.sqrt(sumSquares/(a.width*a.height*3)),maxChannelDifference:max};
}
try{
 for(let round=1;round<=Number(roundsArg);round++)for(const [order,source] of schedules[(round-1)%2].entries()){
  const run=randomUUID(),context=await browser.newContext({viewport:scenes.viewport,deviceScaleFactor:scenes.scale});
  const page=await context.newPage(),cdp=await context.newCDPSession(page),errors=[];
  page.on('pageerror',error=>errors.push(String(error)));
  await cdp.send('Network.enable');await cdp.send('Network.setCacheDisabled',{cacheDisabled:true});
  const row={round,order:order+1,source,started_utc:new Date().toISOString(),status:'ok'};
  try{
   await page.goto(`${base}/?source=${source}&style=split&view=square&run=${run}`,{waitUntil:'domcontentloaded'});
   await page.waitForFunction(()=>{const map=window.experiment?.map;
    return map?.isStyleLoaded()&&map.loaded()&&map.isSourceLoaded('roads');},
    null,{timeout:60000});
   await page.waitForFunction(()=>window.experiment.events.some(event=>event.type==='idle'),null,{timeout:30000});
   const initial=await page.evaluate(()=>({timeOrigin:performance.timeOrigin,
    idle:window.experiment.events.filter(event=>event.type==='idle').at(-1).at,
    bounds:window.experiment.map.getBounds().toArray(),camera:{center:window.experiment.map.getCenter().toArray(),
     zoom:window.experiment.map.getZoom()}}));
   row.time_origin_ms=initial.timeOrigin;row.initial_ready_ms=initial.idle;row.initial_bounds=initial.bounds;
   row.initial_camera=initial.camera;
   await page.locator('.maplibregl-canvas').screenshot({path:`${dir}/images/${round}-${source}-initial.png`});
   const motion=await page.evaluate(route=>window.experiment.animate(route),[scenes.cross]);
   row.cross_ready_ms=motion.end-motion.motionEnd;row.frame_p95_ms=percentile(motion.frames,.95);
   row.frame_samples=motion.frames.length;
   const final=await page.evaluate(()=>({camera:{center:window.experiment.map.getCenter().toArray(),
    zoom:window.experiment.map.getZoom()},errors:window.experiment.errors}));
   row.final_camera=final.camera;
   if(final.errors.length||errors.length)throw new Error([...final.errors,...errors].join(' | '));
   await page.locator('.maplibregl-canvas').screenshot({path:`${dir}/images/${round}-${source}-final.png`});
  }catch(error){row.status='failed';row.error=String(error);}
  try{
   const response=await fetch(`${base}/bench-network?run=${run}`);row.network=await response.json();
   const roads=row.network.filter(item=>item.pathname.startsWith('/tiles/')||item.pathname.startsWith('/road-raster/'));
   row.road_requests=roads.length;
   row.initial_road_bytes=roads.filter(item=>item.status==='finished'&&item.requestStart-row.time_origin_ms<=row.initial_ready_ms)
    .reduce((sum,item)=>sum+item.payloadBytes+item.headerBytes,0);
   row.total_road_bytes=roads.filter(item=>item.status==='finished')
    .reduce((sum,item)=>sum+item.payloadBytes+item.headerBytes,0);
   row.cross_road_bytes=row.total_road_bytes-row.initial_road_bytes;
   if(!row.total_road_bytes)throw new Error('No road tile transfer observed');
  }catch(error){row.status='failed';row.error=[row.error,String(error)].filter(Boolean).join(' | ');}
  appendFileSync(`${dir}/runs.jsonl`,JSON.stringify(row)+'\n');
  await context.close();console.log(round,source,row.status,row.initial_ready_ms?.toFixed(1),
   row.cross_ready_ms?.toFixed(1),row.road_requests,row.total_road_bytes,row.error??'');
 }
}finally{await browser.close();}
const rows=readFileSync(`${dir}/runs.jsonl`,'utf8').trim().split(/\r?\n/).map(line=>JSON.parse(line));
const summary={rounds:Number(roundsArg),methods:{},paired:{},imageQuality:{}};
for(const method of methods){
 const group=rows.filter(row=>row.source===method&&row.status==='ok');summary.methods[method]={n:group.length,metrics:{}};
 for(const field of ['initial_ready_ms','cross_ready_ms','frame_p95_ms','road_requests',
  'initial_road_bytes','cross_road_bytes','total_road_bytes']){
  const values=group.map(row=>row[field]).filter(Number.isFinite);
  if(values.length)summary.methods[method].metrics[field]={median:percentile(values,.5),q1:percentile(values,.25),q3:percentile(values,.75)};
 }
}
for(const method of methods){summary.imageQuality[method]={};for(const stage of ['initial','final']){
 const diffs=[];
 for(let round=1;round<=Number(roundsArg);round++)try{
  diffs.push(imageDiff(`${dir}/images/${round}-mvt-${stage}.png`,`${dir}/images/${round}-${method}-${stage}.png`));
 }catch{}
 if(diffs.length)summary.imageQuality[method][stage]={n:diffs.length,
  differingPercentMedian:percentile(diffs.map(x=>x.differingPercent),.5),
  rgbRmseMedian:percentile(diffs.map(x=>x.rgbRmse),.5),
  maxChannelDifference:Math.max(...diffs.map(x=>x.maxChannelDifference))};
}}
for(const field of ['initial_ready_ms','cross_ready_ms','frame_p95_ms','initial_road_bytes','cross_road_bytes','total_road_bytes']){
 const diffs=Array.from({length:Number(roundsArg)},(_,i)=>{
  const a=rows.find(row=>row.round===i+1&&row.source==='mvt'),b=rows.find(row=>row.round===i+1&&row.source==='raster');
  return a&&b&&Number.isFinite(a[field])&&Number.isFinite(b[field])?b[field]-a[field]:null;
 }).filter(Number.isFinite);
 if(diffs.length)summary.paired[field]={medianRasterMinusMVT:percentile(diffs,.5),q1:percentile(diffs,.25),q3:percentile(diffs,.75)};
}
writeFileSync(`${dir}/summary.json`,JSON.stringify(summary,null,2)+'\n');
console.log('summary',JSON.stringify(summary));
