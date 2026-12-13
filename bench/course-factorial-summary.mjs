import fs from 'node:fs';
import assert from 'node:assert/strict';
import {PNG} from 'pngjs';

const root = process.argv[2] ?? 'results/course-factorial-balanced';
const routes = ['dense', 'central'];
const variants = ['split-original', 'split-balanced', 'merged-original', 'merged-balanced'];
const quantile = (values, p = 0.5) => {
    const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
    if (!sorted.length) return null;
    const index = (sorted.length - 1) * p;
    const lower = Math.floor(index);
    return sorted[lower] + (sorted[Math.ceil(index)] - sorted[lower]) * (index - lower);
};
const readRows = (phase, route) => JSON.parse(fs.readFileSync(`${root}/${phase}-${route}/gpu-diagnostic.json`, 'utf8'));
const runMetrics = row => {
    const frames = row.checkpoints.flatMap(checkpoint => checkpoint.motion.frames);
    const slowThreshold = quantile(row.warm) * 1.25;
    const gpu = row.stats.samples.map(sample => sample.ms);
    const painter = row.painterSpans.map(([start, end]) => end - start);
    return {
        round: row.round,
        frameCount: frames.length,
        frameP95: quantile(frames, 0.95),
        slowFraction: frames.filter(frame => frame > slowThreshold).length / frames.length,
        gpuMedian: quantile(gpu),
        gpuP95: quantile(gpu, 0.95),
        painterMedian: quantile(painter)
    };
};
const difference = (rows, left, right, metric) => quantile(rows[left]
    .map(item => item[metric] - rows[right].find(other => other.round === item.round)?.[metric]));
const result = {root, routes: {}};

for (const route of routes) {
    const routeResult = result.routes[route] = {phases: {}, quality: {}};
    const referenceRows = {};
    for (const phase of ['frames', 'gpu']) {
        const data = readRows(phase, route);
        const errors = data.filter(row => !row.passed || !row.checkpoints?.length ||
            (phase === 'gpu' && (!row.stats.supported || row.stats.disjoint)));
        assert.equal(errors.length, 0, `${phase}/${route} contains failed or invalid runs`);
        assert.equal(data.length, phase === 'frames' ? 20 : 12);
        const grouped = Object.fromEntries(variants.map(variant => [variant,
            data.filter(row => row.variant === variant).map(runMetrics)]));
        for (const variant of variants) assert.equal(grouped[variant].length, phase === 'frames' ? 5 : 3);

        for (const row of data) {
            const key = `${phase}/${row.round}`;
            const signature = JSON.stringify(row.checkpoints.map(c => [c.roads, c.labels, c.roadIds]));
            referenceRows[key] ??= signature;
            assert.equal(signature, referenceRows[key], `${route} ${phase} road/label coverage changed in ${row.variant}`);
        }

        const summary = {};
        for (const variant of variants) {
            const runs = grouped[variant];
            const allRows = data.filter(row => row.variant === variant);
            const allFrames = allRows.flatMap(row => row.checkpoints.flatMap(checkpoint => checkpoint.motion.frames));
            const slowCount = allRows.reduce((sum, row) => {
                const threshold = quantile(row.warm) * 1.25;
                return sum + row.checkpoints.flatMap(c => c.motion.frames).filter(frame => frame > threshold).length;
            }, 0);
            const frameCount = allRows.reduce((sum, row) => sum + row.checkpoints.reduce((n, c) => n + c.motion.frames.length, 0), 0);
            summary[variant] = {
                n: runs.length,
                frameP95: quantile(allFrames, 0.95),
                slowFraction: slowCount / frameCount,
                slowFractionByRun: runs.map(run => run.slowFraction),
                gpuMedian: quantile(runs.map(run => run.gpuMedian)),
                gpuP95: quantile(runs.map(run => run.gpuP95)),
                painterMedian: quantile(runs.map(run => run.painterMedian))
            };
        }
        const metrics = phase === 'frames' ? ['frameP95', 'slowFraction', 'painterMedian'] :
            ['frameP95', 'slowFraction', 'gpuMedian', 'gpuP95', 'painterMedian'];
        const pairedEffects = {};
        for (const metric of metrics) pairedEffects[metric] = {
            mergeAtOriginal: difference(grouped, 'merged-original', 'split-original', metric),
            mergeAtBalanced: difference(grouped, 'merged-balanced', 'split-balanced', metric),
            balancedAtSplit: difference(grouped, 'split-balanced', 'split-original', metric),
            balancedAtMerged: difference(grouped, 'merged-balanced', 'merged-original', metric),
            interaction: difference(grouped, 'merged-balanced', 'split-balanced', metric) -
                difference(grouped, 'merged-original', 'split-original', metric)
        };
        routeResult.phases[phase] = {rows: data.length, conditions: summary, pairedEffects};
    }

    for (const style of ['split', 'merged']) {
        const directory = `${root}/frames-${route}`;
        const original = PNG.sync.read(fs.readFileSync(`${directory}/${style}-original-${route}-return.png`));
        const balanced = PNG.sync.read(fs.readFileSync(`${directory}/${style}-balanced-${route}-return.png`));
        assert.equal(original.width, balanced.width);
        assert.equal(original.height, balanced.height);
        let changed = 0, strong = 0, totalMaxDelta = 0;
        for (let i = 0; i < original.data.length; i += 4) {
            const delta = Math.max(Math.abs(original.data[i] - balanced.data[i]),
                Math.abs(original.data[i + 1] - balanced.data[i + 1]),
                Math.abs(original.data[i + 2] - balanced.data[i + 2]));
            if (delta) changed++;
            if (delta > 16) strong++;
            totalMaxDelta += delta;
        }
        const pixels = original.width * original.height;
        routeResult.quality[style] = {
            width: original.width, height: original.height,
            changedPixelFraction: changed / pixels,
            strongPixelFraction: strong / pixels,
            meanMaxChannelDelta: totalMaxDelta / pixels
        };
    }
}

fs.writeFileSync(`${root}/summary.json`, JSON.stringify(result, null, 2) + '\n');
for (const [route, data] of Object.entries(result.routes)) {
    console.log(`\n${route}`);
    for (const [phase, detail] of Object.entries(data.phases)) {
        console.log(phase, Object.fromEntries(Object.entries(detail.conditions).map(([name, value]) =>
            [name, {p95: value.frameP95, slow: value.slowFraction, gpu: value.gpuMedian, painter: value.painterMedian}])));
        console.log('effects', detail.pairedEffects);
    }
    console.log('quality', data.quality);
}
