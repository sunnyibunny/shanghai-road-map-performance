import {readFileSync,writeFileSync} from 'node:fs';

const root=process.argv[2]??'results/grouped-mvt-formal';
const baseMeta=JSON.parse(readFileSync('generated/tiles-meta.json','utf8'));
const groupedMeta=JSON.parse(readFileSync('generated/variants/grouped/tiles-meta.json','utf8'));
const quantile=(values,p)=>{
    const sorted=values.filter(Number.isFinite).toSorted((a,b)=>a-b);
    if(!sorted.length)return null;
    const index=(sorted.length-1)*p;
    return sorted[Math.floor(index)]*(1-index%1)+sorted[Math.ceil(index)]*(index%1);
};
const describe=values=>({n:values.filter(Number.isFinite).length,median:quantile(values,.5),q1:quantile(values,.25),
    q3:quantile(values,.75)});
const batches=['frames-dense','frames-central-r1'];
const output={root,build:{baseSeconds:baseMeta.seconds,groupedSeconds:groupedMeta.seconds,
    byZoom:Object.fromEntries(Object.keys(baseMeta.byZoom).map(z=>[z,{
        baseGzipBytes:baseMeta.byZoom[z].gzipBytes,groupedGzipBytes:groupedMeta.byZoom[z].gzipBytes,
        deltaBytes:groupedMeta.byZoom[z].gzipBytes-baseMeta.byZoom[z].gzipBytes,
        deltaPercent:(groupedMeta.byZoom[z].gzipBytes/baseMeta.byZoom[z].gzipBytes-1)*100
    }]))},routes:{}};
for(const batch of batches){
    let rows;
    try{rows=JSON.parse(readFileSync(root+'/'+batch+'/gpu-diagnostic.json','utf8'))}
    catch(error){if(error.code==='ENOENT')continue;throw error}
    const route=rows[0]?.routeName;
    const group={};
    for(const variant of ['merged-original','grouped-merged']){
        const selected=rows.filter(row=>row.variant===variant&&row.passed);
        const samples=selected.map(row=>{
            const frames=row.checkpoints.flatMap(point=>point.motion.frames.slice(1)).filter(ms=>ms>0);
            const painter=row.painterSpans.map(([start,end])=>end-start).filter(ms=>ms>=0);
            return {round:row.round,frames,p95:quantile(frames,.95),slowFraction:frames.filter(ms=>ms>20.875).length/frames.length,
                painterMedian:quantile(painter,.5),painterP95:quantile(painter,.95),
                roadCounts:row.checkpoints.map(point=>point.roads),styleMode:row.styleMode,
                tileStrategy:row.tileStrategy,sourceLayers:row.roadSourceLayers};
        });
        group[variant]={count:samples.length,metrics:{frameP95:describe(samples.map(x=>x.p95)),
            slowFraction:describe(samples.map(x=>x.slowFraction)),painterMedian:describe(samples.map(x=>x.painterMedian)),
            painterP95:describe(samples.map(x=>x.painterP95))},rounds:samples};
    }
    const candidate=group['grouped-merged'].rounds;
    const reference=group['merged-original'].rounds;
    const paired=candidate.flatMap(row=>{
        const other=reference.find(item=>item.round===row.round);
        return other?[{round:row.round,frameP95Ms:row.p95-other.p95,
            slowFraction:row.slowFraction-other.slowFraction,
            painterMedianMs:row.painterMedian-other.painterMedian,
            painterP95Ms:row.painterP95-other.painterP95}]:[];
    });
    group.pairedDelta=Object.fromEntries(['frameP95Ms','slowFraction','painterMedianMs','painterP95Ms']
        .map(key=>[key,describe(paired.map(row=>row[key]))]));
    group.failures=rows.filter(row=>!row.passed).map(row=>({variant:row.variant,round:row.round,
        error:row.error,renderer:row.renderer?.renderer}));
    output.routes[route]=group;
}
for(const route of ['dense','central']){
    const destination=output.routes[route]??={};
    for(const phase of ['gpu','trace']){
        let rows;
        try{rows=JSON.parse(readFileSync(root+'/'+phase+'-'+route+'/gpu-diagnostic.json','utf8'))}
        catch(error){if(error.code==='ENOENT')continue;throw error}
        const byVariant=Object.fromEntries(['merged-original','grouped-merged'].map(variant=>{
            const runs=rows.filter(row=>row.variant===variant&&row.passed).map(row=>{
                const gpu=row.stats.samples.map(sample=>sample.ms);
                const uploads=row.uploads??[];
                return {round:row.round,gpuMedianMs:quantile(gpu,.5),gpuSamples:gpu.length,
                    uploadBytes:uploads.reduce((sum,item)=>sum+item.bytes,0),
                    subDataBytes:uploads.filter(item=>item.name==='bufferSubData')
                        .reduce((sum,item)=>sum+item.bytes,0),uploadCalls:uploads.length};
            });
            return [variant,{count:runs.length,metrics:Object.fromEntries(
                ['gpuMedianMs','uploadBytes','subDataBytes','uploadCalls'].map(key=>[
                    key,describe(runs.map(run=>run[key]))])),rounds:runs}];
        }));
        const candidate=byVariant['grouped-merged'].rounds;
        const reference=byVariant['merged-original'].rounds;
        const paired=candidate.flatMap(row=>{
            const other=reference.find(item=>item.round===row.round);
            return other?[{round:row.round,...Object.fromEntries(
                ['gpuMedianMs','uploadBytes','subDataBytes','uploadCalls'].map(key=>[
                    key,row[key]-other[key]]))}]:[];
        });
        destination[phase]={groups:byVariant,pairedDelta:Object.fromEntries(
            ['gpuMedianMs','uploadBytes','subDataBytes','uploadCalls'].map(key=>[
                key,describe(paired.map(row=>row[key]))])),failures:rows.filter(row=>!row.passed)
                .map(row=>({variant:row.variant,round:row.round,error:row.error}))};
    }
}
writeFileSync(root+'/summary.json',JSON.stringify(output,null,2)+'\n');
for(const [route,group] of Object.entries(output.routes)){
    console.log(route,JSON.stringify(Object.fromEntries(['merged-original','grouped-merged'].map(variant=>[
        variant,group[variant].metrics]))));
    console.log(route,'paired',JSON.stringify(group.pairedDelta),'failures',group.failures.length);
    for(const phase of ['gpu','trace'])if(group[phase])
        console.log(route,phase,JSON.stringify(group[phase].pairedDelta),'failures',group[phase].failures.length);
}
