import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {PNG} from 'pngjs';

const root=process.argv[2]??'results/power-mode-replay';
const modes={balanced:'00000000-0000-0000-0000-000000000000',
    efficiency:'961cc777-2547-4f9d-8174-7d86181b8a7a',performance:'ded574b5-45a0-4f42-8737-46345c09c238'};
const groupsWanted={'frames-dense':6,'frames-central':3,'gpu-dense':3};
const log=readFileSync(root+'/power.jsonl','utf8').replace(/^\uFEFF/,'').trim().split(/\r?\n/).map(JSON.parse);
const quantile=(values,p=.5)=>{
    const sorted=values.filter(Number.isFinite).sort((a,b)=>a-b);
    if(!sorted.length)return null;
    const n=(sorted.length-1)*p,i=Math.floor(n);
    return sorted[i]+(sorted[Math.ceil(n)]-sorted[i])*(n-i);
};
const spread=values=>({median:quantile(values),q1:quantile(values,.25),q3:quantile(values,.75)});
const first=log[0],restored=log.at(-1);
assert.equal(first.event,'initial');
assert.equal(restored.event,'restored');
for(const k of ['configured','effective'])assert.equal(restored.state[k],first.state[k]);
const rows=log.filter(x=>x.event==='run').map(entry=>{
    assert.equal(entry.exitCode,0);
    for(const state of [entry.before,entry.after]){
        assert.equal(state.ac,1);
        assert.equal(state.configured,modes[entry.mode]);
        assert.equal(state.effective,modes[entry.mode]);
    }
    const [row]=JSON.parse(readFileSync(root+'/'+entry.case+'/gpu-diagnostic.json','utf8'));
    assert.ok(row.passed && /Iris\(R\) Xe/.test(row.renderer.renderer), entry.case);
    assert.equal(row.variant,'split-original');
    assert.equal(row.phase,entry.phase);
    assert.equal(row.routeName,entry.route);
    assert.equal(row.resolution,'original');
    assert.equal(row.replay,'hot');
    assert.equal(row.dpr,2);
    if(entry.phase==='gpu')assert.ok(row.stats.supported&&!row.stats.disjoint&&row.stats.samples.length,entry.case);
    const frames=row.checkpoints.flatMap(c=>c.motion.frames.slice(1));
    const budget=quantile(row.warm);
    assert.ok(frames.length>0&&budget>0);
    const inMotion=at=>row.checkpoints.some(c=>at>=c.motion.start&&at<=c.motion.motionEnd);
    const gpu=row.stats.samples.filter(s=>inMotion(s.at)).map(s=>s.ms);
    return {...entry,renderer:row.renderer.renderer,buffer:row.checkpoints[0].buffer,
        content:row.checkpoints.map(c=>[c.roads,c.roadIds,c.labels]),metrics:{
            p95:quantile(frames,.95),slow:frames.filter(x=>x>budget*1.25).length/frames.length,
            fixedSlow:frames.filter(x=>x>16.7*1.25).length/frames.length,budget,
            frames:frames.length,painter:quantile(row.painterSpans.map(([a,b])=>b-a)),
            gpuMedian:quantile(gpu),gpuP95:quantile(gpu,.95),gpuSamples:gpu.length
        }};
});
assert.equal(rows.length,36);
assert.equal(new Set(rows.map(r=>r.renderer)).size,1);
assert.equal(new Set(rows.map(r=>r.buffer.join())).size,1);
const result={initial:first,restored,renderer:rows[0].renderer,buffer:rows[0].buffer,batches:{}};
for(const [key,rounds] of Object.entries(groupsWanted)){
    const chosen=rows.filter(r=>r.phase+'-'+r.route===key);
    const control=chosen.filter(r=>r.mode==='balanced');
    const fields=Object.keys(chosen[0].metrics).filter(k=>Number.isFinite(chosen[0].metrics[k]));
    const conditions={};
    const contentDiffs=[];
    for(const mode of Object.keys(modes)){
        const group=chosen.filter(r=>r.mode===mode);
        assert.equal(group.length,rounds);
        const byRound=group.map(item=>{
            const b=control.find(c=>c.round===item.round);
            if(JSON.stringify(item.content)!==JSON.stringify(b.content))contentDiffs.push(item.case);
            return {round:item.round,metrics:item.metrics,case:item.case,difference:Object.fromEntries(fields.map(f=>[
                f,item.metrics[f]-b.metrics[f]
            ]))};
        });
        conditions[mode]={byRound,metrics:Object.fromEntries(fields.map(f=>[f,spread(group.map(r=>r.metrics[f]))])),
            paired:Object.fromEntries(fields.map(f=>[f,spread(byRound.map(r=>r.difference[f]))]))};
    }
    result.batches[key]={conditions,contentDiffs};
}
for(const route of ['dense','central']){
    const png=mode=>PNG.sync.read(readFileSync(root+'/frames-'+route+'-1-'+mode+'/split-original-'+route+'-return.png'));
    const baseline=png('balanced');
    const comparisons={};
    for(const mode of ['efficiency','performance']){
        const other=png(mode);
        assert.equal(other.width,baseline.width);
        assert.equal(other.height,baseline.height);
        let changed=0,strong=0;
        for(let i=baseline.width*128*4;i<baseline.data.length;i+=4){
            const delta=Math.max(Math.abs(baseline.data[i]-other.data[i]),
                Math.abs(baseline.data[i+1]-other.data[i+1]),Math.abs(baseline.data[i+2]-other.data[i+2]));
            if(delta)changed++;
            if(delta>16)strong++;
        }
        comparisons[mode]={changed,strong,pixels:baseline.width*(baseline.height-128)};
    }
    result.batches['frames-'+route].screenshots=comparisons;
}
writeFileSync(root+'/summary.json',JSON.stringify(result,null,2)+'\n');
