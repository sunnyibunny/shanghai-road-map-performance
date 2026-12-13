import {readFileSync, writeFileSync} from 'node:fs';

const rows = readFileSync(process.argv[2] ?? 'results/traces/diagnostic-r1/runs.jsonl','utf8')
    .trim().split('\n').map(JSON.parse).filter(row => row.status === 'ok');
const output = process.argv[3] ?? 'results/summary/waterfall.svg';
const positions = rows.filter(row => row.variant === 'baseline' || row.variant === 'A');
const svg = ['<svg xmlns="http://www.w3.org/2000/svg" width="930" height="670">',
    '<rect width="930" height="670" fill="#f3f6f7"/>',
    '<g font-family="Segoe UI, Microsoft YaHei, sans-serif" fill="#203640">',
    '<text x="24" y="34" font-size="21" font-weight="bold">诊断轮网络瀑布图</text>',
    '<text x="24" y="55" font-size="12">蓝条为服务器请求到响应结束，竖线为首次 idle，橙线为跨区相机停止</text>'];
const scenarios = ['cold_overview','cold_square','hot','cross'];
const titles = ['冷启动 · 总览','冷启动 · 人民广场','热态 · 初载与预跑也显示在图中','跨区 · 外滩至陆家嘴'];
scenarios.forEach((scenario,index) => {
    const runs = positions.filter(row => row.scenario === scenario);
    const max = Math.max(1,...runs.map(r => r.motion?.end ?? r.initial_idle_ms));
    const y = 85 + 145*index;
    const x = value => 150+Math.max(0,value)/max*740;
    svg.push(`<text x="24" y="${y}" font-size="16">${titles[index]}</text>`);
    for (const [n,run] of runs.entries()) {
        const py = y+24+n*50;
        svg.push(`<text x="24" y="${py+14}" font-size="13">${run.variant}</text>`,
            `<rect x="150" y="${py}" width="740" height="30" fill="#fff"/>`);
        for (const [i,req] of run.network.entries()) {
            if (req.start_ms == null) continue;
            svg.push(`<rect x="${x(req.start_ms)}" y="${py+i%10*3}" width="${Math.max(1,x(req.end_ms)-x(req.start_ms))}" height="2.6" fill="#397e9f"><title>${req.pathname} ${req.start_ms.toFixed(1)}–${req.end_ms.toFixed(1)} ms</title></rect>`);
        }
        const marker = (at,color) => svg.push(`<line x1="${x(at)}" x2="${x(at)}" y1="${py}" y2="${py+30}" stroke="${color}"/>`);
        marker(run.initial_idle_ms,'#294352');
        if (scenario === 'cross') marker(run.motion.motionEnd,'#cc671f');
    }
    svg.push(`<text x="150" y="${y+119}" font-size="11">0</text><text x="890" y="${y+119}" text-anchor="end" font-size="11">${max.toFixed(0)} ms</text>`);
});
writeFileSync(output, [...svg,'</g></svg>'].join('\n'));
