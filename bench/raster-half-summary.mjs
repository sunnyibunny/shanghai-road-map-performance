import {readFileSync,writeFileSync} from 'node:fs';
import {PNG} from 'pngjs';

const root=process.argv[2]??'results/raster-half-validation';
const variants=['split-original','dual-half','raster-half'];
const q=(values,p=.5)=>{
    const sorted=values.filter(Number.isFinite).toSorted((a,b)=>a-b);
    if(!sorted.length)return null;
    const i=(sorted.length-1)*p;
    return sorted[Math.floor(i)]*(1-i%1)+sorted[Math.ceil(i)]*(i%1);
};
const desc=values=>({n:values.filter(Number.isFinite).length,median:q(values),q1:q(values,.25),q3:q(values,.75)});
const inMotion=(row,at)=>row.checkpoints.some(point=>at>=point.motion.start&&at<=point.motion.motionEnd);
const metrics=row=>{
    const frames=row.checkpoints.flatMap(point=>point.motion.frames.slice(1)).filter(ms=>ms>0);
    const threshold=q(row.warm)*1.25;
    const painter=row.painterSpans.filter(([at])=>inMotion(row,at)).map(([a,b])=>b-a);
    const gpu=row.stats.samples.filter(sample=>inMotion(row,sample.at)).map(sample=>sample.ms);
    const backgroundGpu=row.backgroundGpu?.samples.filter(sample=>inMotion(row,sample.at)).map(sample=>sample.ms)??[];
    return {frameP95Ms:q(frames,.95),slowFraction:frames.filter(ms=>ms>threshold).length/frames.length,
        painterMedianMs:q(painter),gpuMedianMs:q(gpu),backgroundGpuMedianMs:q(backgroundGpu),
        gpuSamples:gpu.length,backgroundSamples:backgroundGpu.length,
        buffers:{foreground:row.checkpoints[0].buffer,background:row.layeredBackground?.backgroundBuffer??null}};
};
function screenshotDiff(route,variant,view){
    const read=name=>PNG.sync.read(readFileSync(root+'/quality-'+route+'/'+name+'-'+view+'.png'));
    const base=read('split-original'),other=read(variant);
    if(base.width!==other.width||base.height!==other.height)throw new Error('Screenshot dimensions differ');
    let strong=0,sum=0,changed=0,n=0;
    for(let i=256*base.width*4;i<base.data.length;i+=4){
        const delta=Math.max(Math.abs(base.data[i]-other.data[i]),Math.abs(base.data[i+1]-other.data[i+1]),
            Math.abs(base.data[i+2]-other.data[i+2]));
        sum+=delta;strong+=delta>16;changed+=delta>0;n++;
    }
    return {strongFraction:strong/n,meanMaxChannelDelta:sum/n,changedFraction:changed/n};
}
const output={root,routes:{}};
for(const route of ['dense','central']){
    const frames=JSON.parse(readFileSync(root+'/frames-'+route+'/gpu-diagnostic.json','utf8'));
    const gpu=JSON.parse(readFileSync(root+'/gpu-'+route+'/gpu-diagnostic.json','utf8'));
    const rows=[...frames,...gpu];
    if(rows.some(row=>!row.passed))throw new Error('Failed benchmark record in '+route);
    const phases={};
    for(const phase of ['frames','gpu']){
        const phaseRows=rows.filter(row=>row.phase===phase);
        const groups=Object.fromEntries(variants.map(variant=>{
            const selected=phaseRows.filter(row=>row.variant===variant).map(metrics);
            const keys=['frameP95Ms','slowFraction','painterMedianMs','gpuMedianMs','backgroundGpuMedianMs'];
            return [variant,{count:selected.length,metrics:Object.fromEntries(keys.map(key=>[
                key,desc(selected.map(item=>item[key]))])),buffers:selected.at(-1)?.buffers}];
        }));
        const pairs={};
        for(const variant of variants.slice(1)){
            const paired=phaseRows.filter(row=>row.variant===variant).flatMap(row=>{
                const control=phaseRows.find(item=>item.variant==='split-original'&&item.round===row.round);
                if(!control)return [];
                const a=metrics(row),b=metrics(control);
                return [{round:row.round,...Object.fromEntries(
                    ['frameP95Ms','slowFraction','painterMedianMs','gpuMedianMs','backgroundGpuMedianMs']
                        .map(key=>[key,a[key]===null||b[key]===null?null:a[key]-b[key]]))}];
            });
            pairs[variant]={stats:Object.fromEntries(Object.keys(paired[0]??{}).filter(key=>key!=='round')
                .map(key=>[key,desc(paired.map(row=>row[key]))])),paired};
        }
        phases[phase]={groups,pairs,failures:phaseRows.filter(row=>!row.passed)
            .map(row=>({variant:row.variant,round:row.round,error:row.error}))};
    }
    output.routes[route]={phases,quality:Object.fromEntries(variants.slice(1).map(variant=>[
        variant,Object.fromEntries(['end','midpoint'].map(view=>[view,screenshotDiff(route,variant,view)]))
    ])),failures:rows.filter(row=>!row.passed).map(row=>({variant:row.variant,phase:row.phase,round:row.round,
        error:row.error}))};
}
writeFileSync(root+'/summary.json',JSON.stringify(output,null,2)+'\n');
for(const [route,data] of Object.entries(output.routes))
    console.log(route,JSON.stringify({phases:Object.fromEntries(Object.entries(data.phases).map(([phase,value])=>[
        phase,{groups:Object.fromEntries(Object.entries(value.groups).map(([variant,group])=>
            [variant,group.metrics])),pairs:Object.fromEntries(Object.entries(value.pairs).map(([variant,pair])=>
                [variant,pair.stats]))}])),quality:data.quality,failures:data.failures.length}));
