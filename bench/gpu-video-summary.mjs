import {readFileSync, writeFileSync} from 'node:fs';
import {PNG} from 'pngjs';

const root=process.argv[2]??'results/gpu-video-recheck';
const slowThresholdMs=25;
const requiredPairs=10;
const minimumFasterPairs=8;
const results={slowThresholdMs,requiredPairs,minimumFasterPairs,routes:{}};
function quantile(values,p){
    const sorted=[...values].sort((a,b)=>a-b);
    const i=(sorted.length-1)*p;
    return sorted[Math.floor(i)]+(sorted[Math.ceil(i)]-sorted[Math.floor(i)])*(i%1);
}
function metrics(row){
    // The first sample starts at the animation request rather than the previous frame.
    const frames=row.checkpoints.flatMap(cp=>cp.motion.frames.slice(1));
    if(!frames.length||frames.some(ms=>!Number.isFinite(ms)||ms<=0))
        throw new Error('Invalid animation frame intervals');
    const {before,after,decoder}=row.video;
    return {n:frames.length,slowPct:100*frames.filter(ms=>ms>slowThresholdMs).length/frames.length,
        p95Ms:quantile(frames,.95),decoder,videoFps:(after.frames-before.frames)/(after.time-before.time),
        videoDropped:after.dropped-before.dropped};
}
function screenshotDiff(dir,route){
    const image=variant=>PNG.sync.read(readFileSync(dir+'/'+variant+'-'+route+'-return.png'));
    const a=image('dual-quarter'),b=image('dual-eighth');
    if(a.width!==b.width||a.height!==b.height)throw new Error('Screenshot size changed');
    let strong=0,sum=0;
    for(let i=0;i<a.data.length;i+=4){
        const d=Math.max(...[0,1,2].map(c=>Math.abs(a.data[i+c]-b.data[i+c])));
        strong+=Number(d>16);
        sum+=d;
    }
    const pixels=a.width*a.height;
    return {strongFraction:strong/pixels,meanMaxDelta:sum/pixels};
}
for(const route of ['dense','central']){
    const dir=root+'/'+route;
    const rows=JSON.parse(readFileSync(dir+'/gpu-diagnostic.json'));
    const pairs=[];
    if(rows.length!==requiredPairs*2||rows.some(row=>!row.passed||row.phase!=='frames'))
        throw new Error(route+': incomplete frame batch');
    for(let round=1;round<=requiredPairs;round++){
        const baseline=rows.find(r=>r.round===round&&r.variant==='dual-quarter');
        const candidate=rows.find(r=>r.round===round&&r.variant==='dual-eighth');
        const foreground=row=>row.layeredBackground.foregroundBuffer.join();
        const same=key=>baseline[key]===candidate[key];
        const path=row=>JSON.stringify(row.checkpoints.map(cp=>cp.camera));
        if(!same('routeName')||baseline.renderer.renderer!==candidate.renderer.renderer||
            foreground(baseline)!==foreground(candidate)||path(baseline)!==path(candidate)||
            baseline.video.sha256!==candidate.video.sha256)
            throw new Error(route+' round '+round+': changed fixed conditions');
        const a=metrics(baseline),b=metrics(candidate);
        pairs.push({round,quarter:a,eighth:b,slowDeltaPp:b.slowPct-a.slowPct,p95DeltaMs:b.p95Ms-a.p95Ms});
    }
    const delta=pairs.map(p=>p.slowDeltaPp);
    const fasterPairs=delta.filter(d=>d<0).length;
    const q3=quantile(delta,.75);
    const quality=screenshotDiff(dir,route);
    results.routes[route]={pairs,quality,fasterPairs,medianQuarterPct:quantile(pairs.map(p=>p.quarter.slowPct),.5),
        medianEighthPct:quantile(pairs.map(p=>p.eighth.slowPct),.5),
        medianDeltaPp:quantile(delta,.5),q1:quantile(delta,.25),q3,
        medianP95DeltaMs:quantile(pairs.map(p=>p.p95DeltaMs),.5),
        passed:fasterPairs>=minimumFasterPairs&&q3<0&&quality.strongFraction<.02&&quality.meanMaxDelta<2};
}
results.stableBenefit=Object.values(results.routes).every(r=>r.passed);
writeFileSync(root+'/summary.json',JSON.stringify(results,null,2)+'\n');
