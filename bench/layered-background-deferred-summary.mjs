import {readFileSync,writeFileSync} from 'node:fs';

const root=process.argv[2]??'results/layered-background-deferred/cold-wide';
const rows=readFileSync(root+'/runs.jsonl','utf8').trim().split(/\r?\n/).filter(Boolean).map(JSON.parse);
const routes=['dense','central'];
const variants=[...new Set(rows.map(row=>row.variant))];
const q=(values,p=.5)=>{
    const a=values.filter(Number.isFinite).sort((x,y)=>x-y);
    if(!a.length)return null;
    const i=(a.length-1)*p,j=Math.floor(i);
    return a[j]+(a[Math.ceil(i)]-a[j])*(i-j);
};
const describe=values=>({n:values.filter(Number.isFinite).length,median:q(values),q1:q(values,.25),q3:q(values,.75)});
const same=(a,b)=>{
    const x=new Set(a??[]),y=new Set(b??[]);
    return x.size===y.size&&[...x].every(value=>y.has(value));
};
const metrics=row=>{
    const routeFrames=row.checkpoints.slice(1).flatMap(point=>point.motion.frames.slice(1));
    const bg=row.requests.filter(r=>r.category==='background'&&r.status==='finished');
    const initial=bg.filter(r=>r.requestStart-row.origin<=row.foregroundReady);
    const enhanced=bg.filter(r=>r.requestStart-row.origin<=row.enhancedReady);
    return {foregroundReadyMs:row.foregroundReady,
        enhancementReadyMs:row.backgroundReady===null?null:row.backgroundReady,
        enhancementAfterForegroundMs:row.backgroundReady===null?0:row.backgroundReady-row.foregroundReady,
        backgroundSetupMs:row.backgroundSetupMs,
        setupGestureOverlapMs:row.variant.startsWith('deferred-cancel')?
            (row.cancelledAttemptOverlapMs??0)+(row.secondCancelledAttemptOverlapMs??0):row.backgroundSetupOverlapMs,
        firstDragP95Ms:row.firstDrag.frameP95,firstDragSlowFraction:row.firstDrag.slowFraction,
        secondDragP95Ms:row.secondDrag?.frameP95??null,
        secondDragSlowFraction:row.secondDrag?.slowFraction??null,
        canceledAttemptCount:row.cancelledAttempts?.length??0,
        canceledAttemptWorkMs:row.cancelledAttempts?.reduce((sum,attempt)=>sum+attempt.attemptMs,0)??0,
        canceledGestureOverlapMs:(row.cancelledAttemptOverlapMs??0)+
            (row.secondCancelledAttemptOverlapMs??0),
        routeP95Ms:q(routeFrames,.95),routeSlowFraction:routeFrames.filter(ms=>ms>20.875).length/routeFrames.length,
        routeFrameCount:routeFrames.length,wholeTaskReadyMs:row.checkpoints.at(-1).readyAt,
        initialBackgroundRequests:initial.length,initialBackgroundBytes:initial.reduce((sum,r)=>sum+r.payloadBytes,0),
        enhancedBackgroundRequests:enhanced.length,enhancedBackgroundBytes:enhanced.reduce((sum,r)=>sum+r.payloadBytes,0)};
};
const output={root,total:rows.length,failures:rows.filter(row=>!row.ok).map(row=>({route:row.route,
    variant:row.variant,round:row.round,error:row.error})),routes:{}};
for(const route of routes){
    const routeRows=rows.filter(row=>row.route===route&&row.ok);
    const groups=Object.fromEntries(variants.map(variant=>[variant,routeRows.filter(row=>row.variant===variant)]));
    const summaries={};
    for(const variant of variants){
        const data=groups[variant].map(row=>({round:row.round,...metrics(row)}));
        const keys=Object.keys(data[0]??{}).filter(key=>key!=='round');
        summaries[variant]={count:data.length,metrics:Object.fromEntries(keys.map(key=>[
            key,describe(data.map(row=>row[key]))
        ])),rounds:data};
    }
    const pairs={};
    for(const variant of variants.slice(1)){
        const differences=groups[variant].flatMap(candidate=>{
            const control=groups.original.find(row=>row.round===candidate.round);
            if(!control)return [];
            const a=metrics(candidate),b=metrics(control);
            return [{round:candidate.round,deltas:Object.fromEntries(Object.keys(a).map(key=>[
                key,a[key]===null||b[key]===null?null:a[key]-b[key]
            ]))}];
        });
        const keys=Object.keys(differences[0]?.deltas??{});
        pairs[variant]={n:differences.length,differences,stats:Object.fromEntries(keys.map(key=>[
            key,describe(differences.map(row=>row.deltas[key]))
        ])),contentChecks:groups[variant].map(candidate=>{
            const control=groups.original.find(row=>row.round===candidate.round);
            return {round:candidate.round,initialRoadIds:same(candidate.initialContent?.roadIds,
                control?.initialContent?.roadIds),initialLabels:same(candidate.initialContent?.labels,
                control?.initialContent?.labels),checkpoints:candidate.checkpoints.map((point,index)=>({
                point:point.point,roadIds:same(point.content.roadIds,control?.checkpoints[index]?.content.roadIds),
                labels:same(point.content.labels,control?.checkpoints[index]?.content.labels)}))};
        })};
    }
    output.routes[route]={groups:summaries,pairs};
}
writeFileSync(root+'/summary.json',JSON.stringify(output,null,2)+'\n');
console.table(routes.flatMap(route=>variants.map(variant=>{
    const m=output.routes[route].groups[variant].metrics;
    return {route,variant,n:output.routes[route].groups[variant].count,
        firstMs:m.foregroundReadyMs.median,enhancedMs:m.enhancementAfterForegroundMs.median,
        dragP95:m.firstDragP95Ms.median,dragSlowPct:m.firstDragSlowFraction.median*100,
        overlapMs:m.setupGestureOverlapMs.median,routeSlowPct:m.routeSlowFraction.median*100};
})));
if(output.failures.length)process.exitCode=1;
