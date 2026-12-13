import {readFileSync,writeFileSync} from 'node:fs';
import {PNG} from 'pngjs';

const [root='results/optimization-diagnostics']=process.argv.slice(2);
const read=name=>JSON.parse(readFileSync(root+'/'+name));
const q=(values,p=.5)=>{
    const a=values.slice().sort((x,y)=>x-y);
    if(!a.length)return null;
    const idx=(a.length-1)*p;
    return a[Math.floor(idx)]*(1-idx%1)+a[Math.ceil(idx)]*(idx%1);
};
const summary=values=>({n:values.length,median:q(values),q1:q(values,.25),q3:q(values,.75)});
const gpu=read('c-large/gpu-diagnostic.json');
const phases={};
for(const phase of ['gpu','frames']){
    const rows=gpu.filter(r=>r.phase===phase&&r.passed);
    for(const row of rows){
        const samples=row.checkpoints.flatMap(c=>c.motion.frames);
        const budget=q(row.warm);
        row.metric={p95:q(samples,.95),slow:samples.filter(v=>v>budget*1.25).length/samples.length,
            gpu:q(row.stats.samples.map(s=>s.ms)),samples:row.stats.samples.length};
    }
    const groups={};
    for(const strategy of ['original','light','fixed']){
        const runs=rows.filter(r=>r.resolution===strategy);
        groups[strategy]={buffer:runs[0]?.checkpoints[0].buffer,n:runs.length,
            p95:summary(runs.map(r=>r.metric.p95)),slow:summary(runs.map(r=>r.metric.slow)),
            gpu:summary(runs.map(r=>r.metric.gpu).filter(Number.isFinite)),samples:runs.reduce((n,r)=>n+r.metric.samples,0)};
        if(strategy!=='original'){
            const pairs=runs.flatMap(r=>{
                const base=rows.find(b=>b.resolution==='original'&&b.round===r.round);
                if(!base)return [];
                return [{round:r.round,p95:r.metric.p95-base.metric.p95,slow:r.metric.slow-base.metric.slow,
                    gpu:r.metric.gpu==null||base.metric.gpu==null?null:r.metric.gpu-base.metric.gpu}];
            });
            groups[strategy].pairs=pairs;
        }
    }
    phases[phase]=groups;
}
const img=strategy=>PNG.sync.read(readFileSync(root+'/c-large/'+strategy+'-dense-return.png'));
const a=img('original');
const quality={};
for(const strategy of ['light','fixed']){
    const b=img(strategy);
    if(a.width!==b.width||a.height!==b.height)throw new Error('DPR screenshot dimensions differ');
    let strong=0,sum=0;
    const offset=128*a.width*4;
    for(let i=offset;i<a.data.length;i+=4){
        const d=Math.max(Math.abs(a.data[i]-b.data[i]),Math.abs(a.data[i+1]-b.data[i+1]),Math.abs(a.data[i+2]-b.data[i+2]));
        strong+=Number(d>16);
        sum+=d;
    }
    const pixels=a.width*(a.height-128);
    const frames=gpu.filter(r=>r.phase==='frames'&&r.resolution==='original'&&r.passed);
    const station=frames.flatMap(a=>{
        const b=gpu.find(r=>r.phase==='frames'&&r.resolution===strategy&&r.round===a.round&&r.passed);
        if(!b)return [];
        return a.checkpoints.map((x,index)=>({round:a.round,index,
            labelsLost:x.labels.filter(label=>!b.checkpoints[index].labels.includes(label)),
            roadCountDifference:b.checkpoints[index].roads-x.roads}));
    });
    quality[strategy]={strongFraction:strong/pixels,meanMaxDelta:sum/pixels,station};
}
const expressions=read('b-trace/expression-cost.json');
const bRepeated=read('b-repeated/statistics.json');
const b={micro:{roads:expressions.roads,evaluations:expressions.evaluationsPerSample,
    base:summary(expressions.rows.map(r=>r.base.ms)),match:summary(expressions.rows.map(r=>r.match.ms)),
    delta:summary(expressions.rows.map(r=>r.deltaMs))},repeated:bRepeated.pairs.match.stats,
    quality:read('b-trace/quality.json').status};
writeFileSync(root+'/summary.json',JSON.stringify({
    a:{requests:read('a-diagnostic/statistics.json'),prefetch:read('a-prefetch/statistics.json')},
    b,c:{phases,quality,failed:gpu.filter(r=>!r.passed)}
},null,2));
