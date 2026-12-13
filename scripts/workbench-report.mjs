import {existsSync,readFileSync,readdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {readJSON} from './profiles.mjs';

const escape = text=>String(text??'').replace(/[&<>"']/g,x=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[x]));
const ms = n=>Number.isFinite(n)?Number(n.toFixed(2)).toLocaleString('zh-CN'):'—';
const interval = n=>n?`${ms(n.median)} [${ms(n.q1)}–${ms(n.q3)}]`:'—';
const groups = {'software-geojson':'基线 · GeoJSON / 软件','software-mvt':'仅 A · MVT / 软件',
    'hardware-geojson':'仅 C · GeoJSON / 硬件','hardware-mvt':'A+C · MVT / 硬件'};
const metrics = {whole_ready_ms:'整图首屏',frame_p95_ms:'动画帧间隔 P95',task_ms:'完整任务',road_ready_ms:'道路首屏'};
const effects = {A_software:'软件上的瓦片收益',A_hardware:'硬件上的瓦片收益',C_geojson:'GeoJSON 上的硬件收益',
    C_mvt:'MVT 上的硬件收益',AC:'组合减基线',interaction:'瓦片收益的后端差'};
const names={summary:'配对统计 JSON',raw:'原始逐轮 JSONL',csv:'逐轮 CSV',rounds:'轮次与电源记录',preflight:'WebGL 预检',
    failures:'失败与重试',environment:'测量环境',comparison:'画面与内容校验',trace:'轨迹摘要',log:'运行日志'};
const states={completed:'已完成',partial:'部分完成',failed:'失败',cancelled:'已取消',historical:'历史结果',running:'运行中'};
const CSS = `
*{box-sizing:border-box}body{margin:0;background:#f0f3f5;color:#182f39;font:15px/1.58 "Segoe UI","Microsoft YaHei",sans-serif}
a{color:#125870}a:focus-visible,button:focus-visible,select:focus-visible,input:focus-visible{outline:3px solid #006283;outline-offset:3px}
main{max-width:1220px;margin:auto;padding:28px 20px 60px}h1{font-size:clamp(25px,4vw,36px);line-height:1.15;margin:8px 0}
h2{font-size:20px;margin-top:8px}small,.muted{color:#3f5964}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,290px),1fr));gap:16px}
.card,section{background:white;border:1px solid #d5e0e5;border-radius:12px;padding:15px 19px;margin:12px 0}.card b{font-size:23px}
.scroll{overflow:auto}table{border-collapse:collapse;width:100%;font-size:14px}caption{text-align:left;padding-bottom:8px;font-weight:600}
td,th{text-align:left;white-space:nowrap;padding:9px 10px;border-bottom:1px solid #dbe5e8}th{font-weight:650}svg{display:block;width:100%;height:auto}
.proof{display:flex;flex-wrap:wrap;gap:8px 18px}.proof img{display:block;max-width:100%;height:auto}figure{margin:0;max-width:350px}.rows small{display:block}
`;
function chart(values,title,signed=false) {
    const upper=Math.max(1,...values.flatMap(([,n])=>n?[Math.abs(n.q1),Math.abs(n.q3),Math.abs(n.median)]:[]))*1.12;
    const width=690,height=36+values.length*34;
    const a=240,b=600;
    const x=n=>signed?(a+b)/2+n/upper*(b-a)/2:a+n/upper*(b-a);
    return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${escape(title)}"><line x1="${x(0)}" y1="8" x2="${x(0)}" y2="${height-16}" stroke="#687d87"/>${values.map(([key,n],i)=>{
        const y=25+i*34;
        if(!n)return `<text x="0" y="${y}">${escape(key)}</text>`;
        const x1=Math.min(x(0),x(n.median));
        return `<text x="0" y="${y}" font-size="13">${escape(key)}</text><rect x="${x1}" y="${y-13}" width="${Math.abs(x(n.median)-x(0))}" height="12" rx="2" fill="${signed?'#9cc8dc':i>=2?'#80c6b7':'#9cc8dc'}"/><line x1="${x(n.q1)}" x2="${x(n.q3)}" y1="${y-7}" y2="${y-7}" stroke="#173c50" stroke-width="2"/><circle cx="${x(n.median)}" cy="${y-7}" r="3" fill="#173c50"/><text x="${width-5}" y="${y}" text-anchor="end" font-size="12">${ms(n.median)}</text>`;
    }).join('')}<text x="${x(0)}" y="${height-2}" font-size="11">0 ms</text><text x="${b}" y="${height-2}" font-size="11" text-anchor="end">${ms(upper)} ms</text></svg>`;
}
function table(headers,rows,caption=''){
    return `<div class="scroll"><table>${caption?`<caption>${escape(caption)}</caption>`:''}<thead><tr>${headers.map(h=>`<th scope="col">${escape(h)}</th>`).join('')}</tr></thead><tbody>${rows.map(([h,...cells])=>`<tr><th scope="row">${escape(h)}</th>${cells.map(c=>`<td>${escape(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}
function routeDiagram(environment) {
    const route=environment?.route?.map(key=>({key,...environment.config?.views?.[key]}));
    if(!route?.length||route.some(p=>!p.center))return '';
    const xs=route.map(p=>p.center[0]),ys=route.map(p=>p.center[1]);
    const sx=(x)=>44+(x-Math.min(...xs))/Math.max(.0001,Math.max(...xs)-Math.min(...xs))*420;
    const sy=(y)=>136-(y-Math.min(...ys))/Math.max(.0001,Math.max(...ys)-Math.min(...ys))*98;
    return `<svg style="max-width:560px" viewBox="0 0 530 173" role="img" aria-label="路线检查点相对地理位置，北朝上">
    <path d="M${route.map(p=>[sx(p.center[0]),sy(p.center[1])].join(',')).join(' L')}" fill="none" stroke="#286c80" stroke-width="2"/>
    ${route.map((p,i)=>`<circle cx="${sx(p.center[0])}" cy="${sy(p.center[1])}" r="8" fill="#204b5a"/><text x="${sx(p.center[0])}" y="${sy(p.center[1])+3.5}" text-anchor="middle" fill="white" font-size="10">${i+1}</text>`).join('')}
    <text x="495" y="23" font-size="12">北 ↑</text></svg><ol>${route.map(p=>`<li>${escape(p.label??p.key)} · ${p.center.map(ms).join(', ')}</li>`).join('')}</ol>`;
}
export function writeReport(dir,manifest) {
    const path = key=>manifest.evidence[key]&&join(dir,manifest.evidence[key]);
    const summary=path('summary')&&existsSync(path('summary'))?readJSON(path('summary')):null;
    const views=path('environment')&&existsSync(path('environment'))?readJSON(path('environment')):null;
    const raw=path('raw')&&existsSync(path('raw'))?readFileSync(path('raw'),'utf8').trim().split('\n').map(JSON.parse):[];
    const actual=[...new Set(raw.map(r=>r.renderer?.renderer).filter(Boolean))];
    const rec=summary?.stats??{};
    const paired=summary?.paired??{};
    const proof=path('comparison')?.replace(/[\\/]comparison\.json$/,'');
    const diagnostics=proof?readdirSync(proof).filter(x=>/\.(?:png|json\.gz)$/.test(x)):[];
    const relativeProof=manifest.evidence.comparison?.replace(/comparison\.json$/,'')??'';
    const rows=metrics=>Object.entries(groups).map(([id,label])=>[label,...metrics.map(k=>interval(rec[id]?.[k]))]);
    const html=`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(manifest.label)}地图实验结果</title><style>${CSS}</style><main><small>${escape(states[manifest.status]??manifest.status)} · ${escape(manifest.mode)} · ${escape(manifest.runId)}</small><h1>${escape(manifest.label)}地图实验结果</h1>
    <p class="muted">路线 ${escape(manifest.route)} · 有效轮 ${manifest.progress.accepted}/${manifest.progress.expected} · 快照 ${escape(manifest.snapshot?.replication_timestamp_utc)}</p>
    <p class="muted">${actual.map(escape).join('<br>')}</p>
    ${manifest.error?`<p role="status">${escape(manifest.error)}</p>`:''}
    ${manifest.mode==='smoke'?'<p>快速验证只有一轮，结果用于核对流程和证据。</p>':''}
    ${summary?`<div class="grid">${Object.entries(metrics).slice(0,3).map(([key,title])=>{
        const a=rec['software-geojson']?.[key]?.median,b=rec['hardware-mvt']?.[key]?.median;
        return `<div class="card"><small>${title}</small><br><b>${ms(a)} → ${ms(b)} ms</b><br><small>${a>0&&Number.isFinite(b)?'组中位数变化 '+ms((b-a)*100/a)+'%':''}</small></div>`;
    }).join('')}</div>
    <section><h2>四组对照</h2>${Object.entries(metrics).map(([k,title])=>`<h3>${title}</h3>${chart(Object.entries(groups).map(([v,n])=>[n,rec[v]?.[k]]),title)}`).join('')}
    ${table(['组别',...Object.values(metrics),'帧样本数','有效样本'],rows(Object.keys(metrics)).map((r,i)=>{
        const v=rec[Object.keys(groups)[i]];return [...r,interval(v?.frame_samples),v?.task_ms?.n??0];
    }),'中位数 [Q1–Q3]，时间单位 ms')}</section>
    <section><h2>同轮配对差值</h2><p>处理组减对照组。负值表示时间减少，横线是四分位区间。</p>${Object.entries(metrics).slice(0,3).map(([k,title])=>`<h3>${title}</h3>${chart(Object.entries(effects).map(([v,n])=>[n,paired[k]?.[v]]),title,true)}`).join('')}
    ${table(['配对',...Object.values(metrics)],Object.entries(effects).map(([v,n])=>[n,...Object.keys(metrics).map(k=>interval(paired[k]?.[v]))]))}</section>
    <section><h2>资源与路线</h2>${routeDiagram(views)}${['first_transfer','transfer'].map((phase,i)=>table(['组别','道路','共享背景','字体','页面'],Object.entries(groups).map(([key,label])=>[label,...['roads','background','glyph_font','page'].map(k=>{
        const r=rec[key]?.transfer?.[phase]?.[k];return r?`${ms(r.requests?.median)} 次 / ${ms(r.bytes?.median/1000)} KB`:'—';
    })]),i===0?'首屏传输':'全程传输')).join('')}${table(['组别',...(views?.route?.slice(1)??[])],Object.entries(groups).map(([v,n])=>[n,...(views?.route?.slice(1)??[]).map(k=>interval(rec[v]?.checkpoints?.[k]))]),'相机停止后的等待（ms）')}</section>`:''}
    <section><h2>失败、截图和下载</h2><p>观察到 ${raw.filter(r=>r.status!=='ok').length} 条失败记录。有效轮以完整四组为准。GPU 芯片执行时间未测。</p><div class="proof">${Object.entries(manifest.evidence).filter(([k])=>names[k]).map(([k,value])=>`<a href="${escape(value)}">${names[k]}</a>`).join('')}</div>
    <div class="proof">${diagnostics.filter(x=>x.endsWith('.json.gz')).map(f=>`<a href="${escape(relativeProof+f)}">${escape(f)}</a>`).join('')}</div>
    <div class="proof">${diagnostics.filter(x=>x.endsWith('.png')).slice(0,8).map(f=>`<figure><a href="${escape(relativeProof+f)}"><img loading="lazy" src="${escape(relativeProof+f)}" alt="${escape(f)}"></a><figcaption>${escape(f)}</figcaption></figure>`).join('')}</div>
    ${diagnostics.some(f=>f.endsWith('.png'))?`<details><summary>全部检查点截图</summary><div class="proof">${diagnostics.filter(x=>x.endsWith('.png')).map(f=>`<a href="${escape(relativeProof+f)}">${escape(f)}</a>`).join('')}</div></details>`:''}</section></main></html>`;
    writeFileSync(join(dir,'report.html'),html);
}
