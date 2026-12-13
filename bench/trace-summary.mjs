import {readFileSync, writeFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';

const directory = process.argv[2] ?? 'results/traces/diagnostic-r1';
const output = process.argv[3] ?? 'results/summary/trace-evidence.json';
const runs = readFileSync(directory + '/runs.jsonl','utf8').trim().split('\n').map(JSON.parse);
const evidence = {};
for (const run of runs.filter(run => run.status === 'ok' && !run.trace_error)) {
    const {traceEvents} = JSON.parse(gunzipSync(readFileSync(`${directory}/${run.id}.json.gz`)));
    const names = new Map(traceEvents.filter(e => e.name === 'thread_name')
        .map(e => [`${e.pid}:${e.tid}`,e.args.name]));
    const nav = traceEvents.find(e => e.name === 'navigationStart' &&
        e.args?.data?.documentLoaderURL?.includes('?source='));
    if (!nav) throw new Error(`Navigation clock missing: ${run.id}`);
    const start = nav.ts + (run.motion?.start ?? 0)*1000;
    const end = nav.ts + (run.motion?.end ?? run.initial_idle_ms)*1000;
    const events = traceEvents.filter(e => e.ph === 'X' && Number.isFinite(e.dur));
    const inspect = ['ThreadControllerImpl::RunTask','FunctionCall','FireAnimationFrame','EvaluateScript',
        'RunMicrotasks','V8.GC_SCAVENGER','WebGL','DrawFrame'];
    function summarize(from,to) {
        const threads = {};
        for (const e of events) {
            if (e.ts >= to || e.ts+e.dur <= from) continue;
            const name = names.get(`${e.pid}:${e.tid}`) ?? 'unknown';
            if (!/CrRendererMain|DedicatedWorker thread|CrGpuMain/.test(name) || !inspect.includes(e.name)) continue;
            if (name !== 'CrGpuMain' && e.pid !== nav.pid) continue;
            const bucket = (threads[name] ??= {});
            const item = (bucket[e.name] ??= {count:0, wall_ms:0, max_wall_ms:0, over50ms:0});
            const elapsed = (Math.min(to,e.ts+e.dur)-Math.max(from,e.ts))/1000;
            item.count++;
            item.wall_ms += elapsed;
            item.max_wall_ms = Math.max(item.max_wall_ms,elapsed);
            if (elapsed > 50) item.over50ms++;
        }
        return threads;
    }
    evidence[run.id] = {trace_event_count:traceEvents.length, threads:summarize(start,end), network:run.network,
        ...(run.route && {first_view:{road_ready_ms:run.road_ready_ms,font_ready_ms:run.font_ready_ms,
            whole_ready_ms:run.whole_ready_ms,threads:summarize(nav.ts,nav.ts+run.whole_ready_ms*1000)}}),
        initial_idle_ms:run.initial_idle_ms, motion:run.motion && {
            start:run.motion.start,motionEnd:run.motion.motionEnd,end:run.motion.end,
            renderCount:run.motion.renderCount, samples:run.motion.frames.length}};
}
writeFileSync(output, JSON.stringify(evidence,null,2));
