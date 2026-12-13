import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdirSync,writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright-core';
import {readJSON} from './profiles.mjs';

const dir=process.argv[2]??'results/workbench/verification';
mkdirSync(dir,{recursive:true});
const server=spawn(process.execPath,['scripts/workbench.mjs'],{
    env:{...process.env,SHANGHAI_WORKBENCH_PORT:'0'},windowsHide:true,stdio:['ignore','pipe','inherit']
});
let browser,base,successful,cancelled,cancelledService;
const stdout=[];
server.stdout.setEncoding('utf8');
server.stdout.on('data',data=>{stdout.push(data);process.stdout.write(data);});
const until=async (check,ms=200000)=>{
    for(let i=0;i<ms/500;i++){
        const found=await check();
        if(found)return found;
        if(server.exitCode!==null)throw new Error('Workbench test server exited');
        await delay(500);
    }
    throw new Error('Workbench verification timed out');
};
const index=async()=>await (await fetch(base+'/api/index')).json();
const post=(name,body)=>fetch(base+'/api/'+name,{method:'POST',
    headers:{origin:base,'content-type':'application/json'},body:JSON.stringify(body)});
try {
    base=await until(()=>stdout.join('').match(/http:\/\/127\.0\.0\.1:\d+/)?.[0],10000);
    const chrome=process.env.CHROME_PATH??'C:/Program Files/Google/Chrome/Application/chrome.exe';
    browser=await chromium.launch({executablePath:chrome,headless:true});
    const page=await browser.newPage({viewport:{width:1360,height:960}});
    const errors=[];
    page.on('pageerror',error=>errors.push(String(error)));
    await page.goto(base+'/workbench');
    const frame=page.frameLocator('#report');
    await frame.getByRole('heading',{name:'上海区域地图实验结果'}).waitFor();
    const expected=readJSON('results/workbench/shanghai/historical-c1/statistics.json');
    const historical=await frame.locator('.card b').allTextContents();
    const format = n=>Number(n.toFixed(2)).toLocaleString('zh-CN');
    for(const [i,key] of ['whole_ready_ms','frame_p95_ms','task_ms'].entries()){
        assert.equal(historical[i],`${format(expected.stats['software-geojson'][key].median)} → ${format(expected.stats['hardware-mvt'][key].median)} ms`);
    }
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(()=>document.activeElement.id),'city');
    await page.screenshot({path:dir+'/historical.png'});
    const blocked=await fetch(base+'/api/run',{method:'POST',headers:{origin:'https://example.com','content-type':'application/json'},body:'{}'});
    assert.equal(blocked.status,403);
    assert.equal((await post('run',{city:'../outside'})).status,400);
    await page.getByRole('button',{name:'开始运行'}).click();
    const active=await until(async()=>(await index()).active);
    const duplicate=await post('run',{city:'shanghai',mode:'smoke',route:'central',rounds:1});
    assert.equal(duplicate.status,409);
    assert.equal((await duplicate.json()).runId,active.runId);
    const progress=[];
    successful=await until(async()=>{
        const m=(await index()).results.find(r=>r.runId===active.runId);
        if(m&&progress.at(-1)!==m.stage)progress.push(m.stage);
        return m&&m.status!=='running'?m:null;
    },240000);
    assert.equal(successful.status,'completed');
    assert.equal(successful.progress.accepted,1);
    await page.waitForFunction(id=>document.querySelector('#report').src.includes(id),successful.runId);
    await frame.getByText('快速验证只有一轮，结果用于核对流程和证据。').waitFor();
    await page.screenshot({path:dir+'/web-completed.png'});
    const offline=await browser.newPage({viewport:{width:1360,height:960}});
    const report=pathToFileURL(resolve('results/workbench/shanghai',successful.runId,'report.html')).href;
    await offline.context().setOffline(true);
    await offline.goto(report);
    await offline.getByRole('heading',{name:'同轮配对差值'}).waitFor();
    assert.equal(await offline.locator('svg').count(),8);
    await offline.screenshot({path:dir+'/offline.png'});
    await offline.close();
    const hasSecondCity=(await index()).cities.some(c=>c.id==='hong-kong') &&
        (await index()).results.some(r=>r.city==='hong-kong'&&r.status==='completed');
    if(hasSecondCity){
        await page.locator('#result-city').selectOption('hong-kong');
        await frame.getByRole('heading',{name:'香港区域地图实验结果'}).waitFor();
        await page.screenshot({path:dir+'/second-city.png'});
    }
    await page.getByRole('button',{name:'开始运行'}).click();
    const toCancel=await until(async()=>(await index()).active);
    const manifest=`results/workbench/${toCancel.city}/${toCancel.runId}/run-manifest.json`;
    const measured=await until(()=>{
        try{const m=readJSON(manifest);return m.stage==='sampling'?m:null;}
        catch{return null;}
    },120000);
    cancelledService=measured.service;
    await page.getByRole('button',{name:'取消当前运行'}).click();
    cancelled=await until(async()=>{
        const m=(await index()).results.find(r=>r.runId===toCancel.runId);
        return m&&m.status!=='running'?m:null;
    },35000);
    assert.equal(cancelled.status,'cancelled');
    assert.equal(readJSON(manifest).serviceStopped,true);
    await assert.rejects(fetch(cancelledService,{signal:AbortSignal.timeout(2000)}));
    assert.deepEqual(errors,[]);
    writeFileSync(dir+'/verification.json',JSON.stringify({defaultHistorical:historical,keyboardFocus:'city',
        duplicateRun:duplicate.status,crossOrigin:blocked.status,progress,successful:successful.runId,
        cancelled:cancelled.runId,cancelledDuring:'sampling',cancelledServiceStopped:true,
        secondCity:hasSecondCity,offline:'passed',errors},null,2));
}finally{
    if(base){
        const active=await index().then(r=>r.active).catch(()=>null);
        if(active){
            await post('cancel',{runId:active.runId}).catch(()=>{});
            await until(async()=>!(await index()).active,20000).catch(()=>{});
        }
    }
    await browser?.close();
    server.kill();
}
