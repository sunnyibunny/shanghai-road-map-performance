import {readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';

const [directory] = process.argv.slice(2);
if (!directory) throw new Error('Usage: node bench/gpu-summary.mjs <GPU formal or smoke batch>');
const read = name => readFileSync(join(directory,name),'utf8').trim().split('\n').map(JSON.parse);
const save = (name,value) => writeFileSync(join(directory,name),JSON.stringify(value,null,2));
const rows = read('runs.jsonl');
const attempts = read('rounds.jsonl');
const group = row => `${row.backend}-${row.style}`;
const groups = ['software-split','software-merged','hardware-split','hardware-merged'];
const valid = rows.filter(row => row.round_accepted && row.status === 'ok');
const describe = array => {
    if (!array.length) return null;
    const sorted = array.slice().sort((a,b) => a-b);
    const q = p => {
        const i = (sorted.length-1)*p;
        return sorted[Math.floor(i)]+(sorted[Math.ceil(i)]-sorted[Math.floor(i)])*(i%1);
    };
    return {n:sorted.length,median:q(.5),q1:q(.25),q3:q(.75)};
};
const stats = Object.fromEntries(groups.map(name => {
    const samples = valid.filter(r => group(r) === name);
    return [name,{p95_ms:describe(samples.map(r => r.frame_p95_ms)),
        frame_samples:describe(samples.map(r => r.frame_samples)),slow_frames:describe(samples.map(r => r.slow_frames_gt_33ms)),
        motion_ms:describe(samples.map(r => r.motion.motionEnd-r.motion.start)),
        render_count:describe(samples.map(r => r.motion.renderCount))}];
}));
const per_round = attempts.filter(a => a.accepted).map(({round,attempt}) => {
    const samples = valid.filter(r => r.round === round && r.attempt === attempt);
    const v = Object.fromEntries(samples.map(r => [group(r),r.frame_p95_ms]));
    const split = v['hardware-split']-v['software-split'];
    const merged = v['hardware-merged']-v['software-merged'];
    const software = v['software-merged']-v['software-split'];
    const hardware = v['hardware-merged']-v['hardware-split'];
    if (samples.length !== 4 || [split,merged,software,hardware].some(n => !Number.isFinite(n))) {
        throw new Error(`Incomplete accepted round ${round}`);
    }
    return {round,attempt,hardware_minus_software_split:split,hardware_minus_software_merged:merged,
        merged_minus_split_software:software,merged_minus_split_hardware:hardware,interaction:hardware-software};
});
const keys = ['hardware_minus_software_split','hardware_minus_software_merged','merged_minus_split_software',
    'merged_minus_split_hardware','interaction'];
const paired = Object.fromEntries(keys.map(key => [key,describe(per_round.map(r => r[key]))]));
save('statistics.json',{stats,paired,per_round});
save('failures.json',{rounds:attempts.filter(a => !a.accepted),
    records:rows.filter(r => r.status !== 'ok' || r.trace_error || !r.round_accepted)});
const columns = ['round','attempt','global_order','backend','style','status','round_accepted','frame_p95_ms',
    'frame_samples','slow_frames_gt_33ms','request_count','transfer_bytes','error'];
writeFileSync(join(directory,'runs.csv'),[columns.join(','),...rows.map(r => columns.map(k =>
    r[k] == null ? '' : '"'+String(r[k]).replaceAll('"','""')+'"').join(','))].join('\n')+'\n');

const max = Math.max(1,...Object.values(stats).map(s => s.p95_ms?.q3 ?? 0))*1.1;
const x = ms => 220 + ms/max*474;
const svg = ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 830 335" width="830" height="335">',
    '<rect width="830" height="335" fill="#f3f6f7"/>',
    '<g fill="#203640" font-family="Segoe UI, Microsoft YaHei, sans-serif">',
    '<text x="24" y="35" font-size="21" font-weight="bold">热态 P95 帧间隔 · 中位数与四分位区间（ms）</text>',
    `<text x="220" y="313" font-size="12">0</text><text x="695" y="313" text-anchor="end" font-size="12">${max.toFixed(1)}</text>`];
const labels = ['SwiftShader · 分类','SwiftShader · 合并','硬件 WebGL · 分类','硬件 WebGL · 合并'];
groups.forEach((key,index) => {
    const r = stats[key].p95_ms;
    const y = 83+58*index;
    svg.push(`<text x="24" y="${y+5}" font-size="16">${labels[index]}</text>`);
    if (!r) return;
    svg.push(`<rect x="220" y="${y-10}" width="${x(r.median)-220}" height="20" fill="${index<2?'#c9dce9':'#8cc9be'}"/>`,
        `<line x1="${x(r.q1)}" x2="${x(r.q3)}" y1="${y}" y2="${y}" stroke="#233e57" stroke-width="3"/>`,
        `<circle cx="${x(r.median)}" cy="${y}" r="5" fill="#233e57"/>`,
        `<text x="717" y="${y+5}" font-size="15">${r.median.toFixed(1)}  (n=${r.n})</text>`);
});
writeFileSync(join(directory,'latency.svg'), [...svg,'</g></svg>'].join('\n'));
console.table(Object.fromEntries(groups.map(name => [name,{...stats[name].p95_ms,
    samples:stats[name].frame_samples?.median}])));
console.table(paired);
