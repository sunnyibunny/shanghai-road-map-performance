import {copyFileSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {PNG} from 'pngjs';

const [suite,dir]=process.argv.slice(2);
const limits=JSON.parse(readFileSync('bench/followup-acceptance.json')).quality;
const rows=readFileSync(dir+'/runs.jsonl','utf8').trim().split('\n').map(JSON.parse).filter(r=>r.valid_round);
const reference=rows.find(r=>r.variant==='base');
if(!reference)throw new Error('No valid detailed baseline');
const screenshot=(r,p)=>PNG.sync.read(readFileSync(`${dir}/${r.id}-${p}.png`));
const comparisons=[];
const hypotheses={};
for(const row of rows.filter(r=>r!==reference)){
    if(['B','expression'].includes(suite)){
        const dest=dir+'/z3/'+row.variant;
        mkdirSync(dest,{recursive:true});
        copyFileSync('web/roads.json',dest+'/roads.json');
        writeFileSync(dest+'/split.json',JSON.stringify(reference.roadStyle,null,2));
        writeFileSync(dest+'/merged.json',JSON.stringify(row.roadStyle,null,2));
        const solver=spawnSync(process.env.SHANGHAI_PYTHON??'.venv/Scripts/python.exe',
            ['bench/verify-style-rules.py',dest,...(
                suite==='expression'?['--same-layout']:row.variant==='merged'?[]:['--candidate'])],{encoding:'utf8'});
        writeFileSync(dest+'/solver.log',solver.stdout+(solver.stderr??'')+(solver.error?.message??''));
        hypotheses[row.variant]=solver.status===0;
    }
    for(const cp of reference.checkpoints){
        const point=cp.point;
        const actual=row.checkpoints.find(p=>p.point===point);
        const before=screenshot(reference,point);
        const after=screenshot(row,point);
        if(before.width!==after.width||before.height!==after.height)throw new Error('Rasters differ in dimensions');
        const top=Math.ceil(before.height/800*limits.mapTopCropCss);
        let sum=0,strong=0;
        for(let i=top*before.width*4;i<before.data.length;i+=4){
            const delta=Math.max(Math.abs(before.data[i]-after.data[i]),Math.abs(before.data[i+1]-after.data[i+1]),
                Math.abs(before.data[i+2]-after.data[i+2]));
            sum+=delta;
            strong+=Number(delta>limits.strongChannelDelta);
        }
        const pixels=before.width*(before.height-top);
        const a=new Set(cp.content.roadIds);
        const b=new Set(actual.content.roadIds);
        const lost=[...a].filter(id=>!b.has(id));
        const added=[...b].filter(id=>!a.has(id));
        const classesMatch=Object.keys(cp.content.categories).sort().join()===Object.keys(actual.content.categories).sort().join();
        const smallGeometryChange=suite==='A'&&cp.content.camera.zoom<12&&['simplify','combined','selected'].includes(row.variant);
        const allowable=smallGeometryChange?limits.lowZoomSimplifiedRoadIdDifferenceAtMost:limits.otherRoadIdDifferenceAtMost;
        const labelsLost=cp.content.labels.filter(label=>!actual.content.labels.includes(label));
        comparisons.push({point,variant:row.variant,lost,added,classesMatch,labelsLost,strongFraction:strong/pixels,
            meanMaxDelta:sum/pixels,image:`${row.id}-${point}.png`,
            passed:classesMatch&&(lost.length+added.length)/a.size<=allowable&&strong/pixels<limits.strongPixelFractionBelow&&
                sum/pixels<limits.meanMaxChannelDeltaBelow});
    }
}
const status=Object.fromEntries(rows.filter(r=>r!==reference).map(r=>[r.variant,
    hypotheses[r.variant]!==false&&comparisons.filter(c=>c.variant===r.variant).every(c=>c.passed)]));
writeFileSync(dir+'/quality.json',JSON.stringify({status,hypotheses,comparisons},null,2));
console.table(status);
