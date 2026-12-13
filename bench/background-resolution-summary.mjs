import {readFileSync, writeFileSync} from 'node:fs';
import {PNG} from 'pngjs';

const root=process.argv[2]??'results/background-resolution';
const quantile=(values,p=.5)=>{
    const sorted=values.filter(Number.isFinite).sort((a,b)=>a-b);
    if(!sorted.length)return null;
    const i=(sorted.length-1)*p;
    return sorted[Math.floor(i)]+(sorted[Math.ceil(i)]-sorted[Math.floor(i)])*(i%1);
};
const spread=values=>[quantile(values),quantile(values,.25),quantile(values,.75)];
const metrics=row=>{
    const frames=row.checkpoints.flatMap(c=>c.motion.frames.slice(1));
    const over=quantile(row.warm)*1.25;
    const inMotion=at=>row.checkpoints.some(c=>at>=c.motion.start&&at<=c.motion.motionEnd);
    const gpu=samples=>quantile(samples?.filter(s=>inMotion(s.at)).map(s=>s.ms)??[]);
    const spans=items=>quantile(items?.filter(([start])=>inMotion(start)).map(([start,end])=>end-start)??[]);
    return {round:row.round,slow:frames.filter(ms=>ms>over).length/frames.length,
        p95:quantile(frames,.95),foregroundGpu:gpu(row.stats.samples),backgroundGpu:gpu(row.backgroundGpu?.samples),
        foregroundPainter:spans(row.painterSpans),backgroundPainter:spans(row.backgroundStarts),
        postStop:quantile(row.checkpoints.map(c=>c.checkedAt-c.motion.motionEnd))};
};
const differences=(samples,reference)=>Object.fromEntries(Object.keys(samples[0]).filter(k=>k!=='round').map(key=>[
    key,spread(samples.flatMap(sample=>{
        const other=reference.find(run=>run.round===sample.round);
        return other&&Number.isFinite(other[key])&&Number.isFinite(sample[key])?[sample[key]-other[key]]:[];
    }))
]));
function screenshotDiff(a,b){
    if(a.width!==b.width||a.height!==b.height)throw new Error('Screenshot dimensions differ');
    let strong=0, sum=0, changed=0;
    const offset=128*a.width*4;
    for(let i=offset;i<a.data.length;i+=4){
        const delta=Math.max(Math.abs(a.data[i]-b.data[i]),Math.abs(a.data[i+1]-b.data[i+1]),
            Math.abs(a.data[i+2]-b.data[i+2]));
        sum+=delta;
        if(delta)changed++;
        if(delta>16)strong++;
    }
    const pixels=(a.data.length-offset)/4;
    return {strongFraction:strong/pixels,meanDelta:sum/pixels,changedFraction:changed/pixels};
}
const result={};
const screen=['base','no-admin-fill','no-water-fill','no-green-fill'];
const layered=['split-original','split-balanced','dual-native','dual-half'];
const batches=[
    ...['frames','gpu'].map(phase=>({name:'screen-'+phase,phase,rounds:3,variants:screen})),
    ...[['quality',1],['frames',5],['gpu',2]].flatMap(([phase,rounds])=>['dense','central'].map(route=>(
        {name:phase+'-'+route,phase,rounds,variants:layered})))
];
for(const {name,phase,rounds,variants:expected} of batches){
    const directory=root+'/'+name;
    const rows=JSON.parse(readFileSync(directory+'/gpu-diagnostic.json','utf8'));
    if(rows.length!==expected.length*rounds||rows.some(r=>!r.passed||r.phase!==phase)||
        expected.some(variant=>Array.from({length:rounds},(_,i)=>i+1)
            .some(round=>rows.filter(r=>r.variant===variant&&r.round===round).length!==1))){
        throw new Error('Incomplete or failed '+name);
    }
    const groups=Object.fromEntries([...new Set(rows.map(r=>r.variant))].map(variant=>[
        variant,rows.filter(r=>r.variant===variant).map(metrics)
    ]));
    const base=groups.base?'base':'split-original';
    const variants=Object.keys(groups).filter(v=>v!==base);
    const summary=result[name]={groups,
        paired:Object.fromEntries(variants.map(v=>[v,differences(groups[v],groups[base])]))};
    summary.buffers=Object.fromEntries(expected.map(variant=>{
        const row=rows.find(r=>r.variant===variant);
        return [variant,{foreground:row.checkpoints[0].buffer,background:row.layeredBackground?.backgroundBuffer}];
    }));
    if(groups['dual-native'])summary.halfVsNative=differences(groups['dual-half'],groups['dual-native']);
    if(phase==='gpu'&&rows.some(row=>!row.stats.supported||!row.stats.samples.length||row.stats.disjoint||
        (row.layeredBackground&&(!row.backgroundGpu?.samples.length||row.backgroundGpu.disjoint)))){
        throw new Error('Invalid GPU samples in '+name);
    }
    if(name.startsWith('quality-')){
        summary.quality={};
        for(const view of ['end','midpoint']){
            const read=variant=>PNG.sync.read(readFileSync(directory+'/'+variant+'-'+view+'.png'));
            const baseline=read(base);
            summary.quality[view]=Object.fromEntries(variants.map(v=>[v,screenshotDiff(baseline,read(v))]));
        }
    }
    if(!name.startsWith('screen-')){
        const contents=row=>JSON.stringify(row.checkpoints.map(c=>[c.roads,c.roadIds,c.labels]));
        summary.contentEqual=Object.fromEntries(variants.map(variant=>[variant,
            rows.filter(r=>r.variant===variant).every(r=>contents(r)===contents(rows.find(x=>x.variant===base&&x.round===r.round)))
        ]));
    }
}
writeFileSync(root+'/summary.json',JSON.stringify(result,null,2)+'\n');
