import {readFileSync,writeFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
const dir=process.argv[2]??'results/b-external-comparison/b-startup-trace-r1',runs=readFileSync(`${dir}/runs.jsonl`,'utf8').trim().split(/\r?\n/).map(JSON.parse),summary={};
for(const run of runs.filter(x=>x.status==='ok')){
 const {traceEvents}=JSON.parse(gunzipSync(readFileSync(`${dir}/${run.method}.json.gz`))),nav=traceEvents.find(e=>e.name==='navigationStart'&&e.args?.data?.documentLoaderURL?.includes('?'));
 if(!nav)throw Error(`navigationStart missing in ${run.method}`);
 const names=new Map(traceEvents.filter(e=>e.name==='thread_name').map(e=>[`${e.pid}:${e.tid}`,e.args.name]));
 const from=nav.ts,to=from+run.initial_idle_ms*1000,threads={};
 for(const event of traceEvents){if(event.ph!=='X'||!Number.isFinite(event.dur)||event.ts>=to||event.ts+event.dur<=from)continue;
  const thread=names.get(`${event.pid}:${event.tid}`)??'unnamed';if(!/CrRendererMain|DedicatedWorker thread|CrGpuMain/.test(thread))continue;
  const bucket=threads[thread]??={events:0,total_event_ms:0,top_events:{}};const overlap=(Math.min(to,event.ts+event.dur)-Math.max(from,event.ts))/1000;
  bucket.events++;bucket.total_event_ms+=overlap;bucket.top_events[event.name]=(bucket.top_events[event.name]??0)+overlap;
 }
 for(const t of Object.values(threads))t.top_events=Object.fromEntries(Object.entries(t.top_events).sort((a,b)=>b[1]-a[1]).slice(0,12));
 summary[run.method]={ready_ms:run.initial_idle_ms,renderer:run.renderer,trace_events:traceEvents.length,threads};
}
writeFileSync(`${dir}/summary.json`,JSON.stringify(summary,null,2)+'\n');console.log(JSON.stringify(summary,null,2));
