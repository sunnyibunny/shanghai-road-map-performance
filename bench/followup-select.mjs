import {readFileSync,writeFileSync} from 'node:fs';

const [root,output,a,b,c,d,ap,bp,bd,cp,dp,visibility,audit]=process.argv.slice(2);
if(!audit)throw new Error('Usage: node bench/followup-select.mjs root output A-formal B-formal C1-formal C2-formal A-pilot B-pilot B-dense C1-pilot C2-pilot visibility-folder tile-audit.json');
const read=path=>JSON.parse(readFileSync(path));
const stats=label=>read(`${root}/${label}/statistics.json`);
const qa=label=>read(`${root}/${label}/quality.json`).status;
const policy=read('bench/followup-acceptance.json');
const config=read('bench/followup-config.json');
const probes=read(`${root}/${visibility}/visibility.json`);
const tiles=read(audit).scenarios;
const gate=policy.integration;
const decision={thresholds:policy,batches:{a,b,c,d,ap,bp,bd,cp,dp,visibility,audit},candidates:{}};
const picked={};
const evidenceA=stats(a),evidenceB=stats(b),evidenceC=stats(c),evidenceD=stats(d);
const qaA=qa(ap),qaB=qa(bp),qaDense=qa(bd),qaC=qa(cp),qaD=qa(dp);
const frames=(s,key)=>s.pairs[key].stats.frame_p95_ms;
const task=(s,key)=>s.pairs[key].stats.task_ms;
function choose(eligible,score) {
    return [...eligible].sort((x,y)=>score(x)-score(y))[0]??null;
}
for(const suite of ['A','B','C']){
    const keys=config[suite];
    const eligible=[];
    for(const key of Object.keys(keys).filter(k=>k!=='base')){
        let details;
        if(suite==='A'){
            const {first_road_bytes,total_bytes}=evidenceA.groups.base;
            const pair=evidenceA.pairs[key].stats;
            const visibilityPassed=['base',key].every(k=>{
                const selected=probes.filter(p=>p.tiles===k);
                return selected.length===20&&selected.every(p=>p.passed);
            });
            const quality=qaA[key]&&visibilityPassed&&!tiles[key].failures.length;
            const speed=task(evidenceA,key)?.median<=-gate.taskSpeedupMedianMsAtLeast&&
                task(evidenceA,key)?.q3<gate.taskSpeedupPairedQ3BelowMs;
            const bandwidth=-pair.first_road_bytes?.median/first_road_bytes?.median>=gate.firstRoadBytesReductionFractionAtLeast&&
                -pair.total_bytes?.median/total_bytes?.median>=gate.totalTaskBytesReductionFractionAtLeast&&
                task(evidenceA,key)?.q3<=gate.taskRegressionPairedQ3AtMostMsForBandwidthCandidate;
            details={quality,speed,bandwidth,visits:evidenceA.rounds,
                enters:quality&&(speed||bandwidth)&&evidenceA.rounds>=policy.targetEffectiveRounds};
        } else {
            const quality=suite==='B'?qaB[key]&&qaDense[key]:qaC[key]&&qaD[key];
            const batches=suite==='B'?[evidenceB]:[evidenceC,evidenceD];
            const responsiveness=batches.some(s=>frames(s,key)?.median<=-gate.frameP95ReductionMedianMsAtLeast&&
                frames(s,key)?.q3<gate.frameP95PairedQ3BelowMs);
            const responsiveTask=batches.every(s=>task(s,key)?.q3<=gate.taskRegressionPairedQ3AtMostMsForFrameCandidate);
            details={quality,responsiveness,responsiveTask,visits:batches.map(s=>s.rounds),
                enters:quality&&responsiveness&&responsiveTask&&batches.every(s=>s.rounds>=policy.targetEffectiveRounds)};
        }
        decision.candidates[suite+':'+key]=details;
        if(details.enters)eligible.push(key);
    }
    picked[suite]=choose(eligible,k=>suite==='A'?task(evidenceA,k).median:
        suite==='B'?frames(evidenceB,k).median:Math.min(frames(evidenceC,k).median,frames(evidenceD,k).median));
    if(suite==='A'&&picked[suite]==='combined'){
        const simpler=choose(eligible.filter(k=>k!=='combined'),k=>task(evidenceA,k).median);
        if(simpler){
            const paired=evidenceA.contrasts['combined - '+simpler].stats;
            const speed=paired.task_ms.median<=-gate.taskSpeedupMedianMsAtLeast&&paired.task_ms.q3<gate.taskSpeedupPairedQ3BelowMs;
            const bandwidth=-paired.first_road_bytes.median/evidenceA.groups[simpler].first_road_bytes.median>=
                gate.firstRoadBytesReductionFractionAtLeast&&
                -paired.total_bytes.median/evidenceA.groups[simpler].total_bytes.median>=gate.totalTaskBytesReductionFractionAtLeast&&
                paired.task_ms.q3<=gate.taskRegressionPairedQ3AtMostMsForBandwidthCandidate;
            decision.incrementalA={reference:simpler,speed,bandwidth,paired};
            if(!speed&&!bandwidth)picked[suite]=simpler;
        }
    }
}
decision.picked=picked;
decision.selected=Object.assign({},...Object.entries(picked).map(([suite,k])=>config[suite][k]??{}));
writeFileSync(output,JSON.stringify(decision,null,2));
console.log(decision.picked,decision.selected);
