import {readFileSync,writeFileSync} from 'node:fs';
import {PNG} from 'pngjs';

const root=process.argv[2]??'results/admin-raster-comparison';
const q=(values,p=.5)=>{
    const sorted=values.filter(Number.isFinite).toSorted((a,b)=>a-b);
    if(!sorted.length)return null;
    const i=(sorted.length-1)*p;
    return sorted[Math.floor(i)]*(1-i%1)+sorted[Math.ceil(i)]*(i%1);
};
const describe=values=>({n:values.filter(Number.isFinite).length,median:q(values),q1:q(values,.25),q3:q(values,.75)});
const metrics=row=>{
    const frames=row.checkpoints.flatMap(point=>point.motion.frames.slice(1)).filter(ms=>ms>0);
    const threshold=q(row.warm)*1.25;
    const gpu=row.stats.samples.filter(sample=>row.checkpoints.some(point=>
        sample.at>=point.motion.start&&sample.at<=point.motion.motionEnd)).map(sample=>sample.ms);
    return {p95Ms:q(frames,.95),slowPct:frames.filter(ms=>ms>threshold).length/frames.length*100,
        gpuMedianMs:q(gpu),frameCount:frames.length,gpuSampleCount:gpu.length,network:row.network};
};
function quality(route,position){
    const base=PNG.sync.read(readFileSync(`${root}/pilot-${route}/base-${position}.png`));
    const candidate=PNG.sync.read(readFileSync(`${root}/pilot-${route}/admin-raster-${position}.png`));
    if(base.width!==candidate.width||base.height!==candidate.height)throw new Error('Screenshot dimensions differ');
    let strong=0,sum=0,pixels=0;
    for(let i=0;i<base.data.length;i+=4){
        const delta=Math.max(Math.abs(base.data[i]-candidate.data[i]),
            Math.abs(base.data[i+1]-candidate.data[i+1]),Math.abs(base.data[i+2]-candidate.data[i+2]));
        strong+=delta>16;sum+=delta;pixels++;
    }
    return {width:base.width,height:base.height,strongPixelPct:strong/pixels*100,
        meanMaxChannelDelta:sum/pixels};
}
const output={root,protocol:{device:'Intel Iris Xe',renderer:'ANGLE / Direct3D 11',
    browser:'Chrome headless',maplibre:'5.19.0',routeReplay:'hot',cssViewport:'2250x1660',dpr:2,
    roads:'same filtered MVT in both variants',foreground:'native resolution, unchanged',
    vectorCondition:'admin-land fill in the shared MapLibre instance',
    rasterCondition:'pre-rendered 1024x1024 PNG tiles at tileSize 512, only admin-land rasterized',
    frameThreshold:'1.25 times per-run warm-up rAF median; first interval of every leg discarded',
    rounds:{frames:5,gpu:5}},routes:{}};
for(const route of ['dense','central']){
    const records=JSON.parse(readFileSync(`${root}/frames-${route}/gpu-diagnostic.json`,'utf8'));
    const routeResult={phases:{},quality:Object.fromEntries(['end','midpoint'].map(position=>
        [position,quality(route,position)]))};
    for(const phase of ['frames','gpu']){
        const rows=records.filter(row=>row.phase===phase&&row.passed);
        const groups=Object.fromEntries(['base','admin-raster'].map(variant=>{
            const selected=rows.filter(row=>row.variant===variant).map(metrics);
            const fields=['p95Ms','slowPct','gpuMedianMs','frameCount','gpuSampleCount'];
            return [variant,{rounds:selected.length,metrics:Object.fromEntries(fields.map(field=>
                [field,describe(selected.map(item=>item[field]))])),network:selected[0]?.network}];
        }));
        const paired=['p95Ms','slowPct','gpuMedianMs'].map(field=>{
            const control=new Map(rows.filter(row=>row.variant==='base').map(row=>[row.round,metrics(row)]));
            const candidate=rows.filter(row=>row.variant==='admin-raster');
            const differences=candidate.flatMap(row=>{
                const before=control.get(row.round),after=metrics(row);
                return before&&Number.isFinite(before[field])&&Number.isFinite(after[field])?
                    [{round:row.round,delta:after[field]-before[field]}]:[];
            });
            return [field,{summary:describe(differences.map(item=>item.delta)),perRound:differences}];
        });
        routeResult.phases[phase]={groups,paired:Object.fromEntries(paired),failures:records
            .filter(row=>row.phase===phase&&!row.passed).map(row=>({variant:row.variant,round:row.round,error:row.error}))};
    }
    output.routes[route]=routeResult;
}
writeFileSync(`${root}/summary.json`,JSON.stringify(output,null,2)+'\n');
for(const [route,data] of Object.entries(output.routes))
    console.log(route,JSON.stringify({phases:Object.fromEntries(Object.entries(data.phases).map(([name,phase])=>
        [name,{groups:phase.groups,paired:Object.fromEntries(Object.entries(phase.paired).map(([key,value])=>
            [key,value.summary]))}])),quality:data.quality}));
