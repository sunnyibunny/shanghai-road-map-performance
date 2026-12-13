import {createHash} from 'node:crypto';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';

const root=process.argv[2]??'results/course-confirmation';
const complete=process.argv.includes('--complete');
const read=path=>JSON.parse(readFileSync(root+'/'+path,'utf8'));
const q=(values,p=.5)=>{
    const sorted=values.filter(Number.isFinite).toSorted((a,b)=>a-b);
    if(!sorted.length)return null;
    const i=(sorted.length-1)*p;
    return sorted[Math.floor(i)]*(1-i%1)+sorted[Math.ceil(i)]*(i%1);
};
const describe=values=>[q(values),q(values,.25),q(values,.75)];
function contrast(rows,control,candidate,project){
    const base=rows.filter(row=>(row.variant??row.caseName)===control);
    const test=rows.filter(row=>(row.variant??row.caseName)===candidate);
    if(!base.length||base.length!==test.length)throw new Error('Incomplete comparison '+candidate);
    const pairs=test.map(row=>{
        const prior=base.find(item=>item.round===row.round);
        if(!prior||row.ok===false||prior.ok===false||row.passed===false||prior.passed===false||
            row.error||prior.error)throw new Error('Failed or missing pair '+candidate+' '+row.round);
        const a=project(row),b=project(prior);
        return {round:row.round,base:b,candidate:a};
    });
    const keys=Object.keys(pairs[0]?.base??{});
    return {rounds:pairs.length,base:Object.fromEntries(keys.map(key=>[key,describe(pairs.map(x=>x.base[key]))])),
        candidate:Object.fromEntries(keys.map(key=>[key,describe(pairs.map(x=>x.candidate[key]))])),
        delta:Object.fromEntries(keys.map(key=>[key,describe(pairs.flatMap(x=>
            Number.isFinite(x.base[key])&&Number.isFinite(x.candidate[key])?[x.candidate[key]-x.base[key]]:[]))])),
        pairs};
}
const cold=readFileSync(root+'/cold/runs.jsonl','utf8').trim().split(/\r?\n/).map(JSON.parse);
if(cold.length!==36||cold.some(row=>!row.ok||!row.renderer.renderer.includes('Iris(R) Xe')))
    throw new Error('Incomplete or failed cold run');
const result={routes:{}};
for(const route of ['dense','central']){
    const data=result.routes[route]={};
    data.cold=contrast(cold.filter(row=>row.route===route),'deferred','deferred-admin',row=>({
        startMs:row.foregroundReady,setupMs:row.backgroundSetupMs,
        enhancedAfterContentMs:row.backgroundReady-row.foregroundReady,
        backgroundServerBytes:row.requests.filter(item=>item.status==='finished'&&
            item.category==='background'&&item.requestStart-row.origin>=row.backgroundSetupStart&&
            item.requestStart-row.origin<=row.backgroundReady).reduce((sum,item)=>sum+item.payloadBytes,0)
    }));
    for(const phase of ['frames','gpu','quality']){
        const path=phase+'-'+route+'/gpu-diagnostic.json';
        if(!existsSync(root+'/'+path)){
            if(complete)throw new Error('Missing '+path);
            continue;
        }
        const rows=read(path);
        const expected={frames:10,gpu:6,quality:2}[phase];
        if(rows.length!==expected)throw new Error('Incomplete '+path);
        if(rows.some(row=>!row.passed||!row.renderer.renderer.includes('Iris(R) Xe')))throw new Error('Failed '+path);
        const contents=row=>JSON.stringify(row.checkpoints.map(point=>[point.roadIds,point.labels,point.themes]));
        if(rows.some(row=>contents(row)!==contents(rows.find(other=>other.round===row.round&&other.variant==='dual-half'))))
            throw new Error('Unequal content '+path);
        if(phase==='quality'){
            const hash=(variant,view)=>createHash('sha256').update(
                readFileSync(root+'/quality-'+route+'/'+variant+'-'+view+'.png')).digest('hex');
            data.quality=Object.fromEntries(['end','midpoint'].map(view=>[view,
                hash('dual-half',view)===hash('dual-admin',view)]));
        }else if(phase==='frames'){
            data.frames=contrast(rows,'dual-half','dual-admin',row=>{
                const frames=row.checkpoints.flatMap(point=>point.motion.frames.slice(1)).filter(ms=>ms>0);
                return {p95Ms:q(frames,.95),slowFraction:frames.filter(ms=>ms>20.875).length/frames.length};
            });
        }else{
            data.gpu=contrast(rows,'dual-half','dual-admin',row=>{
                const time=info=>{
                    if(info.disjoint||!info.samples.length)throw new Error('Invalid GPU query sample');
                    return q(info.samples.filter(x=>row.checkpoints.some(point=>
                        x.at>=point.motion.start&&x.at<=point.motion.motionEnd)).map(x=>x.ms));
                };
                return {foregroundMs:time(row.stats),backgroundMs:time(row.backgroundGpu)};
            });
        }
    }
}
if(existsSync(root+'/memory/memory.json')){
    const rows=read('memory/memory.json');
    if(rows.length===6)result.memory=contrast(rows,'full-source','admin-only',
        row=>({committedMiB:row.peaks.TotalCommitted/2**20}));
}
if(existsSync(root+'/short-idle/runs.jsonl')){
    const rows=readFileSync(root+'/short-idle/runs.jsonl','utf8').trim().split(/\r?\n/).map(JSON.parse);
    if(rows.some(row=>!row.ok||!row.cancelledAttempt.cancelled||
        !row.renderer.renderer.includes('Iris(R) Xe')))throw new Error('Failed short idle run');
    if(rows.length===24)for(const route of ['dense','central'])result.routes[route].shortIdle=contrast(
        rows.filter(row=>row.route===route),'deferred-cancel','deferred-cancel-short',row=>({
            enhancedAfterContentMs:row.backgroundReady-row.foregroundReady,
            afterDragMs:row.backgroundReady-row.firstDrag.end,
            firstDragP95Ms:row.firstDrag.frameP95,firstDragSlowFraction:row.firstDrag.slowFraction
        }));
}
if(existsSync(root+'/short-idle-gap/runs.jsonl')){
    const rows=readFileSync(root+'/short-idle-gap/runs.jsonl','utf8').trim().split(/\r?\n/).map(JSON.parse);
    if(rows.some(row=>!row.ok||!row.secondDrag||
        row.cancelledAttempts.length!==(row.variant.includes('-short')?2:1)||
        !row.renderer.renderer.includes('Iris(R) Xe')))throw new Error('Failed second drag comparison');
    if(rows.length===16)for(const route of ['dense','central'])result.routes[route].shortIdleGap=contrast(
        rows.filter(row=>row.route===route),'deferred-cancel-gap','deferred-cancel-short-gap',row=>({
            enhancedAfterContentMs:row.backgroundReady-row.foregroundReady,
            secondDragP95Ms:row.secondDrag.frameP95,secondDragSlowFraction:row.secondDrag.slowFraction,
            afterSecondDragMs:row.backgroundReady-row.secondDrag.end,
            cancelledAttempts:row.cancelledAttempts.length
        }));
}
if(complete&&(!result.memory||!result.routes.dense.shortIdle||!result.routes.dense.shortIdleGap))
    throw new Error('Missing memory or idle-policy comparisons');
writeFileSync(root+'/summary.json',JSON.stringify(result,null,2)+'\n');
for(const [route,group] of Object.entries(result.routes))
    console.log(route,Object.fromEntries(Object.entries(group).map(([phase,data])=>[phase,data.delta??data])));
if(result.memory)console.log('memory',result.memory.delta);
