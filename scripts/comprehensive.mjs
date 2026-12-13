import {appendFileSync,existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {join,resolve,relative,isAbsolute} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {profile,runOptions} from './profiles.mjs';

const switches=new Map([['--mode','mode'],['--route','route'],['--rounds','rounds'],['--run-id','runId']]);
const cli={};
for(let i=2;i<process.argv.length;i++){
    const key=process.argv[i];
    if(!switches.has(key)||!process.argv[i+1])throw new Error('Usage: npm run comprehensive -- [--mode formal|smoke] [--route central] [--rounds 10] [--run-id slug]');
    cli[switches.get(key)]=process.argv[++i];
}
if(cli.mode&&cli.mode!=='formal'&&cli.mode!=='smoke')throw new Error('Comprehensive suite supports formal or smoke mode');
if(cli.mode==='smoke'&&cli.rounds&&Number(cli.rounds)!==1)throw new Error('Smoke mode has exactly one round');
const runId=cli.runId??`suite-${new Date().toISOString().replace(/[:.]/g,'-').toLowerCase()}-${randomUUID().slice(0,8)}`;
const mode=cli.mode??'formal';
const options=runOptions({city:'shanghai',mode,route:cli.route??'central',rounds:cli.rounds??(mode==='formal'?10:1),runId});
const suiteDir=resolve('results/suites',runId);
if(existsSync(suiteDir))throw new Error('Suite directory already exists: '+suiteDir);
mkdirSync(suiteDir,{recursive:true});
const logPath=join(suiteDir,'workflow.log');
const batchDir=resolve('results/workbench/shanghai',runId);
const styleId=`styles-${createHash('sha256').update(runId).digest('hex').slice(0,16)}`;
const generatedDir=resolve('generated/workbench/shanghai',profile('shanghai').data.sha256.slice(0,16));
const manifest={schema_version:1,runId,city:'shanghai',mode:options.mode,route:options.route,
    rounds:options.rounds,status:'running',started:new Date().toISOString(),steps:{},
    evidence:{log:'workflow.log'}};
const save=()=>writeFileSync(join(suiteDir,'suite-manifest.json'),JSON.stringify(manifest,null,2)+'\n');
const log=(stream,data)=>{
    const value=`[${stream}] ${data}`;
    appendFileSync(logPath,value);
    (stream==='stderr'?process.stderr:process.stdout).write(value);
};
function runStep(name,exe,args,env=process.env){
    manifest.steps[name]={status:'running',started:new Date().toISOString(),command:[exe,...args]};save();
    return new Promise((resolvePromise,rejectPromise)=>{
        const child=spawn(exe,args,{cwd:process.cwd(),env,windowsHide:true,stdio:['ignore','pipe','pipe']});
        child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
        child.stdout.on('data',data=>log(name+'/stdout',data));
        child.stderr.on('data',data=>log(name+'/stderr',data));
        child.once('error',error=>rejectPromise(error));
        child.once('close',(code,signal)=>{
            const step=manifest.steps[name];
            Object.assign(step,{status:code===0?'passed':'failed',exitCode:code,signal,ended:new Date().toISOString()});save();
            resolvePromise({code,signal});
        });
    });
}
const readJson=file=>JSON.parse(readFileSync(file,'utf8'));
function h(value){return String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
const missingLinks=[];
function localLink(target,label){
    const dest=resolve(suiteDir,target);
    const resultRoot=resolve('results'),within=relative(resultRoot,dest);
    if(isAbsolute(within)||within==='..'||within.startsWith('..\\')||within.startsWith('../'))throw new Error('Suite report path escapes results/: '+target);
    const href=target.replaceAll('\\','/');
    if(existsSync(dest))return `<a href="${h(href)}">${h(label)}</a>`;
    missingLinks.push({target,label});
    return `<span class="missing">${h(label)}（未生成）</span>`;
}
function report(){
    let run=null,stats=null,assurance=null,styleProof=null,styleVisual=null;
    const batchManifest=join(batchDir,'run-manifest.json');
    if(existsSync(batchManifest)){
        run=readJson(batchManifest);
        const file=join(batchDir,'measured/statistics.json');
        if(existsSync(file))stats=readJson(file);
    }
    if(manifest.steps.assurance?.output&&existsSync(manifest.steps.assurance.output))assurance=readJson(manifest.steps.assurance.output);
    const styleDir=resolve('results/style-verification',styleId);
    if(existsSync(join(styleDir,'result.json')))styleProof=readJson(join(styleDir,'result.json'));
    if(existsSync(join(styleDir,'verification.json')))styleVisual=readJson(join(styleDir,'verification.json'));
    const uiCheckPath=join(suiteDir,'workbench-verification','verification.json');
    const uiCheck=existsSync(uiCheckPath)?readJson(uiCheckPath):null;
    const groups={'software-geojson':'软件 / GeoJSON','software-mvt':'软件 / MVT',
        'hardware-geojson':'硬件 / GeoJSON','hardware-mvt':'硬件 / MVT'};
    const metrics=[['road_ready_ms','道路首屏'],['whole_ready_ms','整图首屏'],['task_ms','完整任务'],['frame_p95_ms','帧间隔 P95']];
    const perfRows=Object.entries(groups).map(([key,name])=>{
        const row=stats?.stats?.[key]??{};
        return `<tr><th>${name}</th>${metrics.map(([metric])=>{const v=row[metric];return `<td>${v?`${h(v.n)} 样本 · ${Number(v.median).toFixed(2)} ms [${Number(v.q1).toFixed(2)}, ${Number(v.q3).toFixed(2)}]`: '—'}</td>`;}).join('')}</tr>`;
    }).join('');
    const proofQueries=styleProof?.queries??[];
    const expectedProofs=proofQueries.filter(q=>q.status===q.expected).length;
    const assuranceChecks=assurance?.checks??[];
    const checks=Object.entries(manifest.steps).map(([name,value])=>`<tr><th>${h(name)}</th><td>${h(value.status)}</td><td>${value.exitCode??'—'}</td></tr>`).join('');
    const env=run?.environment??{};
    const html=`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>上海路网综合验证 · ${h(runId)}</title><style>
*{box-sizing:border-box}body{margin:0;background:#eef3f5;color:#1b3139;font:15px/1.6 "Segoe UI","Microsoft YaHei",sans-serif}main{max-width:1180px;margin:auto;padding:28px 20px 60px}h1{font-size:32px}h2{font-size:21px;margin-top:30px}section{background:white;border:1px solid #d6e0e4;border-radius:12px;padding:18px 22px;margin:16px 0}table{border-collapse:collapse;width:100%;overflow:auto}td,th{text-align:left;padding:9px 11px;border-bottom:1px solid #dbe4e8;vertical-align:top}a{color:#075b76}.missing{color:#805b16}.muted{color:#536a73}.pill{display:inline-block;padding:2px 10px;border-radius:99px;background:#e1f0e9}code{overflow-wrap:anywhere}
</style><main><small>综合批次 ${h(runId)}</small><h1>上海路网自动化运行与验证报告</h1>
<p>总状态：<strong>${h(manifest.status)}</strong> · 模式 ${h(options.mode)} · 路线 ${h(options.route)} · 计划 ${options.rounds} 轮</p>
<p class="muted">正式模式用于重复测量；Smoke 模式用于流程和证据快速核对。性能结论应以正式轮次为准。</p>
<section><h2>性能测量</h2><p>运行状态：${h(run?.status??'未生成')}；有效轮 ${run?.progress?.accepted??0}/${run?.progress?.expected??options.rounds}；原始观测 ${run?.progress?.observations??0}。</p>
<div style="overflow:auto"><table><thead><tr><th>实验组</th>${metrics.map(([,name])=>`<th>${name}（中位数 [Q1, Q3]）</th>`).join('')}</tr></thead><tbody>${perfRows||'<tr><td colspan="5">没有统计结果</td></tr>'}</tbody></table></div>
<p>${localLink(manifest.evidence.performanceReport??`../../workbench/shanghai/${runId}/report.html`,'打开本批次详细性能报告')} · ${localLink(`../../workbench/shanghai/${runId}/measured/runs.jsonl`,'逐条原始测量')} · ${localLink(`../../workbench/shanghai/${runId}/measured/statistics.json`,'完整统计 JSON')} · ${localLink(`../../workbench/shanghai/${runId}/measured/failures.json`,'失败和重试')}</p></section>
<section><h2>自动检查</h2><p>工作流模型：${h(assurance?.checks?.find(x=>x.name==='workflow-shared-code-model')?.status??'未生成')}；道路制品：${h(assurance?.checks?.find(x=>x.name==='road-tile-preservation')?.status??'未生成')}；样式规则 ${expectedProofs}/${proofQueries.length} 项符合求解预期；浏览器图像回归 ${styleVisual?.visual_comparisons??0} 项；工作台交互：${h(manifest.steps['workbench-integration']?.status??'未运行')}；UI smoke ${h(uiCheck?.successful??'—')}；UI cancel ${h(uiCheck?.cancelled??'—')}；取消后服务停止 ${uiCheck?.cancelledServiceStopped?'是':'—'}；离线报告 ${h(uiCheck?.offline??'—')}。</p>
<ul>${assuranceChecks.map(x=>`<li>${h(x.name)}：${h(x.status)}</li>`).join('')}</ul>
<p>${localLink(manifest.evidence.assurance??'assurance/assurance.json','项目级核验 JSON')} · ${localLink(`../../style-verification/${styleId}/result.json`,'Z3 样式规则结果')} · ${localLink(`../../style-verification/${styleId}/verification.json`,'浏览器画面与 ID 回归结果')} · ${localLink('workbench-verification/verification.json','工作台交互/取消/离线报告检查')} · ${localLink('workbench-verification/web-completed.png','工作台完成截图')} · ${localLink('workbench-verification/offline.png','离线报告截图')}</p></section>
<section><h2>环境、阶段和原始证据</h2><p>Node ${h(env.node)} · Python ${h(env.python)} · Chrome ${h(env.chrome)}。详细环境信息见下方批次报告。</p>
<div style="overflow:auto"><table><thead><tr><th>步骤</th><th>状态</th><th>退出码</th></tr></thead><tbody>${checks}</tbody></table></div>
<p>${localLink(manifest.evidence.performanceReport??`../../workbench/shanghai/${runId}/report.html`,'性能批次报告')} · ${localLink(`../../workbench/shanghai/${runId}/workflow.log`,'测量流程完整日志')} · ${localLink('workflow.log','综合流程日志')} · ${localLink('suite-manifest.json','综合批次清单')} · ${localLink(manifest.evidence.assurance??'assurance/assurance.json','形式化/一致性核验结果')}</p></section>
<section><h2>覆盖范围</h2><p>本综合入口自动运行上海所选路线的四组全地图对照、批次级数据/统计/状态检查、道路样式规则求解和像素/道路 ID 回归，以及工作台网页启动、重复运行保护、跨域拦截、运行取消和离线报告检查。工作台集成检查会额外生成一轮 smoke 批次和一个取消批次。GPU、字体、瓦片缓存等专项实验依赖不同设备或实验配置，仍按各自脚本与实验记录运行，未纳入本综合批次。</p>
<p class="muted">工作流模型检查覆盖共享迁移函数及有限事件域；操作系统、浏览器、GPU 行为和性能泛化仍依赖实测。该报告会保留每个子步骤的退出状态和可访问证据。</p></section>
</main></html>`;
    if(manifest.status==='completed'&&missingLinks.length)
        throw new Error(`Comprehensive report is missing ${missingLinks.length} evidence links: ${missingLinks.map(x=>x.target).join(', ')}`);
    writeFileSync(join(suiteDir,'report.html'),html);
}

let assuranceOutput='';
let overallFailure=false;
try{
    save();
    const node=process.execPath;
    const main=await runStep('performance',node,['scripts/reproduce.mjs','--city','shanghai','--mode',options.mode,
        '--route',options.route,'--rounds',String(options.rounds),'--run-id',runId]);
    if(main.code!==0)overallFailure=true;
    if(existsSync(join(batchDir,'run-manifest.json'))){
        const assurance=await runStep('assurance',node,['bench/verify-project-assurance.mjs',batchDir]);
        if(assurance.code!==0)overallFailure=true;
        const log=readFileSync(logPath,'utf8');
        assuranceOutput=log.match(/Project assurance passed: (.+)/)?.[1]?.trim()??'';
        if(assuranceOutput)manifest.steps.assurance.output=resolve(assuranceOutput,'assurance.json');
    }else overallFailure=true;
    if(existsSync(join(generatedDir,'tiles-manifest.json'))){
        const python=resolve('.venv',process.platform==='win32'?'Scripts/python.exe':'bin/python');
        const dependencies=await runStep('style-dependencies',python,['-m','pip','install','-r',
            'requirements-style-verification.txt','--disable-pip-version-check']);
        if(dependencies.code!==0)overallFailure=true;
        const style=await runStep('style-formal-and-visual',node,['bench/verify-styles.mjs',styleId],
            {...process.env,SHANGHAI_GENERATED:generatedDir});
        if(style.code!==0)overallFailure=true;
    }else{
        manifest.steps['style-formal-and-visual']={status:'skipped',reason:'Verified Shanghai artifact directory was not generated'};
        overallFailure=true;
    }
    const ui=await runStep('workbench-integration',node,['scripts/verify-workbench.mjs',
        join(suiteDir,'workbench-verification')]);
    if(ui.code!==0)overallFailure=true;
}catch(error){
    overallFailure=true;
    log('suite/error',String(error)+'\n');
}finally{
    manifest.status=overallFailure?'failed':'completed';
    manifest.finished=new Date().toISOString();
    if(assuranceOutput)manifest.evidence.assurance=relative(suiteDir,join(assuranceOutput,'assurance.json')).replaceAll('\\','/');
    if(existsSync(join(batchDir,'run-manifest.json')))manifest.evidence.performanceReport=relative(suiteDir,join(batchDir,'report.html')).replaceAll('\\','/');
    if(existsSync(join(resolve('results/style-verification',styleId),'result.json')))
        manifest.evidence.styleResult=relative(suiteDir,join(resolve('results/style-verification',styleId),'result.json')).replaceAll('\\','/');
    save();
    try{report();}catch(error){manifest.status='failed';manifest.reportError=String(error);save();log('suite/report-error',String(error)+'\n');}
    console.log(`\nComprehensive suite ${manifest.status}: ${suiteDir}`);
    console.log(`Report: ${join(suiteDir,'report.html')}`);
    if(manifest.status!=='completed')process.exitCode=1;
}
