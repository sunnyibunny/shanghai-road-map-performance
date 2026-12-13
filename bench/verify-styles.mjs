import {spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {copyFileSync,existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright-core';
import {inspectRenderer,softwareArgs} from './browser-evidence.mjs';

const label = process.argv[2] ?? `verify-${Date.now()}-${randomUUID().slice(0,8)}`;
if (!/^[\w-]+$/.test(label)) throw new Error('Invalid verification label');
const output = resolve('results/style-verification',label);
if (existsSync(output)) throw new Error('Use a new label: '+output);
const python = process.env.SHANGHAI_STYLE_PYTHON ?? resolve('.venv',
    process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const generated=resolve(process.env.SHANGHAI_GENERATED??'generated');
if (!existsSync(join(generated,'tiles-manifest.json'))) throw new Error('Prepare the original Shanghai roads and tiles first, or set SHANGHAI_GENERATED to a verified Shanghai artifact directory.');
const env = {...process.env,SHANGHAI_PORT:'0',SHANGHAI_GENERATED:generated,
    SHANGHAI_STYLE:resolve('web/roads.json'),SHANGHAI_TILING:resolve('web/tiling.json'),
    SHANGHAI_RESULTS:output,CHROME_PATH:process.env.CHROME_PATH ??
        'C:/Program Files/Google/Chrome/Application/chrome.exe'};
mkdirSync(output,{recursive:true});
const save = (name,data) => writeFileSync(resolve(output,name),JSON.stringify(data,null,2)+'\n');
const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex');
function run(exe,args) {
    return new Promise((ok,fail)=>{
        const child = spawn(exe,args,{env,stdio:'inherit',windowsHide:true});
        child.once('error',fail);
        child.once('exit',code=>code===0?ok():fail(new Error(args[0]+' exited '+code)));
    });
}
const server = spawn(process.execPath,['scripts/server.mjs'],{env,stdio:['ignore','pipe','inherit'],windowsHide:true});
let started = '', error, browser;
server.once('error',value=>{error=value;});
const closed = new Promise(done=>server.once('close',done));
server.stdout.setEncoding('utf8');
server.stdout.on('data',data=>{started+=data;});
try {
    for (let i=0;i<100&&!env.SHANGHAI_BASE;i++) {
        if (error || server.exitCode!==null) throw error ?? new Error('Test server exited during startup');
        env.SHANGHAI_BASE=started.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
        if (!env.SHANGHAI_BASE) await delay(150);
    }
    if (!env.SHANGHAI_BASE) throw new Error('Test server startup timed out');
    browser = await chromium.launch({executablePath:env.CHROME_PATH,headless:true,args:softwareArgs});
    const metadata = {captured_utc:new Date().toISOString(),browser:browser.version(),node:process.version,
        maplibre:JSON.parse(readFileSync('package-lock.json')).packages['node_modules/maplibre-gl'].version,
        config_sha256:sha('web/roads.json'),page_sha256:sha('web/map.mjs'),renders:{}};
    for (const variant of ['split','merged']) {
        const page = await browser.newPage();
        const url = `${env.SHANGHAI_BASE}/?source=geojson&style=${variant}&view=square`;
        await page.goto(url,{waitUntil:'domcontentloaded'});
        await page.waitForFunction(()=>window.experiment?.events.some(e=>e.type==='idle'),null,{timeout:45000});
        const result = await page.evaluate(async ()=>{
            const {map,errors} = window.experiment;
            if (errors.length || !map.queryRenderedFeatures().some(f=>f.source==='roads')) {
                throw new Error('Road layer did not render successfully: '+errors.join('; '));
            }
            const {version,sources,layers}=map.getStyle();
            const {data,...source}=sources.roads;
            const bytes = new TextEncoder().encode(JSON.stringify(data));
            const digest = new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
            source.data_sha256 = Array.from(digest,x=>x.toString(16).padStart(2,'0')).join('');
            source.feature_count = data?.features?.length ?? null;
            return {version,zoom_domain:[map.getMinZoom(),map.getMaxZoom()],source,
                layers:layers.filter(layer=>layer.source==='roads')};
        });
        save(variant+'.json',result);
        metadata.renders[variant]={query:new URL(url).search,renderer:await inspectRenderer(page)};
        await page.close();
    }
    await browser.close();
    browser = null;
    copyFileSync('web/roads.json',resolve(output,'roads.json'));
    copyFileSync('requirements-style-verification.txt',resolve(output,'requirements-style-verification.txt'));
    save('export.json',metadata);
    await run(python,['bench/verify-style-rules.py',output]);
    await run(process.execPath,['bench/run.mjs','check','1','regression']);
    await run(process.execPath,['bench/check.mjs',resolve(output,'checks/regression')]);
    const rows = JSON.parse(readFileSync(resolve(output,'checks/regression/comparison.json')));
    save('verification.json',{status:'passed',solver:'result.json',visual_comparisons:rows.length,
        visual:'checks/regression/comparison.json'});
    console.log('Verification evidence: '+output);
} catch (failure) {
    save('verification.json',{status:'failed',error:String(failure)});
    throw failure;
} finally {
    await browser?.close();
    server.kill();
    await closed;
}
