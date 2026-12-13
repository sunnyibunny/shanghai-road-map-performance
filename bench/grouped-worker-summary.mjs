import {readFileSync,writeFileSync} from 'node:fs';

const root=process.argv[2]??'results/grouped-mvt-worker-formal';
const q=(values,p=.5)=>{
    const sorted=values.filter(Number.isFinite).toSorted((a,b)=>a-b);
    if(!sorted.length)return null;
    const i=(sorted.length-1)*p;
    return sorted[Math.floor(i)]*(1-i%1)+sorted[Math.ceil(i)]*(i%1);
};
const stats=values=>({n:values.filter(Number.isFinite).length,median:q(values),q1:q(values,.25),q3:q(values,.75)});
const total=spans=>spans.reduce((sum,[start,end])=>sum+end-start,0);
const result={root,routes:{}};
for(const route of ['dense','central']){
    const rows=readFileSync(root+'/'+route+'/runs.jsonl','utf8').trim().split(/\r?\n/).filter(Boolean).map(JSON.parse);
    if(rows.length!==20||rows.some(row=>!row.ok))throw new Error('Incomplete or failed worker batch: '+route);
    const project=row=>({firstReadyMs:row.stages.wholeReady,workerBucketMs:total(row.stages.buckets),
        painterMs:total(row.stages.painter),roadResponseBytes:row.server.filter(item=>
            item.category==='roads'&&item.status==='finished').reduce((sum,item)=>sum+item.payloadBytes,0)});
    const groups=Object.fromEntries(['base','grouped'].map(variant=>{
        const selected=rows.filter(row=>row.variant===variant);
        const measures=selected.map(project);
        return [variant,{count:measures.length,metrics:Object.fromEntries(Object.keys(measures[0]).map(key=>[
            key,stats(measures.map(measure=>measure[key]))])),rounds:selected.map(row=>({round:row.round,...project(row)}))}];
    }));
    const pairs=rows.filter(row=>row.variant==='grouped').map(candidate=>{
        const control=rows.find(row=>row.variant==='base'&&row.round===candidate.round);
        const a=project(candidate),b=project(control);
        return {round:candidate.round,...Object.fromEntries(Object.keys(a).map(key=>[key,a[key]-b[key]]))};
    });
    result.routes[route]={groups,pairedDelta:Object.fromEntries(Object.keys(pairs[0])
        .filter(key=>key!=='round').map(key=>[key,stats(pairs.map(pair=>pair[key]))])),pairs,
        contentChecks:rows.filter(row=>row.variant==='grouped').map(row=>{
            const base=rows.find(other=>other.variant==='base'&&other.round===row.round);
            const same=key=>JSON.stringify(row.page.content[key])===JSON.stringify(base.page.content[key]);
            return {round:row.round,roadIds:same('roadIds'),labels:same('labels'),
                categories:Object.keys(base.page.content.categories).every(key=>
                    base.page.content.categories[key]===row.page.content.categories[key])};
        })};
}
writeFileSync(root+'/summary.json',JSON.stringify(result,null,2)+'\n');
for(const [route,data] of Object.entries(result.routes))
    console.log(route,JSON.stringify(data.pairedDelta),'content',data.contentChecks.every(row=>
        row.roadIds&&row.labels&&row.categories));
