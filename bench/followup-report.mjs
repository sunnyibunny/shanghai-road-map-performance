import {existsSync,readFileSync,readdirSync,writeFileSync} from 'node:fs';
const [root='results/optimization-followup']=process.argv.slice(2);
const entries=readdirSync(root,{withFileTypes:true});
const directories=entries.filter(e=>e.isDirectory()).map(e=>e.name);
const batches=directories.filter(d=>existsSync(`${root}/${d}/statistics.json`));
const read=(dir,name)=>JSON.parse(readFileSync(`${root}/${dir}/${name}`));
const labels={task_ms:'完整任务 ms',road_ready_ms:'首屏道路 ms',whole_ready_ms:'首屏整图 ms',frame_p95_ms:'动画帧间隔 P95 ms',
    over_budget_fraction:'超预算占比',wait_ms:'停后累计等待 ms',first_road_bytes:'首屏道路 KiB',road_bytes:'全程道路 KiB',
    total_bytes:'全程总量 KiB'};
const safe=value=>String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const format=(key,n)=>n==null?'—':key.endsWith('bytes')?(n/1024).toFixed(1):
    key==='over_budget_fraction'?(n*100).toFixed(2)+'%':n.toFixed(2);
const interval=(key,s)=>s?`${format(key,s.median)} [${format(key,s.q1)}, ${format(key,s.q3)}]`:'—';
const header=(record,description)=>`<table><thead><tr><th>配置</th>${Object.values(labels).map(t=>`<th>${t}</th>`).join('')}</tr></thead><tbody>`+
    Object.entries(record).map(([k,g])=>`<tr><th>${safe(k)}</th>${Object.keys(labels).map(metric=>`<td>${interval(metric,g[metric])}</td>`).join('')}</tr>`).join('')+
    `</tbody></table><p class="note">${description}</p>`;
const links=(dir,names)=>names.filter(([file])=>existsSync(`${root}/${dir}/${file}`))
    .map(([file,label])=>`<a href="${encodeURI(dir+'/'+file)}">${safe(label)}</a>`).join(' · ');
const summaries=batches.map(dir=>{
    const data=read(dir,'statistics.json');
    const env=read(dir,'environment.json');
    const batch=read(dir,'batch.json');
    const quality=existsSync(`${root}/${dir}/quality.json`)?read(dir,'quality.json').status:null;
    const qualityText=quality?Object.entries(quality).map(([k,v])=>`${safe(k)} ${v?'通过':'未通过'}`).join('，'):'见单独的画面检查批次';
    const results=existsSync(`${root}/${dir}/z3`)?readdirSync(`${root}/${dir}/z3`).map(v=>[`z3/${v}/result.json`,v+' Z3']):[];
    const files=links(dir,[['runs.jsonl','原始数据'],['runs.csv','逐组 CSV'],['pairs.csv','逐轮配对 CSV'],
        ['statistics.json','统计 JSON'],['failures.json','失败记录'],['environment.json','环境与配置'],
        ['quality.json','画面与内容检查'],['trace-evidence.json','浏览器事件摘要'],...results]);
    const evidence=readdirSync(`${root}/${dir}`).filter(f=>f.endsWith('.png')||f.endsWith('.json.gz'));
    const source={...Object.fromEntries(Object.entries(data.pairs).map(([k,v])=>[k+' − base',v.stats])),
        ...Object.fromEntries(Object.entries(data.contrasts??{}).map(([k,v])=>[k,v.stats]))};
    return `<section id="${safe(dir)}"><h2>${safe(dir)}</h2><p>${safe(batch.mode)} · ${safe(batch.routeName)} · DPR ${env.deviceScaleFactor} · ${data.rounds}/${batch.requested} 个有效比较轮</p>
<p>${files}</p><p>质量检查。${qualityText}。</p>
<div class="scroll">${header(data.groups,'各配置中位数 [Q1, Q3]。')}</div>
<div class="scroll">${header(source,'同轮前者减后者，负值代表该指标下降。')}</div>
${evidence.length?`<details><summary>截图与浏览器轨迹（${evidence.length}）</summary><p>${links(dir,evidence.map(f=>[f,f]))}</p></details>`:''}</section>`;
}).join('');
const line=(dir,names)=>{const found=links(dir,names);return found?`<li>${safe(dir)} · ${found}</li>`:'';};
const extra=directories.map(dir=>{
    if(dir.startsWith('baseline'))return line(dir,[['comparison.json','上海旧入口基线'],['runs.jsonl','原始数据']]);
    if(dir.startsWith('a-visibility'))return line(dir,[['visibility.json','缩放与道路 ID 证据'],
        ['filter-center-9.99.png','过滤 9.99 级'],['filter-center-10.png','过滤 10 级'],['filter-outer-12.png','临港 12 级']]);
    if(dir.startsWith('c-gpu'))return line(dir,[['gpu-diagnostic.json','WebGL 查询与受控恢复'],['forced-restored.png','恢复截图']]);
    return '';
}).join('')+line('.',entries.filter(e=>/^(tile-audit|selection).*\.json$/.test(e.name)).map(e=>[e.name,e.name]));
writeFileSync(root+'/report.html',`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>上海路网 A、B、C 追加实验</title>
<style>body{margin:0;background:#f5f7fb;color:#18283f;font:16px/1.55 system-ui,sans-serif}main{max-width:1480px;margin:auto;padding:28px}section{background:white;border:1px solid #ccd6e5;margin:28px 0;padding:20px;border-radius:8px}a{color:#07518d;margin-right:.35em}nav a{display:inline-block;margin:.2em .7em .2em 0}table{border-collapse:collapse;width:100%;font-size:14px;font-variant-numeric:tabular-nums}td,th{text-align:left;padding:7px;border-bottom:1px solid #dce4ed;white-space:nowrap}thead{background:#e9f1f9}.scroll{overflow-x:auto;margin:16px 0}.note{color:#435570}summary{cursor:pointer}</style>
<main><h1>上海路网 A、B、C 追加实验</h1>
<p><a href="../../docs/05-report.md">项目报告与结论</a> · <a href="../../README.md">复现说明</a></p>
<nav>${batches.map(d=>`<a href="#${safe(d)}">${safe(d)}</a>`).join('')}</nav>
<ul>${extra}</ul>${summaries}</main></html>\n`);
