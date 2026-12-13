import {createHash} from 'node:crypto';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {PNG} from 'pngjs';

const root=process.argv[2]??'results/course-phase-followup';
const read=path=>readFileSync(root+'/'+path);
const json=path=>JSON.parse(read(path));
const rows=path=>read(path).toString().trim().split(/\r?\n/).map(JSON.parse);
const stats=values=>{
    const a=values.filter(Number.isFinite).toSorted((x,y)=>x-y);
    const q=p=>{
        const i=(a.length-1)*p;
        return a.length?a[Math.floor(i)]+(a[Math.ceil(i)]-a[Math.floor(i)])*(i%1):null;
    };
    return {n:a.length,median:q(.5),q1:q(.25),q3:q(.75)};
};
function byMetric(items){
    return Object.fromEntries(Object.keys(items[0]??{}).map(key=>[key,stats(items.map(item=>item[key]))]));
}
function compare(records,base,candidate,measure){
    const paired=records.filter(row=>row.variant===candidate).map(row=>{
        const control=records.find(item=>item.variant===base&&item.round===row.round);
        if(!control)throw new Error('Missing control for round '+row.round);
        const b=measure(control),a=measure(row);
        const deltas=Object.fromEntries(Object.keys(a).map(key=>[key,
            Number.isFinite(a[key])&&Number.isFinite(b[key])?a[key]-b[key]:null]));
        return {round:row.round,control:b,candidate:a,deltas};
    });
    return {paired,delta:byMetric(paired.map(item=>item.deltas)),
        control:byMetric(paired.map(item=>item.control)),candidate:byMetric(paired.map(item=>item.candidate))};
}
const check=(run,where)=>{
    if(!run.ok||!run.renderer?.renderer.includes('Iris(R) Xe'))throw new Error('Invalid '+where+' '+run.round);
};
const phases=row=>{
    const p=row.backgroundPhases;
    const interval=(a,b)=>Number.isFinite(p[a])&&Number.isFinite(p[b])?p[b]-p[a]:null;
    return {construct:interval('constructorStart','constructorEnd'),firstRender:interval('attemptStart','firstRender'),
        tilesReadyFrame:interval('attemptStart','firstTilesReadyRender'),loaded:interval('attemptStart','backgroundLoaded'),
        backgroundIdle:interval('attemptStart','backgroundIdle'),idleAfterLoaded:interval('backgroundLoaded','backgroundIdle'),
        foregroundWait:interval('backgroundIdle','foregroundIdle'),switchFrame:interval('cutover','firstForegroundRenderAfterCutover'),
        afterCutover:interval('cutover','helperReady'),helperReady:interval('attemptStart','helperReady')};
};
const result={background:{},transition:{},roads:{},quality:{}};
const background=rows('background/runs.jsonl');
for(const row of background)check(row,'background');
for(const route of ['dense','central']){
    const picks=background.filter(row=>row.route===route);
    result.background[route]=Object.fromEntries([...new Set(picks.map(row=>row.variant))]
        .map(variant=>[variant,byMetric(picks.filter(row=>row.variant===variant).map(phases))]));
}
if(existsSync(root+'/transition/runs.jsonl')){
    const input=rows('transition/runs.jsonl');
    result.transitionFailures=input.filter(row=>!row.ok).map(row=>({route:row.route,variant:row.variant,round:row.round,error:row.error}));
    for(const route of ['dense','central']){
        const picks=input.filter(row=>row.route===route&&row.ok&&input.some(peer=>
            peer.ok&&peer.route===route&&peer.round===row.round&&peer.variant!==row.variant));
        for(const row of picks){
            check(row,'transition');
            if(row.cancelledAttempts.length!==2||row.cancelledAttempts.some(item=>!item.cancelled))
                throw new Error('Expected two cancellations');
        }
        result.transition[route]=compare(picks,'deferred-cancel-repeat','deferred-cancel-repeat-no-transition',
            row=>({...phases(row),afterSecondDrag:row.backgroundReady-row.secondDrag.end,
                secondDragP95:row.secondDrag.frameP95,secondDragSlowPct:100*row.secondDrag.slowFraction,
                firstDragP95:row.firstDrag.frameP95}));
    }
}
for(const route of ['dense','central']){
    const dir='quality-'+route;
    if(!existsSync(root+'/'+dir+'/gpu-diagnostic.json'))continue;
    const records=json(dir+'/gpu-diagnostic.json');
    if(records.length!==2)continue;
    if(records.some(row=>!row.passed||!row.renderer.renderer.includes('Iris(R) Xe')))throw new Error('Invalid quality '+route);
    const hash=(variant,view)=>createHash('sha256').update(read(dir+'/'+variant+'-'+view+'.png')).digest('hex');
    result.quality[route]=Object.fromEntries(['end','midpoint'].map(view=>{
        const matches=hash('dual-half',view)===hash('dual-no-transition',view);
        if(matches)return [view,{matches,strongPct:0,meanMaxDelta:0}];
        const png=variant=>PNG.sync.read(read(dir+'/'+variant+'-'+view+'.png'));
        const base=png('dual-half'),candidate=png('dual-no-transition');
        if(base.width!==candidate.width||base.height!==candidate.height)throw new Error('Screenshot size mismatch');
        const start=128*base.width*4;
        const pixels=(base.data.length-start)/4;
        let strong=0,sum=0;
        for(let i=start;i<base.data.length;i+=4){
            const delta=Math.max(...[0,1,2].map(c=>Math.abs(base.data[i+c]-candidate.data[i+c])));
            strong+=Number(delta>16);
            sum+=delta;
        }
        return [view,{matches,strongPct:100*strong/pixels,meanMaxDelta:sum/pixels}];
    }));
}
for(const view of ['dense-start','square']){
    const dir='roads-r1-'+view;
    if(!existsSync(root+'/'+dir+'/runs.jsonl'))continue;
    const input=rows(dir+'/runs.jsonl');
    for(const row of input)check(row,'roads');
    const content=row=>JSON.stringify([row.page.content.roadIds,row.page.content.labels,row.page.content.categories]);
    for(const row of input.filter(row=>row.variant==='grouped')){
        const control=input.find(item=>item.variant==='base'&&item.round===row.round);
        if(control&&content(row)!==content(control))throw new Error('Road coverage differs '+view+' '+row.round);
    }
    result.roads[view]=compare(input,'base','grouped',row=>{
        const {stages,page}=row;
        const entries=row.workers.flatMap(worker=>worker.entries.map(e=>({...e,at:e.startTime+worker.origin-page.origin})));
        let decode=0,handoffs=[];
        for(const key of new Set(page.targetTiles)){
            const decodeSpans=entries.filter(e=>e.name==='l8:decode:'+key);
            decode+=decodeSpans.reduce((sum,e)=>sum+e.duration,0);
            const ready=entries.find(e=>e.name==='l8:result-ready:'+key);
            if(!ready)continue;
            const received=page.tileEvents.find(e=>e.type==='sourcedata'&&e.sourceId==='roads'&&e.at>=ready.at&&
                [e.tile?.z,e.tile?.x,e.tile?.y].join('/')===key);
            if(received)handoffs.push(received.at-ready.at);
        }
        if(!handoffs.length||!entries.some(e=>e.name.startsWith('l8:decode:')))
            throw new Error('Missing road stage observations');
        return {decodeMs:decode,bucketMs:stages.buckets.reduce((sum,[a,b])=>sum+b-a,0),
            handoffMs:stats(handoffs).median,handoffCount:handoffs.length,firstRoadMs:stages.firstRoadVisible,
            roadReadyMs:stages.roadVisible,wholeReadyMs:stages.wholeReady};
    });
}
if(existsSync(root+'/cache/runs.jsonl')){
    const input=rows('cache/runs.jsonl');
    for(const row of input)check(row,'cache');
    const measure=row=>{
        const last=row.stops.at(-1);
        const rebuilt=row.workers.flatMap(w=>w.entries.filter(e=>{
            const at=e.startTime+w.origin-last.origin;
            return at>=last.start&&at<=last.at;
        }));
        return {returnMs:last.at-last.start,rebuilt:rebuilt.length,roadLimit:last.caches.roads.max,
            retained:last.caches.roads.retained,peakRoadRetained:Math.max(...row.stops.map(stop=>stop.caches.roads.retained)),
            heapMiB:Math.max(...row.stops.map(stop=>stop.heap.usedSize))/2**20};
    };
    result.cache={small:compare(input,'default','small',measure),large:compare(input,'default','large',measure)};
}
writeFileSync(root+'/summary.json',JSON.stringify(result,null,2)+'\n');
console.log(JSON.stringify({background:result.background,transitionFailures:result.transitionFailures,
    transition:Object.fromEntries(Object.entries(result.transition).map(([key,data])=>[key,data.delta])),
    quality:result.quality,roads:Object.fromEntries(Object.entries(result.roads).map(([key,data])=>[key,data.delta])),
    cache:result.cache&&Object.fromEntries(Object.entries(result.cache).map(([key,data])=>[key,data.delta]))}));
