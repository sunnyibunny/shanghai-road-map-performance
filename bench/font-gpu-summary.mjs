import {existsSync,readFileSync,readdirSync,writeFileSync} from 'node:fs';
import {PNG} from 'pngjs';

const [root='results/font-gpu']=process.argv.slice(2);
const read=(d,n)=>JSON.parse(readFileSync(root+'/'+d+'/'+n));
function q(values,p=.5){
    const a=values.filter(Number.isFinite).sort((x,y)=>x-y);
    if(!a.length)return null;
    const i=(a.length-1)*p;
    return a[Math.floor(i)]*(1-i%1)+a[Math.ceil(i)]*(i%1);
}
const stats=a=>({n:a.filter(Number.isFinite).length,median:q(a),q1:q(a,.25),q3:q(a,.75)});
const keys=records=>[...new Set(records.flatMap(Object.keys))];
function summarize(rows){
    return Object.fromEntries(keys(rows).filter(k=>k!=='round').map(k=>[k,stats(rows.map(r=>r[k]))]));
}
function results(rows,variants,base,measure,extra=[]){
    const runs=rows.map(r=>({round:r.round,variant:r.variant,...measure(r)}));
    const groups=Object.fromEntries(variants.map(v=>[v,summarize(runs.filter(r=>r.variant===v))]));
    const contrasts=variants.filter(v=>v!==base).map(v=>[v,v,base]).concat(extra);
    const pairs=Object.fromEntries(contrasts.map(([label,v,ref])=>{
        const values=runs.filter(r=>r.variant===v).flatMap(r=>{
            const o=runs.find(o=>o.round===r.round&&o.variant===ref);
            if(!o)return [];
            return [{round:r.round,...Object.fromEntries(Object.keys(r).filter(k=>Number.isFinite(r[k])&&Number.isFinite(o[k]))
                .filter(k=>k!=='round').map(k=>[k,r[k]-o[k]]))}];
        });
        return [label,{values,stats:summarize(values)}];
    }));
    return {runs,groups,pairs};
}
function pixels(dir,a,b){
    const path=k=>root+'/'+dir+'/'+k+'.png';
    if(!existsSync(path(a))||!existsSync(path(b)))return null;
    const [before,after]=[a,b].map(k=>PNG.sync.read(readFileSync(path(k))));
    if(before.width!==after.width||before.height!==after.height)throw new Error('Raster size mismatch');
    const crop=before.width>2000?128:64;
    let strong=0,sum=0;
    for(let i=crop*before.width*4;i<before.data.length;i+=4){
        const d=Math.max(Math.abs(before.data[i]-after.data[i]),Math.abs(before.data[i+1]-after.data[i+1]),
            Math.abs(before.data[i+2]-after.data[i+2]));
        strong+=Number(d>16);
        sum+=d;
    }
    const n=before.width*(before.height-crop);
    return {strongFraction:strong/n,meanDelta:sum/n};
}
function quality(rows,variants,base,stops,dir,suffix){
    return Object.fromEntries(variants.filter(v=>v!==base).map(v=>[v,{
        raster:pixels(dir,base+suffix,v+suffix),
        comparisons:rows.filter(r=>r.variant===v).flatMap(r=>{
            const o=rows.find(o=>o.round===r.round&&o.variant===base);
            if(!o)return [];
            return stops(o).map((left,i)=>{
                const right=stops(r)[i];
                const b=new Set(right.labels), lostLabels=left.labels.filter(x=>!b.has(x));
                return {round:r.round,stop:i,lostLabels,roadCountDifference:right.roads-left.roads,
                    exactRoadIds:left.roadIds&&right.roadIds?JSON.stringify(left.roadIds)===JSON.stringify(right.roadIds):null};
            });
        })
    }]));
}
const output={};
for(const entry of readdirSync(root,{withFileTypes:true}).filter(e=>e.isDirectory())){
    const dir=entry.name;
    if(dir.startsWith('font')&&existsSync(root+'/'+dir+'/failures.json')){
        const rows=readFileSync(root+'/'+dir+'/runs.jsonl','utf8').trim().split('\n').map(JSON.parse);
        const valid=rows.filter(r=>r.ok);
        const variants=[...new Set(rows.map(r=>r.variant))];
        const measured=results(valid,variants,'original',r=>{
            const a=r.stops[0],b=r.stops.at(-1);
            const network=r.requests.filter(e=>e.status==='finished');
            const sum=entries=>entries.reduce((n,e)=>n+e.payloadBytes,0);
            const font=network.filter(e=>e.pathname.startsWith('/fonts/'));
            const first=a.fonts.filter(e=>/\.(ttf|woff2)/.test(e.name));
            return {whole:a.at,fontDecode:a.state.fontDecoded,roadReady:a.state.roadReady,
                backgroundLast:Math.max(...a.tileEvents.filter(e=>e.type==='sourcedata'&&e.sourceId==='reference'&&e.at<=a.at).map(e=>e.at)),
                fontBodyEnd:Math.max(...first.map(e=>e.responseEnd)),task:b.at,endWait:b.wait,
                firstFontBytes:sum(font.filter(e=>e.requestStart<=a.origin+a.at)),
                fontBytes:sum(font),taskBytes:sum(network)};
        },[['staged - subset','staged','subset']]);
        output[dir]={...measured,quality:quality(valid,variants,'original',r=>r.stops.map(s=>s.content),dir,'-final'),
            failures:rows.filter(r=>!r.ok)};
    }
    if(dir.startsWith('gpu')&&existsSync(root+'/'+dir+'/gpu-diagnostic.json')){
        const rows=read(dir,'gpu-diagnostic.json');
        const valid=rows.filter(r=>r.passed);
        const variants=[...new Set(rows.map(r=>r.variant))];
        output[dir]={...Object.fromEntries([...new Set(rows.map(r=>r.phase))].map(phase=>{
            const chosen=valid.filter(r=>r.phase===phase);
            return [phase,results(chosen,variants,'base',r=>{
                const frames=r.checkpoints.flatMap(c=>c.motion.frames);
                const budget=q(r.warm);
                return {gpu:q(r.stats.samples.map(x=>x.ms)),p95:frames.sort((a,b)=>a-b)[Math.ceil(frames.length*.95)-1],
                    slow:frames.filter(ms=>ms>budget*1.25).length/frames.length,
                    wait:r.checkpoints.reduce((n,c)=>n+c.checkedAt-c.motion.motionEnd,0),queries:r.stats.samples.length,
                    draws:r.drawCounts?q(r.drawCounts.filter(e=>r.checkpoints.some(c=>e.at>=c.motion.start&&e.at<=c.motion.motionEnd))
                        .map(e=>Object.values(e.calls).reduce((n,v)=>n+v,0))):null};
            })];
        })),quality:quality(valid.filter(r=>r.phase==='frames'),variants,'base',r=>r.checkpoints,dir,'-dense-return'),
            failures:rows.filter(r=>!r.passed)};
    }
}
writeFileSync(root+'/summary.json',JSON.stringify(output,null,2));
