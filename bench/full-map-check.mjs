import {readFileSync,writeFileSync} from 'node:fs';
import {PNG} from 'pngjs';

const [dir] = process.argv.slice(2);
if(!dir)throw new Error('Usage: node bench/full-map-check.mjs <full-map pilot or trace batch>');
const rows=readFileSync(dir+'/runs.jsonl','utf8').trim().split('\n').map(JSON.parse);
if(rows.length!==4 || rows.some(r=>!r.valid_round))throw new Error('Four valid runs required');
const picture = (r,p) => PNG.sync.read(readFileSync(`${dir}/${r.id}-${p}.png`));
const reference=rows[0];
const comparisons=[];
for(const cp of reference.checkpoints){
    const base=picture(reference,cp.point);
    for(const row of rows){
        const found=row.checkpoints.find(p=>p.point===cp.point);
        const image=picture(row,cp.point);
        if(image.width!==base.width || image.height!==base.height)throw new Error('Different raster size');
        let strong=0,sum=0;
        for(let i=0;i<base.data.length;i+=4){
            const delta=Math.max(Math.abs(base.data[i]-image.data[i]),Math.abs(base.data[i+1]-image.data[i+1]),
                Math.abs(base.data[i+2]-image.data[i+2]));
            strong+=Number(delta>16);
            sum+=delta;
        }
        const pixels=base.width*base.height;
        const originalRoads=new Set(cp.content.roadIds);
        const observedRoads=new Set(found.content.roadIds);
        const roadLost=[...originalRoads].filter(id=>!observedRoads.has(id));
        const roadAdded=[...observedRoads].filter(id=>!originalRoads.has(id));
        const allKeys=new Set([...Object.keys(cp.content.themes),...Object.keys(found.content.themes)]);
        const themeDelta=Object.fromEntries([...allKeys].map(k=>[k,(found.content.themes[k]??0)-(cp.content.themes[k]??0)]));
        const labelsLost=cp.content.labels.filter(l=>!found.content.labels.includes(l));
        const labelsAdded=found.content.labels.filter(l=>!cp.content.labels.includes(l));
        const passed=!roadLost.length&&!roadAdded.length&&Object.entries(cp.content.categories)
            .every(([k,n])=>found.content.categories[k]===n)&&strong/pixels<.02&&sum/pixels<2;
        comparisons.push({point:cp.point,id:row.id,roads:found.content.roads,themeDelta,labelsLost,labelsAdded,roadLost,
            roadAdded,strong,pixels,meanMaxChannelDelta:sum/pixels,passed});
    }
}
writeFileSync(dir+'/comparison.json',JSON.stringify(comparisons,null,2));
console.table(comparisons.map(r=>({point:r.point,id:r.id,roads:r.roads,strong:r.strong,
    mean:r.meanMaxChannelDelta.toFixed(3),passed:r.passed})));
if(comparisons.some(r=>!r.passed))process.exitCode=1;
