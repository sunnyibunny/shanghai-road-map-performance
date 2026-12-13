import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {PNG} from 'pngjs';

const root=process.argv[2]??'results/hardware-workset-next';
const complete=process.argv.includes('--complete');
const read=path=>readFileSync(root+'/'+path);
const json=path=>JSON.parse(read(path));
const rows=path=>read(path).toString().trim().split(/\r?\n/).map(JSON.parse);
const q=(values,p=.5)=>{
    const sorted=values.filter(Number.isFinite).toSorted((a,b)=>a-b);
    if(!sorted.length)return null;
    const i=(sorted.length-1)*p;
    return sorted[Math.floor(i)]+(sorted[Math.ceil(i)]-sorted[Math.floor(i)])*(i%1);
};
const stats=values=>({median:q(values),q1:q(values,.25),q3:q(values,.75),n:values.filter(Number.isFinite).length});
const summarize=records=>Object.fromEntries(Object.keys(records[0]??{}).map(key=>[key,stats(records.map(row=>row[key]))]));
const result={roads:{},gpu:{},cache:{},cachePolicy:{}};
function load(path,n,reader){
    if(!existsSync(root+'/'+path)){
        if(complete)throw new Error('Missing '+path);
        return null;
    }
    const input=reader(path);
    if(input.length!==n){
        if(complete)throw new Error('Incomplete '+path);
        return null;
    }
    if(input.some(row=>!(row.ok??row.passed)||!row.renderer.renderer.includes('Iris(R) Xe')))
        throw new Error('Failed '+path);
    return input;
}
function compare(input,reference,candidate,measure){
    const base=input.filter(row=>row.variant===reference);
    const test=input.filter(row=>row.variant===candidate);
    if(base.length!==test.length||!base.length)throw new Error('Missing variants '+reference+' '+candidate);
    const pairs=test.map(row=>{
        const match=base.find(item=>item.round===row.round);
        if(!match)throw new Error('Missing paired round '+row.round);
        const a=measure(match),b=measure(row);
        return {round:row.round,base:a,candidate:b,delta:Object.fromEntries(Object.keys(a).map(key=>[
            key,Number.isFinite(a[key])&&Number.isFinite(b[key])?b[key]-a[key]:null
        ]))};
    });
    return {pairs,base:summarize(pairs.map(x=>x.base)),candidate:summarize(pairs.map(x=>x.candidate)),
        delta:summarize(pairs.map(x=>x.delta))};
}
const manifestBytes=strategy=>Object.values(JSON.parse(readFileSync(
    'generated/variants/'+strategy+'/tiles-meta.json')).byZoom).reduce((sum,zoom)=>sum+zoom.gzipBytes,0);
result.roadArtifacts={grouped:manifestBytes('grouped'),width:manifestBytes('grouped-width')};
for(const view of ['dense-start','square']){
    const dir='roads-'+view;
    const input=load(dir+'/runs.jsonl',16,rows);
    if(!input)continue;
    const cover=row=>JSON.stringify([row.page.content.roadIds,row.page.content.categories,row.page.content.labels]);
    for(const row of input.filter(row=>row.variant==='grouped-width')){
        if(cover(row)!==cover(input.find(ref=>ref.round===row.round&&ref.variant==='grouped')))
            throw new Error('Content changed in '+view);
    }
    result.roads[view]=compare(input,'grouped','grouped-width',row=>{
        const spans=row.workers.flatMap(w=>w.entries);
        const decode=spans.filter(e=>e.name.startsWith('l8:decode:')&&
            row.page.targetTiles.includes(e.name.slice('l8:decode:'.length)));
        if(!decode.length||!Number.isFinite(row.stages.firstRoadVisible))throw new Error('Missing worker stages');
        return {bucketMs:row.stages.buckets.reduce((sum,[a,b])=>sum+b-a,0),
            initialParseMs:decode.reduce((sum,e)=>sum+e.duration,0),
            firstRoadMs:row.stages.firstRoadVisible,wholeReadyMs:row.stages.wholeReady,
            gzipBytes:row.server.filter(r=>r.category==='roads'&&r.status==='finished')
                .reduce((sum,r)=>sum+r.payloadBytes,0)};
    });
    const screenshot=variant=>PNG.sync.read(read(dir+'/1-'+variant+'.png'));
    result.roads[view].quality=imageDiff(screenshot('grouped'),screenshot('grouped-width'),64);
}
const cache=load('cache/runs.jsonl',12,rows);
const cacheMetrics=row=>{
    const last=row.stops.at(-1);
    const bucketEntries=row.workers.flatMap(w=>w.entries.map(e=>({
        at:e.startTime+w.origin-last.origin,duration:e.duration
    })));
    const rebuild=bucketEntries.filter(e=>e.at>=last.start&&e.at<=last.at);
    return {returnMs:last.at-last.start,rebuilds:rebuild.length,
        returnWorkerMs:rebuild.reduce((sum,e)=>sum+e.duration,0),
        totalBuckets:bucketEntries.length,roadLimit:last.caches.roads.max,
        peakRoadRetained:Math.max(...row.stops.map(stop=>stop.caches.roads.retained)),
        heapMiB:Math.max(...row.stops.map(stop=>stop.heap.usedSize))/2**20,
        ...(row.cachePolicy&&{...row.cachePolicy,
            peakRoadRawMiB:Math.max(...row.stops.map(stop=>stop.caches.roads.rawBytes))/2**20})};
};
if(cache){
    result.cache.small=compare(cache,'default','small',cacheMetrics);
    result.cache.large=compare(cache,'default','large',cacheMetrics);
}
for(const route of ['square','yuanxiang']){
    const dir='cache-policy-'+route;
    const input=load(dir+'/runs.jsonl',10,rows);
    if(!input)continue;
    const content=row=>JSON.stringify(row.stops.map(p=>[p.content.roadIds,p.content.labels,p.content.themes]));
    for(const row of input.filter(row=>row.variant==='reuse-priority')){
        const base=input.find(other=>other.variant==='default'&&other.round===row.round);
        if(content(row)!==content(base))throw new Error('Cache policy changed route content '+route);
        if(row.stops.some((p,i)=>p.caches.roads.max!==base.stops[i].caches.roads.max||
            p.caches.roads.retained>p.caches.roads.max))throw new Error('Cache capacity changed '+route);
    }
    result.cachePolicy[route]=compare(input,'default','reuse-priority',cacheMetrics);
}
const reference='dual-no-transition',candidate='dual-three-eighths';
function imageDiff(a,b,top=128){
    if(a.width!==b.width||a.height!==b.height)throw new Error('Screenshot dimensions differ');
    let strong=0,sum=0,n=0;
    for(let i=top*a.width*4;i<a.data.length;i+=4){
        const delta=Math.max(Math.abs(a.data[i]-b.data[i]),Math.abs(a.data[i+1]-b.data[i+1]),
            Math.abs(a.data[i+2]-b.data[i+2]));
        sum+=delta;strong+=Number(delta>16);n++;
    }
    return {strongPct:100*strong/n,meanMaxDelta:sum/n};
}
for(const route of ['dense','central']){
    const data=result.gpu[route]={};
    for(const [phase,expected] of [['gpu',6],['frames',10],['quality',2]]){
        const dir=phase+'-'+route;
        const input=load(dir+'/gpu-diagnostic.json',expected,json);
        if(!input)continue;
        data.buffers=Object.fromEntries(input.slice(0,2).map(row=>[row.variant,row.layeredBackground]));
        const content=row=>JSON.stringify(row.checkpoints.map(point=>[point.roadIds,point.labels,point.themes]));
        for(const row of input.filter(row=>row.variant===candidate)){
            if(content(row)!==content(input.find(ref=>ref.round===row.round&&ref.variant===reference)))
                throw new Error('Route content changed in '+dir);
        }
        if(phase==='quality'){
            const get=(variant,view)=>PNG.sync.read(read(dir+'/'+variant+'-'+view+'.png'));
            data.quality=Object.fromEntries(['end','midpoint'].map(view=>[
                view,imageDiff(get(reference,view),get(candidate,view))
            ]));
        }else if(phase==='frames'){
            data.frames=compare(input,reference,candidate,row=>{
                const frames=row.checkpoints.flatMap(p=>p.motion.frames.slice(1)).filter(ms=>ms>0);
                return {p95Ms:q(frames,.95),slowPct:100*frames.filter(ms=>ms>20.875).length/frames.length};
            });
        }else{
            data.gpu=compare(input,reference,candidate,row=>{
                const motion=info=>{
                    const samples=info.samples.filter(s=>row.checkpoints.some(p=>s.at>=p.motion.start&&s.at<=p.motion.motionEnd));
                    if(info.disjoint||!samples.length)throw new Error('Missing valid movement GPU samples '+dir);
                    return q(samples.map(s=>s.ms));
                };
                return {backgroundMs:motion(row.backgroundGpu),foregroundMs:motion(row.stats)};
            });
        }
    }
}
writeFileSync(root+'/summary.json',JSON.stringify(result,null,2)+'\n');
for(const [key,group] of Object.entries(result)){
    const entries=Object.entries(group).map(([name,record])=>[name,record.delta??record]);
    console.log(key,JSON.stringify(Object.fromEntries(entries)));
}
