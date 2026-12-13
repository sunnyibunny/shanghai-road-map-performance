import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';

const out=process.argv[2]??'results/diagnostics';mkdirSync(out,{recursive:true});
const read=path=>JSON.parse(readFileSync(path,'utf8'));
const quantile=(values,p=.5)=>{const a=values.filter(Number.isFinite).sort((x,y)=>x-y);if(!a.length)return null;
    const i=(a.length-1)*p;return a[Math.floor(i)]*(1-i%1)+a[Math.ceil(i)]*(i%1);};
const frameSummary=read('results/slow-frame-trace/summary.json');
const fresh=frameSummary['fresh-dense'].find(x=>x.variant==='split-original');
const l8=read('results/l8-phases/summary.json'),profiles=read('results/l8-profiling/formal/profile-summary.json');
const osResource=read('results/hw-counter-followup/resource-summary.json');
const sampledSlow=fresh.frames.filter(x=>x.slow),sampledNormal=fresh.frames.filter(x=>!x.slow);
const profRuns=profiles.phaseMs,shares=new Map();
for(const run of profRuns)for(const top of run.topSelf){
    const p=shares.get(top.frame)??{shares:[],ms:[]};p.shares.push(top.share);p.ms.push(top.ms);shares.set(top.frame,p);
}
const topFunctions=[...shares].map(([frame,value])=>({frame,share:quantile(value.shares),sampledMs:quantile(value.ms)}))
    .sort((a,b)=>b.share-a.share).slice(0,8);
const actorHot=topFunctions.find(x=>x.frame.includes('actor.ts:receive'));
const deserializeHot=topFunctions.find(x=>x.frame.includes('web_worker_transfer.ts:deserialize'));
const phase4=l8.a.phases.find(x=>x.phase===4),handoff=l8.a.handoffTrace[0];
const gpu=l8.c.group.gpu.original,frames=l8.c.group.frames.original,fixedGPU=l8.c.group.gpu.fixed,fixedFrames=l8.c.group.frames.fixed;
const slowPresentations=sampledSlow.flatMap(x=>x.presentations),normalPresentations=sampledNormal.flatMap(x=>x.presentations);
const nodes=[
 {id:'frame',kind:'symptom',label:'发现慢帧',metrics:[
    {name:'P95 帧间隔',value:quantile(fresh.frames.map(x=>x.duration),.95),unit:'ms',source:'slow-frame-trace/fresh-dense split-original'},
    {name:'阈值以上帧',value:sampledSlow.length,denominator:fresh.frames.length,thresholdMs:fresh.threshold,unit:'frames',source:'slow-frame-trace/fresh-dense'}]},
 {id:'cpu',kind:'branch',label:'CPU / Worker / 主线程',metrics:[
    {name:'慢帧重叠主线程任务',value:quantile(fresh.slowMetrics.mainTaskMs),unit:'ms',compare:quantile(fresh.normalMetrics.mainTaskMs),compareLabel:'正常帧中位数'},
    {name:'慢帧 painter',value:quantile(fresh.slowMetrics.painterMs),unit:'ms',compare:quantile(fresh.normalMetrics.painterMs),compareLabel:'正常帧中位数'},
    {name:'慢帧重叠 Worker 任务',value:quantile(fresh.slowMetrics.workerTaskMs),unit:'ms'},
    {name:'OS Processor Utility',value:osResource.cpu.processorUtilityPercent.median,unit:'percent',n:osResource.cpu.processorUtilityPercent.n,mean:osResource.cpu.processorUtilityPercent.mean,source:'Windows Get-Counter; concurrent replay snapshots'},
    {name:'System Processor Queue Length',value:osResource.cpu.processorQueueLength.median,unit:'queued-threads',n:osResource.cpu.processorQueueLength.n,max:osResource.cpu.processorQueueLength.max,source:'Windows Get-Counter; concurrent replay snapshots'},
    {name:'页面异常 / 请求失败',value:{pageExceptions:osResource.errors.pageExceptions,requestFailures:osResource.errors.requestFailures,httpResponsesAtLeast400:osResource.errors.httpResponsesAtLeast400},unit:'count/5 rounds'},
    {name:'PMU / CPU流水线分类',value:null,unit:'not-measured',reason:osResource.cpu.pmu.reason},
    {name:'GeoJSON 索引完成→道路源元数据就绪',value:phase4.median,unit:'ms',q1:phase4.q1,q3:phase4.q3},
    {name:'主线程 HandlePostMessage',value:handoff?.duration??null,unit:'ms',source:'l8-phases/a-r2/1-geojson.json.gz'},
    {name:'火焰图主要 self 栈',value:topFunctions,unit:'share/sample-ms',source:'l8-profiling/formal/handoff.speedscope.json'}]},
 {id:'gpu',kind:'branch',label:'GPU 绘制',metrics:[
    {name:'慢帧 GPU 查询最大值',value:quantile(fresh.slowMetrics.gpuMaxMs),unit:'ms',compare:quantile(fresh.normalMetrics.gpuMaxMs),compareLabel:'正常帧中位数'},
    {name:'原比例 GPU 查询',value:gpu.gpu.median,unit:'ms',q1:gpu.gpu.q1,q3:gpu.gpu.q3},
    {name:'Chrome Iris Xe 3D Engine 利用率代理',value:osResource.gpu.chrome3dEngineUtilizationPercent.median,unit:'percent',n:osResource.gpu.chrome3dEngineUtilizationPercent.n,max:osResource.gpu.chrome3dEngineUtilizationPercent.max,source:'Windows GPU Engine active-time counter; LUID 0x134ad'},
    {name:'GPU busy / GPU 队列深度',value:null,unit:'not-measured',reason:osResource.gpu.reason},
    {name:'固定 0.75 GPU 查询',value:fixedGPU.gpu.median,unit:'ms'},
    {name:'固定 0.75 慢帧率',value:fixedFrames.slow.median,unit:'fraction',compare:frames.slow.median,compareLabel:'原比例'}]},
 {id:'upload',kind:'branch',label:'瓦片上传 / 存储层级代理',metrics:[
    {name:'慢帧上传字节',value:quantile(fresh.slowMetrics.uploadBytes),unit:'bytes/frame',compare:quantile(fresh.normalMetrics.uploadBytes),compareLabel:'正常帧中位数'},
    {name:'整段 bufferSubData 上传',value:fresh.updateBytes,unit:'bytes'},
    {name:'整段 bufferData 调用',value:fresh.allocations,unit:'calls'},
    {name:'网络请求失败',value:osResource.errors.requestFailures,unit:'count/5 rounds'},
    {name:'上传 API 错误计数',value:null,unit:'not-measured'},
    {name:'DRAM 带宽 / LLC miss',value:null,unit:'not-measured'}]},
 {id:'present',kind:'branch',label:'合成 / 呈现',metrics:[
    {name:'慢帧 Swap throttled',value:sampledSlow.reduce((n,x)=>n+x.swapThrottled,0),unit:'events',perFrame:sampledSlow.length?sampledSlow.reduce((n,x)=>n+x.swapThrottled,0)/sampledSlow.length:null},
    {name:'正常帧 Swap throttled',value:sampledNormal.reduce((n,x)=>n+x.swapThrottled,0),unit:'events',perFrame:sampledNormal.length?sampledNormal.reduce((n,x)=>n+x.swapThrottled,0)/sampledNormal.length:null},
    {name:'Submit-to-presentation 记录数',value:slowPresentations.length+normalPresentations.length,unit:'events'},
    {name:'呈现队列深度 / 呈现错误计数',value:null,unit:'not-measured'},
    {name:'呈现事件是否已确认为根因',value:false,unit:'causal-attribution'}]},
 {id:'quality',kind:'gate',label:'质量与准入',metrics:[
    {name:'0.75 画面强差异像素',value:l8.c.raster.fixed,unit:'fraction',limit:.02},
    {name:'像素/质量变化',value:l8.c.raster.fixed>.02,unit:'above-strict-limit'},
    {name:'CPU 计数器 / TMAM 前后端分类',value:null,unit:'not-measured'}]}
];
const edges=[['frame','cpu','先看线程任务、Worker 标记与 GeoJSON 交接 profile'],
    ['frame','gpu','比较 GPU 查询与帧预算，再用固定分辨率消融验证'],
    ['frame','upload','检查瓦片工作集、上传字节和缓冲分配'],
    ['frame','present','检查 Swap throttled 与呈现事件；当前仅为相关证据'],
    ['gpu','quality','性能收益通过画质门槛后才能准入']];
const tree={title:'上海路网 USE/TMAM 式性能排查树',scope:'Browser-observable proxies; not hardware PMU/TMAM classification',
    definitions:{frameSlowThreshold:'fresh-dense trace threshold = warm frame budget × 1.25',
        cpu:'main-thread task overlap and worker performance marks; CPU profile is main renderer V8 isolate',
        gpu:'EXT_disjoint_timer_query_webgl2 range around MapLibre painter render; not GPU busy counter',
        memory:'WebGL buffer upload bytes and allocation calls; not DRAM bandwidth or LLC miss',
    osResource:'low-rate concurrent Windows Get-Counter snapshots; resource utilization proxies, not per-frame hardware saturation',
    runtimeErrors:'page exceptions, console errors, failed requests, context loss; does not count GL draw/upload API errors',
    presentation:'browser trace events are timing correlation and do not alone establish cause'},nodes,edges};
writeFileSync(`${out}/slow-frame-tree.json`,JSON.stringify(tree,null,2));
const fmt=(n,d=1)=>Number.isFinite(n)?n.toFixed(d):'N/A';
const cpu=nodes.find(n=>n.id==='cpu').metrics,g=nodes.find(n=>n.id==='gpu').metrics,u=nodes.find(n=>n.id==='upload').metrics,p=nodes.find(n=>n.id==='present').metrics;
const mmd=`flowchart TD
    F["慢帧信号<br/>P95 ${fmt(nodes[0].metrics[0].value)} ms<br/>${sampledSlow.length}/${fresh.frames.length} 帧超过 ${fmt(fresh.threshold)} ms"]
    F --> C["CPU / Worker / 主线程<br/>慢帧主线程任务 ${fmt(cpu[0].value)} ms；正常 ${fmt(cpu[0].compare)} ms<br/>冷启动交接 ${fmt(phase4.median)} ms；HandlePostMessage ${fmt(handoff?.duration)} ms"]
    C --> CP["CPU Profile 热点<br/>Actor.receive ${fmt(actorHot?.share*100)}%<br/>deserialize ${fmt(deserializeHot?.share*100)}%（活动样本）"]
    C --> CO["OS 资源代理（低频快照）<br/>Processor Utility ${fmt(osResource.cpu.processorUtilityPercent.median)}%（n=${osResource.cpu.processorUtilityPercent.n}）<br/>队列长度中位数 ${fmt(osResource.cpu.processorQueueLength.median,0)}，最大 ${fmt(osResource.cpu.processorQueueLength.max,0)}"]
    F --> G["GPU 绘制<br/>慢帧 GPU 查询 ${fmt(g[0].value)} ms<br/>正常帧 ${fmt(g[0].compare)} ms<br/>Chrome 3D 引擎代理 ${fmt(osResource.gpu.chrome3dEngineUtilizationPercent.median)}%（n=${osResource.gpu.chrome3dEngineUtilizationPercent.n}）"]
    G --> I["消融验证：0.75 比例<br/>GPU ${fmt(g[1].value)} → ${fmt(g[4].value)} ms<br/>慢帧率 ${fmt(g[5].compare*100)}% → ${fmt(g[5].value*100)}%"]
    I --> Q["画质门槛<br/>强差异像素 ${fmt(l8.c.raster.fixed*100,2)}% > 2%<br/>因此是诊断证据，不作为默认档"]
    F --> U["瓦片上传代理<br/>慢帧 ${fmt(u[0].value/1024,1)} KiB/frame<br/>正常 ${fmt(u[0].compare/1024,1)} KiB/frame"]
    U --> UM["整段上传 ${fmt(u[1].value/1048576,2)} MiB；${u[2].value} 次 bufferData<br/>网络请求失败 ${osResource.errors.requestFailures}；页面异常 ${osResource.errors.pageExceptions}<br/>首轮 console 404: favicon.ico；DRAM 带宽 / LLC 未采集"]
    F --> P["合成 / 呈现<br/>Swap throttled ${fmt(p[0].perFrame,2)} / 慢帧<br/>${fmt(p[1].perFrame,2)} / 正常帧"]
    P --> PN["现有轨迹有呈现事件<br/>但未证明它是主因<br/>队列深度仍未采集"]`;
writeFileSync(`${out}/slow-frame-tree.mmd`,mmd+'\n');
console.log(`${out}/slow-frame-tree.json and .mmd`);
