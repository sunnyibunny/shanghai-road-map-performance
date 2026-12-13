import {readFileSync,writeFileSync} from 'node:fs';

const [dir] = process.argv.slice(2);
if (!dir) throw new Error('Usage: node bench/full-map-summary.mjs <full-map batch>');
const read = name => readFileSync(`${dir}/${name}`,'utf8').trim().split('\n').map(JSON.parse);
const save = (name,data) => writeFileSync(`${dir}/${name}`,JSON.stringify(data,null,2));
const attempts = read('rounds.jsonl');
const rows = read('runs.jsonl');
const valid = rows.filter(r=>r.valid_round&&r.status==='ok');
const variants = ['software-geojson','software-mvt','hardware-geojson','hardware-mvt'];
const fields = ['road_ready_ms','whole_ready_ms','task_ms','frame_p95_ms','frame_samples','animation_ms','wait_ms','font_ready_ms'];
const metrics = ['road_ready_ms','whole_ready_ms','task_ms','frame_p95_ms'];
const key = r => r.backend+'-'+r.source;
function describe(values) {
    if (!values.length) return null;
    const sorted = values.slice().sort((a,b)=>a-b);
    const at = p => {const t=(sorted.length-1)*p; return sorted[Math.floor(t)]*(1-t%1)+sorted[Math.ceil(t)]*(t%1);};
    return {n:sorted.length,median:at(.5),q1:at(.25),q3:at(.75),min:sorted[0],max:sorted.at(-1)};
}
const resources = ['roads','background','glyph_font','page'];
const stats = Object.fromEntries(variants.map(variant=>{
    const ls = valid.filter(r=>key(r)===variant);
    return [variant,{...Object.fromEntries(fields.map(f=>[f,describe(ls.map(r=>r[f]))])),
        total_bytes:describe(ls.map(r=>Object.values(r.transfer).reduce((sum,k)=>sum+k.bytes,0))),
        ready_gap_ms:describe(ls.map(r=>r.whole_ready_ms-r.road_ready_ms)),
        checkpoints:Object.fromEntries((ls[0]?.checkpoints.slice(1)??[]).map((p,i)=>[p.point,
            describe(ls.map(r=>r.checkpoints[i+1].arrival_wait_ms))])),
        transfer:Object.fromEntries(['first_transfer','transfer'].map(phase=>[phase,
            Object.fromEntries(resources.map(k=>[k,Object.fromEntries(['bytes','requests','aborted']
                .map(m=>[m,describe(ls.map(r=>r[phase][k][m]))]))]))]))}];
}));
const comparisons = {
    A_software:[0,1], A_hardware:[2,3], C_geojson:[0,2], C_mvt:[1,3], AC:[0,3]
};
const per_round = attempts.filter(a=>a.valid).map(a=>{
    const found = variants.map(v=>valid.find(r=>r.round===a.round&&r.attempt===a.attempt&&key(r)===v));
    if(found.some(r=>!r)) throw new Error('Incomplete valid round '+a.round);
    const comparisonsByMetric = Object.fromEntries(metrics.map(metric=>{
        const values = found.map(r=>r[metric]);
        const diff = Object.fromEntries(Object.entries(comparisons).map(([name,[control,treatment]])=>
            [name,values[treatment]-values[control]]));
        diff.interaction = diff.A_hardware-diff.A_software;
        return [metric,diff];
    }));
    return {round:a.round,attempt:a.attempt,comparisons:comparisonsByMetric};
});
const paired = Object.fromEntries(metrics.map(metric=>[metric,Object.fromEntries([...Object.keys(comparisons),'interaction']
    .map(name=>[name,describe(per_round.map(r=>r.comparisons[metric][name]))]))]));
save('statistics.json',{stats,paired,per_round});
save('failures.json',{rounds:attempts.filter(r=>!r.valid),runs:rows.filter(r=>!r.valid_round)});
const cols = ['id','round','attempt','order','backend','source','status','valid_round',...fields,'error'];
const cell = x => x==null?'':'"'+String(x).replaceAll('"','""')+'"';
writeFileSync(`${dir}/runs.csv`,[cols.join(','),...rows.map(r=>cols.map(c=>cell(r[c])).join(','))].join('\n')+'\n');
const labels = ['首屏道路就绪','首屏整图就绪','完整任务','动画帧间隔 P95'];
const groupNames = ['基线','仅 A','仅 C','A+C'];
const svg = ['<svg xmlns="http://www.w3.org/2000/svg" width="900" height="570" viewBox="0 0 900 570">',
    '<rect width="900" height="570" fill="#edf3f5"/><g fill="#203640" font-family="Segoe UI, Microsoft YaHei, sans-serif">',
    '<text x="22" y="35" font-size="21">全地图连续任务 · 中位数与四分位区间（ms）</text>'];
metrics.forEach((metric,i)=>{
    const x=22+437*(i%2), y=58+248*Math.floor(i/2);
    const top=Math.max(1,...variants.map(v=>stats[v][metric]?.q3??0))*1.1;
    const scale=value=>x+75+255*value/top;
    svg.push(`<rect x="${x}" y="${y}" width="417" height="225" rx="8" fill="white"/>`,
        `<text x="${x+16}" y="${y+28}" font-size="15">${labels[i]}</text>`);
    variants.forEach((variant,j)=>{
        const v=stats[variant][metric], yy=y+62+39*j;
        svg.push(`<text x="${x+16}" y="${yy+4}" font-size="12">${groupNames[j]}</text>`);
        if(!v)return;
        svg.push(`<rect x="${scale(0)}" y="${yy-7}" width="${scale(v.median)-scale(0)}" height="14" fill="${j<2?'#bed8e8':'#93ccbd'}"/>`,
            `<line x1="${scale(v.q1)}" x2="${scale(v.q3)}" y1="${yy}" y2="${yy}" stroke="#24455b" stroke-width="2"/>`,
            `<circle cx="${scale(v.median)}" cy="${yy}" r="4" fill="#24455b"/>`,
            `<text x="${x+402}" y="${yy+4}" text-anchor="end" font-size="12">${v.median.toFixed(1)}</text>`);
    });
});
writeFileSync(`${dir}/metrics.svg`,[...svg,'</g></svg>'].join('\n'));
console.table(Object.fromEntries(variants.map(v=>[v,Object.fromEntries(fields.map(f=>[f,stats[v][f]?.median]))])));
