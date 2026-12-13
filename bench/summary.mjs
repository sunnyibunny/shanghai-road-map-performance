import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';

const input = process.argv[2] ?? 'results/raw/formal-r1/runs.jsonl';
const directory = process.argv[3] ?? 'results/summary';
const rows = readFileSync(input, 'utf8').trim().split('\n').map(JSON.parse);
mkdirSync(directory, {recursive:true});
const save = (name, data) => writeFileSync(`${directory}/${name}`, data);
const fields = ['ready_ms','frame_p95_ms','slow_frames_gt_33ms','request_count','new_urls','transfer_bytes','encoded_body_bytes'];
const variants = ['baseline','A','B','AB'];
function quantile(sorted, probability) {
    const index = (sorted.length - 1) * probability;
    const lower = Math.floor(index);
    return sorted[lower] + (sorted[Math.ceil(index)] - sorted[lower]) * (index - lower);
}
function describe(values) {
    if (!values.length) return null;
    const sorted = [...values].sort((a,b) => a-b);
    return {n:values.length, q1:quantile(sorted,.25), median:quantile(sorted,.5), q3:quantile(sorted,.75)};
}
const stats = {};
const paired = {};
for (const scenario of new Set(rows.map(row => row.scenario))) {
    const samples = rows.filter(row => row.scenario === scenario);
    stats[scenario] = {};
    for (const variant of variants) {
        const all = samples.filter(row => row.variant === variant);
        const valid = all.filter(row => row.status === 'ok');
        const metrics = Object.fromEntries(fields.map(field =>
            [field, describe(valid.map(row => row[field]).filter(Number.isFinite))]));
        stats[scenario][variant] = {success:valid.length, failures:all.length-valid.length, ...metrics};
    }
    const metric = scenario === 'hot' ? 'frame_p95_ms' : 'ready_ms';
    paired[scenario] = {};
    for (const [control, treatment] of [['baseline','A'],['baseline','B'],['baseline','AB'],['A','AB'],['B','AB']]) {
        const controlRows = samples.filter(row => row.variant === control && row.status === 'ok');
        const pairs = controlRows.flatMap(row => {
            const match = samples.find(other => other.round === row.round && other.variant === treatment && other.status === 'ok');
            return match ? [[row[metric], match[metric]]] : [];
        });
        const medControl = stats[scenario][control][metric]?.median;
        const medTreatment = stats[scenario][treatment][metric]?.median;
        paired[scenario][`${control}->${treatment}`] = {
            difference_ms:describe(pairs.map(([a,b]) => b-a)),
            median_speedup:medTreatment > 0 ? medControl/medTreatment : null
        };
    }
}
const columns = ['id','scenario','round','variant','order','started_utc','status',...fields,'error'];
const csvCell = value => value == null ? '' : '"' + String(value).replaceAll('"','""') + '"';
save('runs.csv', columns.join(',')+'\n'+rows.map(row => columns.map(field => csvCell(row[field])).join(',')).join('\n')+'\n');
save('statistics.json', JSON.stringify({input, stats, paired},null,2));
save('failures.json', JSON.stringify(rows.filter(row => row.status !== 'ok' || row.trace_error),null,2));
const title = {cold_overview:'冷启动 · 总览',cold_square:'冷启动 · 人民广场',hot:'热态 · 帧间隔 P95',cross:'跨区 · 相机停止后'};
const svg = ['<svg xmlns="http://www.w3.org/2000/svg" width="860" height="570" viewBox="0 0 860 570">',
    '<rect width="860" height="570" fill="#f3f6f7"/>',
    '<g fill="#203640" font-family="Segoe UI, Microsoft YaHei, sans-serif">',
    '<text x="26" y="36" font-size="21" font-weight="bold">上海路网实验 · 延迟中位数与四分位区间（ms）</text>'];
Object.entries(stats).forEach(([scenario, groups], index) => {
    const metric = scenario === 'hot' ? 'frame_p95_ms' : 'ready_ms';
    const results = variants.map(variant => groups[variant][metric]);
    const max = Math.max(1,...results.map(result => result?.q3 ?? 0)) * 1.08;
    const x = 26 + (index % 2)*419;
    const y = 60 + Math.floor(index / 2)*248;
    const scale = value => x + 84 + value/max*230;
    svg.push(`<rect x="${x}" y="${y}" width="388" height="226" rx="8" fill="#fff"/>`,
        `<text x="${x+15}" y="${y+29}" font-size="16">${title[scenario]}</text>`,
        `<text x="${x+84}" y="${y+213}" font-size="12">0</text>`,
        `<text x="${x+315}" y="${y+213}" text-anchor="end" font-size="12">${max.toFixed(1)}</text>`);
    variants.forEach((variant,i) => {
        const row = y + 62 + i*42;
        const result = results[i];
        svg.push(`<text x="${x+15}" y="${row+4}" font-size="13">${variant}</text>`);
        if (!result) return;
        svg.push(`<rect x="${scale(0)}" y="${row-8}" width="${scale(result.median)-scale(0)}" height="16" fill="#b9dce6"/>`,
            `<line x1="${scale(result.q1)}" x2="${scale(result.q3)}" y1="${row}" y2="${row}" stroke="#204e67" stroke-width="2"/>`,
            `<circle cx="${scale(result.median)}" cy="${row}" r="4" fill="#204e67"/>`,
            `<text x="${x+370}" y="${row+4}" text-anchor="end" font-size="12">${result.median.toFixed(1)}</text>`);
    });
});
save('latency.svg', [...svg,'</g></svg>'].join('\n'));
console.table(Object.entries(stats).flatMap(([scenario, groups]) => variants.map(variant => {
    const row = groups[variant];
    const primary = row[scenario === 'hot' ? 'frame_p95_ms' : 'ready_ms'];
    return {scenario, variant, n:row.success, median:primary?.median.toFixed(1), q1:primary?.q1.toFixed(1),
        q3:primary?.q3.toFixed(1), bytes:row.transfer_bytes?.median, requests:row.request_count?.median};
})));
