import {readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {PNG} from 'pngjs';

const [directory] = process.argv.slice(2);
if (!directory) throw new Error('Usage: node bench/gpu-check.mjs <GPU check or pilot batch>');
const rows = readFileSync(join(directory,'runs.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
const path = (row,suffix) => join(directory,row.artifact_dir,row.id+suffix);
const groups = ['software-split','software-merged','hardware-split','hardware-merged'];
const batch = JSON.parse(readFileSync(join(directory,'batch.json')));
const scenes = JSON.parse(readFileSync('bench/scenes.json'));
const route = JSON.parse(readFileSync('bench/dense-route.json'));
const targets = batch.mode === 'check' ? scenes.views : {hot:route.motion.at(-1)};
const report = [];
const read = (r,suffix) => readFileSync(path(r,suffix));
const sameCamera = (actual,target) => actual && [actual.zoom-target.zoom,...actual.center.map((x,i) => x-target.center[i]),
    actual.pitch,actual.bearing].every(x => Math.abs(x)<1e-8);
for (const [scenario,target] of Object.entries(targets)) {
    const views = groups.map(group => rows.find(row => row.scenario === scenario && group === `${row.backend}-${row.style}`));
    if (views.some(row => !row?.round_accepted)) throw new Error(`Missing valid group in ${scenario}`);
    const reference = views[0];
    const referenceIds = new Map(JSON.parse(read(reference,'-ids.json')));
    const base = PNG.sync.read(read(reference,'.png'));
    for (const [i,row] of views.entries()) {
        const ids = new Map(JSON.parse(read(row,'-ids.json')));
        const lost = [...referenceIds].filter(([id]) => !ids.has(id));
        const added = [...ids].filter(([id]) => !referenceIds.has(id));
        const category = [...ids].filter(([id,value]) => referenceIds.has(id) && referenceIds.get(id) !== value);
        const image = PNG.sync.read(read(row,'.png'));
        if (image.width !== base.width || image.height !== base.height) throw new Error('Viewport size mismatch');
        let changed = 0;
        let strong = 0;
        let sum = 0;
        for (let j = 0; j < base.data.length; j += 4) {
            const max = Math.max(Math.abs(base.data[j]-image.data[j]),Math.abs(base.data[j+1]-image.data[j+1]),
                Math.abs(base.data[j+2]-image.data[j+2]));
            changed += Number(max > 0);
            strong += Number(max > 16);
            sum += max;
        }
        const pixels = image.width*image.height;
        const camera = sameCamera(row.camera,target);
        const passed = referenceIds.size > 0 && camera && !lost.length && !added.length && !category.length &&
            sum/pixels < 2 && strong/pixels < .02;
        report.push({scenario,group:groups[i],visible:ids.size,camera,lost,added,category,changed,strong,
            pixels,meanMaxChannelDelta:sum/pixels,passed});
    }
}
writeFileSync(join(directory,'comparison.json'),JSON.stringify(report,null,2));
console.table(report.map(r => ({scenario:r.scenario,group:r.group,visible:r.visible,
    camera:r.camera,changed:r.changed,strong:r.strong,mean:r.meanMaxChannelDelta.toFixed(4),passed:r.passed})));
if (report.some(r => !r.passed)) process.exitCode = 1;
