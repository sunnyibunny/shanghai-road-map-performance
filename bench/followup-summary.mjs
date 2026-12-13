import {readFileSync,writeFileSync} from 'node:fs';
const [dir]=process.argv.slice(2);
const read=name=>{
    try {return readFileSync(dir+'/'+name,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);}
    catch(error){if(error.code!=='ENOENT')throw error;return [];}
};
const rows=read('runs.jsonl');
const keys=Object.keys(JSON.parse(readFileSync(dir+'/environment.json')).matrix);
const valid=rows.filter(r=>r.valid_round);
const metrics={
    task_ms:r=>r.task_ms,road_ready_ms:r=>r.road_ready_ms,whole_ready_ms:r=>r.whole_ready_ms,
    frame_p95_ms:r=>r.frame_p95_ms,over_budget_fraction:r=>r.over_budget_fraction,wait_ms:r=>r.wait_ms,
    first_road_bytes:r=>r.first_transfer.roads.bytes,road_bytes:r=>r.transfer.roads.bytes,
    total_bytes:r=>Object.values(r.transfer).reduce((sum,k)=>sum+k.bytes,0)
};
function stats(input){
    const v=input.slice().sort((a,b)=>a-b);
    if(!v.length)return null;
    const q=p=>{const i=(v.length-1)*p;return v[Math.floor(i)]*(1-i%1)+v[Math.ceil(i)]*(i%1);};
    return {n:v.length,median:q(.5),q1:q(.25),q3:q(.75),min:v[0],max:v.at(-1)};
}
const groups=Object.fromEntries(keys.map(k=>{
    const group=valid.filter(r=>r.variant===k);
    return [k,{...Object.fromEntries(Object.entries(metrics).map(([n,f])=>[n,stats(group.map(f))])),
        changes:group.reduce((sum,r)=>sum+(r.resolution?.changes?.length??0),0),
        recovery_ms:stats(group.flatMap(r=>r.recoveries_ms??[]))}];
}));
const rounds=read('rounds.jsonl').filter(r=>r.valid);
function compare(candidate,reference){
    const each=rounds.map(({round,attempt})=>{
        const find=id=>valid.find(r=>r.round===round&&r.attempt===attempt&&r.variant===id);
        return {round,attempt,...Object.fromEntries(Object.entries(metrics)
            .map(([n,f])=>[n,f(find(candidate))-f(find(reference))]))};
    });
    return {stats:Object.fromEntries(Object.keys(metrics).map(n=>[n,stats(each.map(r=>r[n]))])),rows:each};
}
const pairs=Object.fromEntries(keys.slice(1).map(k=>[k,compare(k,'base')]));
const contrasts=Object.fromEntries(keys.slice(1).flatMap((k,i)=>keys.slice(1,i+1).map(ref=>[
    k+' - '+ref,compare(k,ref)
])));
const save=(name,data)=>writeFileSync(dir+'/'+name,JSON.stringify(data,null,2));
save('statistics.json',{groups,pairs,contrasts,rounds:rounds.length});
save('failures.json',{rounds:read('rounds.jsonl').filter(r=>!r.valid),rows:rows.filter(r=>!r.valid_round)});
const fields=['variant','round','attempt','order','status','valid_round',...Object.keys(metrics),'error'];
const csv=value=>typeof value==='string'?'"'+value.replaceAll('"','""')+'"':String(value??'');
const value=(r,k)=>csv(r.status==='ok'&&Object.hasOwn(metrics,k)?metrics[k](r):r[k]);
writeFileSync(dir+'/runs.csv',[fields.join(','),...rows.map(r=>fields.map(k=>value(r,k)).join(','))].join('\n')+'\n');
const pairedFields=['contrast','round','attempt',...Object.keys(metrics)];
const allPairs={...Object.fromEntries(Object.entries(pairs).map(([key,result])=>[key+' - base',result])),...contrasts};
writeFileSync(dir+'/pairs.csv',[pairedFields.join(','),...Object.entries(allPairs).flatMap(([contrast,{rows}])=>
    rows.map(r=>pairedFields.map(k=>csv(k==='contrast'?contrast:r[k])).join(',')))].join('\n')+'\n');
console.table(Object.fromEntries(keys.map(k=>[k,{n:groups[k].task_ms?.n,task:groups[k].task_ms?.median,
    frame:groups[k].frame_p95_ms?.median,road_bytes:groups[k].road_bytes?.median}])));
