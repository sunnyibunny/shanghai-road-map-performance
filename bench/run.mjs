import {chromium} from 'playwright-core';
import {appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import os from 'node:os';
import {inspectRenderer, verifyRenderer, saveTrace, softwareArgs} from './browser-evidence.mjs';

const [mode = 'pilot', roundsArg = '10', label = mode, backend, firstStyle = 'split'] = process.argv.slice(2);
const gpu = ['gpu-check','gpu-hot','gpu-trace'].includes(mode);
const gpuCheck = mode === 'gpu-check';
const modes = ['pilot','check','formal','trace','smoke','dense','dense-trace','gpu-check','gpu-hot','gpu-trace'];
if (!modes.includes(mode) || !/^[\w-]+$/.test(label) || !/^[1-9]\d*$/.test(roundsArg)) {
    throw new Error('Usage: node bench/run.mjs <mode> [rounds] [new-label] [software|hardware] [split|merged]');
}
if (gpu && (!['software','hardware'].includes(backend) || !['split','merged'].includes(firstStyle))) {
    throw new Error('GPU mode requires an explicit backend and a valid first style');
}
const root = process.env.SHANGHAI_RESULTS ?? 'results';
const namespace = {check:'checks', trace:'traces','dense-trace':'traces'}[mode] ?? 'raw';
const directory = `${root}/${namespace}/${label}`;
if (existsSync(directory)) throw new Error(`Use a new run label: ${directory}`);
mkdirSync(directory, {recursive:true});
const write = (name, object) => writeFileSync(`${directory}/${name}`, JSON.stringify(object, null, 2));
const scenes = JSON.parse(readFileSync('bench/scenes.json'));
const generated = process.env.SHANGHAI_GENERATED ?? 'generated';
const roadBounds = JSON.parse(readFileSync(generated+'/roads-meta.json')).road_bbox;
const denseRoute = mode.startsWith('dense') || (gpu && !gpuCheck) ? JSON.parse(readFileSync('bench/dense-route.json')) : null;
const base = process.env.SHANGHAI_BASE ?? 'http://127.0.0.1:4173';
const executable = process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const args = gpu && backend === 'hardware' ? [] :
    softwareArgs;
const browser = await chromium.launch({executablePath:executable, args, headless:true});
const browserSession = await browser.newBrowserCDPSession();
const sysInfo = await browserSession.send('SystemInfo.getInfo');
write('environment.json', {
    started_utc: new Date().toISOString(), browser:browser.version(), executable, args, mode, backend,
    node:process.version, os:os.version(), cpu:os.cpus()[0].model, memory:os.totalmem(),
    versions:JSON.parse(readFileSync('package.json')).dependencies, scenes, denseRoute, systemInfo:sysInfo,
    data:JSON.parse(readFileSync(process.env.SHANGHAI_SNAPSHOT ?? 'data/snapshot.json')),
    tiles:JSON.parse(readFileSync(generated+'/tiles-meta.json'))
});
const variants = {
    baseline:['geojson','split'], A:['mvt','split'], B:['geojson','merged'], AB:['mvt','merged']
};
const startViews = {cold_overview:'overview', cold_square:'square', hot:'square', cross:'bund'};
const scenarios = mode === 'check' || gpuCheck ? Object.keys(scenes.views) :
    mode === 'pilot' ? ['hot','cross','cold_overview','cold_square'] :
    mode === 'smoke' ? ['cold_square'] : denseRoute ? ['hot'] : Object.keys(startViews);
const schedules = [
    ['baseline','A','AB','B'], ['A','B','baseline','AB'],
    ['B','AB','A','baseline'], ['AB','baseline','B','A']
];
const nrounds = ['formal','dense'].includes(mode) ? Number(roundsArg) : 1;
const pairBudget = 45000;
const percentile = (values, p) => values.slice().sort((a,b) => a-b)[Math.ceil(values.length * p) - 1];
const gpuVariant = variant => `${backend}-${variant}`;

let failed = 0;
try {
    for (let round = 1; round <= nrounds; round++) {
        const order = gpu ? (firstStyle === 'split' ? ['A','AB'] : ['AB','A']) :
            schedules[(round - 1) % schedules.length];
        for (const scenario of scenarios) {
            for (const [position, variant] of order.entries()) {
                const id = `${scenario}-${round}-${gpu ? gpuVariant(variant) : variant}`;
                const record = {id, scenario, round, variant, order:position + 1,
                    started_utc:new Date().toISOString(), status:'ok'};
                if (gpu) Object.assign(record, {backend, style:variants[variant][1]});
                const context = await browser.newContext({viewport:scenes.viewport, deviceScaleFactor:scenes.scale});
                const page = await context.newPage();
                const cdp = await context.newCDPSession(page);
                const runKey = randomUUID();
                const errors = [];
                page.on('pageerror', error => errors.push(String(error)));
                await cdp.send('Network.enable');
                await cdp.send('Network.setCacheDisabled', {cacheDisabled:scenario.startsWith('cold_')});
                let origin;
                let phaseStart = 0;
                let phaseEnd = Infinity;
                let tracing = false;
                try {
                    if (['trace','dense-trace','gpu-trace'].includes(mode) || (mode === 'pilot' && scenario === 'hot')) {
                        await cdp.send('Tracing.start', {transferMode:'ReturnAsStream',
                            categories:'devtools.timeline,disabled-by-default-devtools.timeline.frame,toplevel,blink.user_timing,loading,v8,gpu'});
                        tracing = true;
                    }
                    const [source, style] = variants[variant];
                    const view = startViews[scenario] ?? scenario;
                    await page.goto(`${base}/?source=${source}&style=${style}&view=${view}&run=${runKey}`,
                        {waitUntil:'domcontentloaded', timeout:pairBudget});
                    await page.waitForFunction(() => window.experiment?.events.some(e => e.type === 'idle'),
                        null, {timeout:pairBudget});
                    const facts = () => {
                        const {map, errors, events} = window.experiment;
                        const counts = {};
                        const visible = new Map();
                        for (const f of map.queryRenderedFeatures()) {
                            if (f.source === 'roads') visible.set(f.id, f.properties.highway);
                        }
                        for (const road of visible.values()) counts[road] = (counts[road] ?? 0) + 1;
                        return {origin:performance.timeOrigin, events, errors, counts, visible:visible.size,
                            bounds:map.getBounds().toArray(),
                            camera:{center:map.getCenter().toArray(), zoom:map.getZoom(),
                                bearing:map.getBearing(), pitch:map.getPitch()},
                            ids:[...visible.entries()].sort((a,b) => a[0]-b[0])};
                    };
                    const initial = await page.evaluate(facts);
                    origin = initial.origin;
                    if (gpu) {
                        record.renderer = await inspectRenderer(page);
                        verifyRenderer(record.renderer, backend);
                    }
                    if (!initial.visible) throw new Error('No initially visible roads');
                    record.initial_bounds = initial.bounds;
                    if (view === 'overview') {
                        const [[west,south],[east,north]] = initial.bounds;
                        if (west > roadBounds[0] || south > roadBounds[1] ||
                            east < roadBounds[2] || north < roadBounds[3]) {
                            throw new Error('Overview does not contain the road extent');
                        }
                    }
                    const initialIdle = initial.events.find(e => e.type === 'idle').at;
                    record.initial_idle_ms = initialIdle;
                    phaseEnd = initialIdle;
                    const animate = route => page.evaluate(([route, timeout]) => new Promise((resolve,reject) => {
                        const timer = setTimeout(() => reject(new Error('Animation idle timeout')), timeout);
                        window.experiment.animate(route).then(value => {clearTimeout(timer); resolve(value);}, reject);
                    }), [route,pairBudget]);
                    if (scenario === 'hot' || scenario === 'cross') {
                        if (denseRoute) await animate([{...denseRoute.start,duration:100}]);
                        const motion = denseRoute?.motion ?? scenes.hot;
                        if (scenario === 'hot') {
                            record.warmup = await animate(motion);
                            if (gpu) record.second_warmup = await animate(motion);
                        }
                        const active = await animate(scenario === 'hot' ? motion : [scenes.cross]);
                        phaseStart = active.start;
                        phaseEnd = active.end;
                        record.motion = active;
                        if (scenario === 'hot') {
                            if (!active.frames.length) throw new Error('No rAF samples');
                            record.frame_p95_ms = percentile(active.frames, .95);
                            record.slow_frames_gt_33ms = active.frames.filter(gap => gap > 33.333).length;
                        } else {
                            record.ready_ms = active.end - active.motionEnd;
                        }
                    } else {
                        record.ready_ms = initialIdle;
                    }
                    const final = (scenario === 'hot' || scenario === 'cross') ? await page.evaluate(facts) : initial;
                    if (!final.visible || final.errors.length || errors.length) {
                        throw new Error(`Invalid map: roads=${final.visible}, errors=${[...final.errors,...errors]}`);
                    }
                    record.visible_roads = final.visible;
                    record.by_highway = final.counts;
                    record.events = final.events;
                    if (gpu) {
                        record.camera = final.camera;
                        record.renderer_after = await inspectRenderer(page);
                        verifyRenderer(record.renderer_after, backend);
                        if (record.renderer_after.renderer !== record.renderer.renderer) throw new Error('WebGL renderer changed');
                        if (record.motion) record.frame_samples = record.motion.frames.length;
                    }
                    if (mode === 'check' || gpuCheck || mode === 'gpu-trace') write(`${id}-ids.json`, final.ids);
                    if (['check','pilot','trace','dense-trace','gpu-check','gpu-trace'].includes(mode)) {
                        await page.locator('.maplibregl-canvas').screenshot({path:`${directory}/${id}.png`});
                    }
                } catch (error) {
                    failed++;
                    record.status = 'failed';
                    record.error = String(error);
                } finally {
                    try {
                        const response = await fetch(`${base}/bench-network?run=${runKey}`, {signal:AbortSignal.timeout(5000)});
                        if (!response.ok) throw new Error(`Network endpoint HTTP ${response.status}`);
                        record.network = (await response.json()).map(entry => ({...entry,
                            start_ms:origin == null ? null : entry.requestStart-origin,
                            end_ms:origin == null ? null : entry.end-origin}));
                        if (record.status === 'ok') {
                            const active = record.network.filter(r => r.start_ms >= phaseStart-1 && r.start_ms <= phaseEnd+1);
                            const before = new Set(record.network.filter(r => r.start_ms < phaseStart-1).map(r => r.pathname));
                            record.request_count = active.length;
                            record.new_urls = new Set(active.filter(r => !before.has(r.pathname)).map(r => r.pathname)).size;
                            if (active.some(r => r.status !== 'finished')) throw new Error('Aborted road response in measured phase');
                            record.encoded_body_bytes = active.reduce((sum,r) => sum + r.payloadBytes, 0);
                            record.transfer_bytes = active.reduce((sum,r) => sum + r.payloadBytes+r.headerBytes, 0);
                            if (gpu && scenario === 'hot' && active.length) {
                                throw new Error(`GPU hot window issued ${active.length} road requests`);
                            }
                            if ((scenario.startsWith('cold_') || mode === 'smoke') && !record.transfer_bytes) {
                                throw new Error('Cold run had no observed road transfer');
                            }
                            if (scenario === 'cross' && variants[variant][0] === 'mvt' && !record.new_urls) {
                                throw new Error('Crossing had no new tile requests');
                            }
                        }
                    } catch (error) {
                        if (record.status === 'ok') failed++;
                        record.status = 'failed';
                        record.error = [record.error,String(error)].filter(Boolean).join(' | ');
                    }
                    if (tracing) {
                        try { await saveTrace(cdp, `${directory}/${id}.json.gz`); }
                        catch (error) { record.trace_error = String(error); failed++; }
                    }
                    await context.close();
                    appendFileSync(`${directory}/runs.jsonl`, JSON.stringify(record) + '\n');
                    console.log(id, record.status, record.ready_ms?.toFixed(1),
                        record.frame_p95_ms?.toFixed(1), record.request_count, record.error ?? '');
                }
            }
        }
    }
} finally {
    await browser.close();
}
if (failed) process.exitCode = 1;
