import {readFileSync, writeFileSync} from 'node:fs';
import {PNG} from 'pngjs';

const directory = process.argv[2] ?? 'results/checks/visual-r1';
const views = Object.keys(JSON.parse(readFileSync('bench/scenes.json')).views);
const output = [];
for (const view of views) {
    const base = `${directory}/${view}-1-baseline`;
    const ids = new Map(JSON.parse(readFileSync(base + '-ids.json')));
    const original = PNG.sync.read(readFileSync(base + '.png'));
    for (const variant of ['A','B','AB']) {
        const path = `${directory}/${view}-1-${variant}`;
        const compared = new Map(JSON.parse(readFileSync(path + '-ids.json')));
        const image = PNG.sync.read(readFileSync(path + '.png'));
        if (image.width !== original.width || image.height !== original.height) throw new Error('Viewport mismatch');
        const lost = [...ids].filter(([id]) => !compared.has(id));
        const added = [...compared].filter(([id]) => !ids.has(id));
        const mismatchedCategory = [...ids].filter(([id, road]) => compared.has(id) && compared.get(id) !== road);
        let changed = 0;
        let strong = 0;
        let sum = 0;
        for (let i = 0; i < original.data.length; i += 4) {
            const delta = Math.max(...[0,1,2].map(c => Math.abs(original.data[i+c]-image.data[i+c])));
            if (delta > 0) changed++;
            if (delta > 16) strong++;
            sum += delta;
        }
        const pixels = image.width * image.height;
        output.push({view, variant, baselineIds:ids.size, observedIds:compared.size, lost, added,
            mismatchedCategory, changed, strong, pixels, meanMaxChannelDelta:sum/pixels});
    }
}
writeFileSync(directory + '/comparison.json', JSON.stringify(output, null, 2));
console.table(output.map(({view, variant, baselineIds, observedIds, lost, added, mismatchedCategory, strong, pixels}) =>
    ({view, variant, baselineIds, observedIds, lost:lost.length, added:added.length,
        mismatchedCategory:mismatchedCategory.length, strongPct:(100*strong/pixels).toFixed(3)})));
if (output.some(row => !row.baselineIds || row.lost.length || row.added.length ||
    row.mismatchedCategory.length || row.strong || (row.variant === 'A' && row.changed))) {
    process.exitCode = 1;
}
