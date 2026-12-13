import {readFileSync,writeFileSync} from 'node:fs';
import {PNG} from 'pngjs';
import {gunzipSync} from 'node:zlib';

const [root='results/l8-phases']=process.argv.slice(2);
const json=path=>JSON.parse(readFileSync(root+'/'+path));
const rows=dir=>readFileSync(root+'/'+dir+'/runs.jsonl','utf8').trim().split('\n').map(JSON.parse);
function quantile(values,p=.5){
    const a=values.slice().sort((x,y)=>x-y);
    if(!a.length)return null;
    const i=(a.length-1)*p;
    return a[Math.floor(i)]*(1-i%1)+a[Math.ceil(i)]*(i%1);
}
const stat=x=>({n:x.length,median:quantile(x),q1:quantile(x,.25),q3:quantile(x,.75)});
const summarize=records=>Object.fromEntries([...new Set(records.flatMap(Object.keys))].map(key=>
    [key,stat(records.map(r=>r[key]).filter(Number.isFinite))]));
const total=x=>x?.reduce((sum,[a,b])=>sum+b-a,0);
const last=x=>x?.length?Math.max(...x.map(entry=>Array.isArray(entry)?entry[1]:entry)):null;
const project=r=>{
    const s=r.stages;
    return {server:s.serverDone,received:s.receiveDone,json:s.jsonReady,indexDone:s.index?.[1],
        metadata:s.sourceMetadata,firstRoad:s.firstRoadVisible,roadReady:s.roadVisible,whole:s.wholeReady,
        receiveToJson:s.jsonReady==null?null:s.jsonReady-s.receiveDone,indexWork:s.index?s.index[1]-s.index[0]:null,
        indexToMetadata:s.index&&s.sourceMetadata?s.sourceMetadata-s.index[1]:null,
        metadataToFirstRoad:s.firstRoadVisible&&s.sourceMetadata?s.firstRoadVisible-s.sourceMetadata:null,
        tileWork:total(s.getTiles),workerBuckets:total(s.buckets),painter:total(s.painter),lastBucket:last(s.buckets),
        lastTargetResponse:last(s.targetReplies),postBuckets:last(s.buckets)==null?null:s.wholeReady-last(s.buckets)};
};
function compare(data,keys){
    return Object.fromEntries(keys.map(([name,ref])=>[name+' - '+ref,data.filter(r=>r.variant===name&&r.ok).flatMap(r=>{
        const base=data.find(b=>b.round===r.round&&b.variant===ref&&b.ok);
        if(!base)return [];
        const a=project(r),b=project(base);
        return [{round:r.round,...Object.fromEntries(Object.keys(a).filter(k=>Number.isFinite(a[k])&&Number.isFinite(b[k]))
            .map(k=>[k,a[k]-b[k]]))}];
    })]));
}
function stage(dir,contrasts){
    const data=rows(dir);
    const pairs=compare(data,contrasts);
    return {groups:Object.fromEntries([...new Set(data.map(r=>r.variant))].map(v=>
        [v,summarize(data.filter(r=>r.variant===v&&r.ok).map(project))])),
        pairs,pairedStats:Object.fromEntries(Object.entries(pairs).map(([k,v])=>[k,summarize(v)]))};
}
function raster(dir,base,candidate,crop){
    const get=name=>PNG.sync.read(readFileSync(root+'/'+dir+'/'+name+'.png'));
    const a=get(base),b=get(candidate);
    if(a.width!==b.width||a.height!==b.height)throw new Error('Different raster size');
    let strong=0;
    for(let i=a.width*crop*4;i<a.data.length;i+=4){
        const delta=Math.max(Math.abs(a.data[i]-b.data[i]),Math.abs(a.data[i+1]-b.data[i+1]),Math.abs(a.data[i+2]-b.data[i+2]));
        strong+=Number(delta>16);
    }
    return strong/(a.width*(a.height-crop));
}
const keys=['a-r2','b'];
const [a,b]=keys.map((dir,i)=>stage(dir,i?[['in','split'],['match','in']]:[['mvt','geojson']]));
const phaseNames=['导航至浏览器收完道路文件','收完道路文件至 JSON 可用','JSON 可用至索引完成',
    '索引完成至主线程道路源就绪','主线程道路源就绪至道路首次出现','道路首次出现至整图验收通过'];
const geojsonRounds=rows('a-r2').filter(r=>r.ok&&r.variant==='geojson');
const boundaries=geojsonRounds.map(({round,stages:s})=>{
    const times=[0,s.receiveDone,s.jsonReady,s.index?.[1],s.sourceMetadata,s.firstRoadVisible,s.wholeReady];
    if(times.some((at,i)=>!Number.isFinite(at)||(i>0&&at<times[i-1])))
        throw new Error('Invalid GeoJSON phase boundaries in round '+round);
    return {round,times};
});
a.phases=phaseNames.map((name,i)=>{
    const samples=boundaries.map(({round,times})=>({round,ms:times[i+1]-times[i]}));
    return {phase:i+1,name,samples,...stat(samples.map(s=>s.ms))};
});
a.phaseBoundaryMedianMs=boundaries[0].times.map((_,i)=>quantile(boundaries.map(r=>r.times[i])));
const trace=JSON.parse(gunzipSync(readFileSync(root+'/a-r2/1-geojson.json.gz'))).traceEvents;
const nav=trace.find(e=>e.name==='navigationStart'&&e.args?.data?.documentLoaderURL?.includes('source=geojson'));
const baseline=rows('a-r2').find(r=>r.round===1&&r.variant==='geojson');
const rel=e=>(e.ts-nav.ts)/1000;
a.handoffTrace=trace.filter(e=>e.name==='HandlePostMessage'&&e.ph==='X'&&e.pid===nav.pid&&e.tid===nav.tid&&
    rel(e)>=baseline.stages.index[1]&&rel(e)<=baseline.stages.sourceMetadata)
    .map(e=>{
        const id=e.args?.data?.traceId;
        const sent=id&&trace.find(x=>x.name==='SchedulePostMessage'&&x.args?.data?.traceId===id);
        return {id,start:rel(e),duration:e.dur/1000,...(sent&&{sentAt:rel(sent),senderThread:sent.tid})};
    }).sort((x,y)=>y.duration-x.duration);
b.quality=['in','match'].map(variant=>({
    variant,strongFraction:raster('b','1-split','1-'+variant,64),
    rounds:rows('b').filter(r=>r.variant===variant&&r.ok).map(r=>{
        const h=rows('b').find(x=>x.variant==='split'&&x.round===r.round);
        const cmp=key=>JSON.stringify(h.page.content[key])===JSON.stringify(r.page.content[key]);
        return {round:r.round,sameRoadIds:cmp('roadIds'),sameLabels:cmp('labels'),
            sameCategories:Object.keys(h.page.content.categories).every(k=>h.page.content.categories[k]===r.page.content.categories[k])};
    })
}));
function gpu(dir){
    const records=json(dir+'/gpu-diagnostic.json');
    const data=records.filter(r=>r.passed).map(r=>{
        const frames=r.checkpoints.flatMap(p=>p.motion.frames);
        const budget=r.resolutionState.budget;
        return {phase:r.phase,round:r.round,strategy:r.resolution,buffer:r.checkpoints[0].buffer,frames:frames.length,
            p95:frames.slice().sort((x,y)=>x-y)[Math.ceil(frames.length*.95)-1],
            slow:frames.filter(x=>x>budget*1.25).length/frames.length,
            gpu:quantile(r.stats.samples.map(x=>x.ms)),gpuSamples:r.stats.samples.length,
            painter:quantile(r.painterSpans?.map(([a,b])=>b-a)??[]),
            drops:r.resolutionState.changes.filter(x=>x.reason==='over-budget').length,recoveries:r.recoveries??[]};
    });
    const group={};
    for(const phase of new Set(data.map(r=>r.phase))){
        group[phase]={};
        for(const strategy of new Set(data.map(r=>r.strategy))){
            const selected=data.filter(r=>r.phase===phase&&r.strategy===strategy);
            group[phase][strategy]={...summarize(selected),recoveries:stat(selected.flatMap(x=>x.recoveries))};
        }
    }
    const quality=[];
    for(const r of records.filter(r=>r.phase==='frames'&&r.passed&&r.resolution!=='original')){
        const o=records.find(b=>b.resolution==='original'&&b.phase==='frames'&&b.round===r.round&&b.passed);
        if(o)quality.push({round:r.round,strategy:r.resolution,stops:r.checkpoints.map((c,i)=>({
            roads:c.roads-o.checkpoints[i].roads,lostLabels:o.checkpoints[i].labels.filter(l=>!c.labels.includes(l))
        }))});
    }
    const paired=data.filter(r=>r.strategy!=='original').flatMap(r=>{
        const o=data.find(b=>b.strategy==='original'&&b.phase===r.phase&&b.round===r.round);
        if(!o)return [];
        return [{phase:r.phase,strategy:r.strategy,round:r.round,p95:r.p95-o.p95,slow:r.slow-o.slow,
            painter:r.painter==null||o.painter==null?null:r.painter-o.painter,
            gpu:r.gpu==null||o.gpu==null?null:r.gpu-o.gpu}];
    });
    return {data,group,quality,paired,failures:records.filter(r=>!r.passed)};
}
const c=gpu('c');
c.raster=Object.fromEntries(['light','fixed'].map(v=>[v,raster('c','original-dense-return',v+'-dense-return',128)]));
const dynamic=gpu('c-dynamic');
dynamic.raster=Object.fromEntries(['fixed','dynamic','adaptive'].map(v=>
    [v,raster('c-dynamic','original-dense-return',v+'-dense-return',128)]));
writeFileSync(root+'/summary.json',JSON.stringify({a,b,c,dynamic,normal:gpu('c-normal')},null,2));
