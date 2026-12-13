import {readFileSync, writeFileSync, existsSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import {PNG} from 'pngjs';

const [root, mode = 'trace'] = process.argv.slice(2);
const q = (numbers, p = .5) => {
    const values = numbers.filter(Number.isFinite).sort((a, b) => a - b);
    if (!values.length) return null;
    const i = (values.length - 1) * p;
    return values[Math.floor(i)] + (values[Math.ceil(i)] - values[Math.floor(i)]) * (i % 1);
};
const spread = numbers => [q(numbers), q(numbers, .25), q(numbers, .75)];
const rows = dir => JSON.parse(readFileSync(dir + '/gpu-diagnostic.json', 'utf8'));
const sum = (items, field) => items.reduce((total, item) => total + item[field], 0);

function traceRow(dir, row) {
    const trace = JSON.parse(gunzipSync(readFileSync(dir + '/' + row.variant + '-' + row.round + '.trace.json.gz'))).traceEvents;
    const mark = trace.find(e => e.name === 'road-probe-clock');
    if (!mark) throw new Error('Missing trace clock');
    const ms = ts => (ts - mark.ts) / 1000 + row.clock;
    const workers = new Set(trace.filter(e => e.pid === mark.pid && e.ph === 'M' &&
        /DedicatedWorker/.test(e.args.name)).map(e => e.tid));
    const tasks = trace.filter(e => e.pid === mark.pid && e.ph === 'X' && e.name === 'ThreadControllerImpl::RunTask')
        .map(e => ({tid: e.tid, start: ms(e.ts), end: ms(e.ts + e.dur)}));
    const sends = new Set(trace.filter(e => e.name === 'ResourceSendRequest' &&
        /\.pbf(?:\?|$)/.test(e.args?.data?.url)).map(e => e.args.data.url));
    const swap = trace.filter(e => e.name === 'Swap throttled').map(e => ms(e.ts));
    const presentStarts = new Map();
    const presentations = [];
    for (const e of trace) {
        if (e.pid !== mark.pid || e.name !== 'SubmitCompositorFrameToPresentationCompositorFrame') continue;
        const key = e.tid + '/' + JSON.stringify(e.id2 ?? e.id);
        if (e.ph === 'b') presentStarts.set(key, e.ts);
        if (e.ph === 'e' && presentStarts.has(key)) {
            presentations.push({at: ms(e.ts), duration: (e.ts - presentStarts.get(key)) / 1000});
            presentStarts.delete(key);
        }
    }
    const threshold = q(row.warm) * 1.25;
    const frames = row.checkpoints.flatMap(({motion}, leg) => {
        let at = motion.start;
        return motion.frames.map((duration, index) => {
            const start = at;
            at += duration;
            const inside = time => time >= start && time < at;
            const overlap = task => Math.max(0, Math.min(task.end, at) - Math.max(task.start, start));
            const longest = tid => Math.max(0, ...tasks.filter(task => tid(task.tid)).map(overlap));
            const gpu = row.stats.samples.filter(sample => inside(sample.cpuStart));
            return {leg, index, start, end: at, duration, slow: duration > threshold,
                mainTaskMs: longest(tid => tid === mark.tid), workerTaskMs: longest(tid => workers.has(tid)),
                painterMs: Math.max(0, ...row.painterSpans.filter(([start]) => inside(start)).map(([a,b]) => b-a)),
                gpuMaxMs: gpu.length ? Math.max(...gpu.map(sample => sample.ms)) : null,
                uploadBytes: sum(row.uploads.filter(upload => inside(upload.at)), 'bytes'),
                swapThrottled: swap.filter(inside).length,
                presentations: presentations.filter(item => inside(item.at)).map(item => item.duration)};
        }).slice(1);
    });
    const distribution = selected => Object.fromEntries(['duration','mainTaskMs','workerTaskMs','painterMs','gpuMaxMs',
        'uploadBytes','swapThrottled'].map(key => [key, spread(selected.map(frame => frame[key]))]));
    return {variant: row.variant, round: row.round, pbfUrls: sends.size,
        allocations: row.uploads.filter(upload => upload.name === 'bufferData').length,
        updateBytes: sum(row.uploads.filter(upload => upload.name === 'bufferSubData'), 'bytes'),
        queryMedian: q(row.stats.samples.map(sample => sample.ms)),
        threshold, normal: frames.filter(frame => !frame.slow).length, slow: frames.filter(frame => frame.slow).length,
        normalMetrics: distribution(frames.filter(frame => !frame.slow)),
        slowMetrics: distribution(frames.filter(frame => frame.slow)), frames};
}

function compare(route, dir = root + '/' + route) {
    const data = rows(dir);
    const variants = [...new Set(data.map(row => row.variant))];
    if (data.some(row => !row.passed) || !variants.includes('split-original') || variants.length < 2 ||
        variants.some(variant => data.filter(row => row.variant === variant).length !== 5)) {
        throw new Error('Incomplete ' + dir);
    }
    const metric = row => {
        const frames = row.checkpoints.flatMap(checkpoint => checkpoint.motion.frames.slice(1));
        const threshold = q(row.warm) * 1.25;
        return {count: frames.length, slow: frames.filter(frame => frame > threshold).length / frames.length,
            p95: q(frames,.95), postStop: q(row.checkpoints.map(c => c.checkedAt-c.motion.motionEnd)),
            recovery: q(row.recoveries ?? [])};
    };
    const baseline = data.filter(row => row.variant === 'split-original');
    const image = name => PNG.sync.read(readFileSync(dir + '/' + name + '-' + route + '-return.png'));
    const a = image('split-original');
    return Object.fromEntries(variants.map(variant => {
        const group = data.filter(row => row.variant === variant);
        const b = variant === 'split-original' ? a : image(variant);
        let pixelsChanged = 0, strongPixels = 0;
        if (a.width !== b.width || a.height !== b.height) throw new Error('Screenshot size changed');
        for (let i=0; i<a.data.length; i+=4) {
            const delta = Math.max(Math.abs(a.data[i]-b.data[i]), Math.abs(a.data[i+1]-b.data[i+1]),
                Math.abs(a.data[i+2]-b.data[i+2]));
            if (delta) pixelsChanged++;
            if (delta>16) strongPixels++;
        }
        const contents = row => JSON.stringify(row.checkpoints.map(c => [c.roadIds,c.labels,c.roads]));
        const stats = group.map(row => ({round: row.round,...metric(row)}));
        const paired = group.map(row => {
            const base = baseline.find(item => item.round === row.round);
            if (contents(row) !== contents(base)) throw new Error('Content mismatch in ' + variant);
            const candidate = metric(row), control = metric(base);
            return Object.fromEntries(['slow','p95','postStop'].map(key => [key,candidate[key]-control[key]]));
        });
        return [variant,{stats, paired, delta: Object.fromEntries(Object.keys(paired[0]).map(key =>
            [key, spread(paired.map(pair => pair[key]))])),
            pixelsChanged, strongPixels, totalPixels:a.width*a.height}];
    }));
}

const result = mode === 'trace' ? Object.fromEntries(['fresh','hot'].flatMap(replay => ['dense','central'].map(route => {
    const name = replay + '-' + route;
    const dir = root + '/' + name;
    return [name, rows(dir).map(row => traceRow(dir,row))];
}))) : Object.fromEntries(['dense','central'].map(route => [route,compare(route)]));
if (mode !== 'trace' && existsSync(root + '/dense-upload/gpu-diagnostic.json')) {
    const dir = root + '/dense-upload';
    result.upload = rows(dir).map(row => traceRow(dir,row));
}
if (mode !== 'trace' && existsSync(root + '/dense-fixed/gpu-diagnostic.json')) {
    result.fixed = compare('dense', root + '/dense-fixed');
}
writeFileSync(root + '/summary.json', JSON.stringify(result,null,2) + '\n');
