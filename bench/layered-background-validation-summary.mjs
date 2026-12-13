import {readFileSync,writeFileSync,existsSync} from 'node:fs';

const root=process.argv[2]??'results/layered-background-validation';
const read=path=>JSON.parse(readFileSync(root+'/'+path,'utf8'));
function quantile(values,p=.5) {
    const a=values.filter(Number.isFinite).sort((x,y)=>x-y);
    if(!a.length)return null;
    const i=(a.length-1)*p, j=Math.floor(i);
    return a[j]+(a[Math.ceil(i)]-a[j])*(i-j);
}
const describe=a=>({median:quantile(a),q1:quantile(a,.25),q3:quantile(a,.75)});
const routes=['dense','central'],variants=['original','balanced','layered'];
function metrics(row) {
    const later=row.checkpoints.slice(1);
    const frames=later.flatMap(c=>c.motion.frames.slice(1));
    const background=row.requests.filter(r=>r.category==='background'&&r.status==='finished');
    const initial=background.filter(r=>r.requestStart-row.origin<=row.firstReady);
    return {first:row.firstReady,frameP95:quantile(frames,.95),
        slow:frames.filter(ms=>ms>16.7*1.25).length/frames.length,
        postStop:quantile(later.map(c=>c.readyAt-c.motion.motionEnd)),
        wholeTask:later.at(-1).readyAt,
        firstBgRequests:initial.length,firstBgBytes:initial.reduce((sum,r)=>sum+r.payloadBytes,0),
        allBgRequests:background.length,allBgBytes:background.reduce((sum,r)=>sum+r.payloadBytes,0),
        repeatedBgRequests:background.length-new Set(background.map(r=>r.pathname)).size};
}
function summarize(name,rounds) {
    const rows=readFileSync(root+'/'+name+'/runs.jsonl','utf8').trim().split(/\r?\n/).map(JSON.parse);
    const failures=rows.filter(r=>!r.ok).map(({round,variant,route,error})=>({round,variant,route,error}));
    const result={total:rows.length,expected:rounds*routes.length*variants.length,failures,
        renderers:[...new Set(rows.map(r=>r.renderer?.renderer).filter(Boolean))],routes:{}};
    for(const route of routes){
        const data=rows.filter(row=>row.route===route&&row.ok);
        const groups=Object.fromEntries(variants.map(v=>[v,data.filter(r=>r.variant===v).map(r=>({
            round:r.round,...metrics(r)
        }))]));
        const paired={};
        for(const variant of variants.slice(1)){
            const pairs=groups[variant].flatMap(candidate=>{
                const control=groups.original.find(r=>r.round===candidate.round);
                return control?[Object.fromEntries(Object.keys(control).map(key=>[key,key==='round'?
                    control.round:candidate[key]-control[key]]))]:[];
            });
            const reference=data.filter(r=>r.variant==='original');
            const differences=[];
            for(const row of data.filter(r=>r.variant===variant)){
                const base=reference.find(r=>r.round===row.round);
                if(!base)continue;
                for(const [i,c] of row.checkpoints.entries()){
                    const original=base.checkpoints[i].content;
                    const a=new Set(original.roadIds), b=new Set(c.content.roadIds);
                    const gained=c.content.labels.filter(label=>!original.labels.includes(label));
                    const lost=original.labels.filter(label=>!c.content.labels.includes(label));
                    const addedRoads=[...b].filter(id=>!a.has(id)).length;
                    const lostRoads=[...a].filter(id=>!b.has(id)).length;
                    if(gained.length||lost.length||addedRoads||lostRoads){
                        differences.push({round:row.round,point:c.point,gained,lost,addedRoads,lostRoads});
                    }
                }
            }
            paired[variant]={pairs,count:pairs.length,differences,stats:Object.fromEntries(
                Object.keys(pairs[0]??{}).filter(k=>k!=='round').map(k=>[k,describe(pairs.map(p=>p[k]))]))};
        }
        const medians={};
        for(const variant of variants){
            const group=groups[variant];
            const keys=Object.keys(group[0]??{}).filter(k=>k!=='round');
            medians[variant]=Object.fromEntries(keys.map(k=>[k,quantile(group.map(row=>row[k]))]));
        }
        result.routes[route]={groups,paired,medians};
    }
    return result;
}
const result={motion:read('motion-r2/motion.json').map(r=>({dpr:r.dpr,passed:r.passed,
    frames:r.frames?.length,active:r.frames?.filter(f=>f.moving).length,cameraMismatches:r.cameraMismatches?.length,
    layoutMismatches:r.layoutMismatches?.length,resizes:r.resizes,screencast:r.screencast?.length})),
    wide:summarize('cold-wide',10),normal:summarize('cold-normal',3)};
if(existsSync(root+'/memory.json'))result.memory=read('memory.json');
if(existsSync(root+'/memory-r2/memory.json'))result.memoryRetest=read('memory-r2/memory.json');
if(existsSync(root+'/cold-alternate/runs.jsonl'))result.alternate=summarize('cold-alternate',3);
writeFileSync(root+'/summary.json',JSON.stringify(result,null,2)+'\n');
