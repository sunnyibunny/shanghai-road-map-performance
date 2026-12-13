import {chromium} from 'playwright-core';
import {mkdirSync,writeFileSync} from 'node:fs';
import {applyLayeredBackground} from './layered-background.mjs';
import {inspectRenderer,verifyRenderer} from './browser-evidence.mjs';

const root=process.argv[2]??'results/layered-background-validation/motion';
const base=process.env.SHANGHAI_BASE??'http://127.0.0.1:4218';
mkdirSync(root,{recursive:true});
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH??
    'C:/Program Files/Google/Chrome/Application/chrome.exe'});
const results=[];
try{
    for(const dpr of [2,1]){
        const context=await browser.newContext({viewport:{width:2250,height:1660},deviceScaleFactor:dpr});
        const page=await context.newPage();
        try{
            await page.goto(base+'/?context=full&source=mvt&style=split&view=dense-start&resolution=original');
            await page.waitForFunction(()=>window.fullMap?.state.firstReady);
            const renderer=await inspectRenderer(page);
            verifyRenderer(renderer,'hardware');
            const initial=await applyLayeredBackground(page,.5);
            await page.evaluate(()=>{
                const {map,layeredBackground}=window.experiment;
                const bg=layeredBackground.background;
                const camera=m=>[...m.getCenter().toArray(),m.getZoom(),m.getBearing(),m.getPitch()];
                const probe=window.layeredWitness={frames:[],resizes:[],stage:'input'};
                let painted=camera(bg);
                bg.on('render',()=>{painted=camera(bg);});
                map.on('render',()=>{
                    const rects=[map,bg].map(m=>{
                        const r=m.getCanvas().getBoundingClientRect();
                        return [r.x,r.y,r.width,r.height];
                    });
                    probe.frames.push({at:performance.now(),stage:probe.stage,camera:camera(map),
                        backgroundPainted:painted,rects,moving:map.isMoving()});
                });
            });
            const cdp=await context.newCDPSession(page);
            const sample=[];
            let index=0;
            cdp.on('Page.screencastFrame',event=>{
                if(index++%5===0)sample.push({at:event.metadata.timestamp,data:event.data});
                void cdp.send('Page.screencastFrameAck',{sessionId:event.sessionId}).catch(()=>{});
            });
            await cdp.send('Page.startScreencast',{format:'jpeg',quality:80,maxWidth:1200,maxHeight:900});
            await page.mouse.move(1200,780);
            await page.mouse.down();
            await page.mouse.move(650,920,{steps:12});
            await page.mouse.move(1450,690,{steps:12});
            await page.mouse.up();
            await page.mouse.wheel(0,-480);
            await page.waitForTimeout(90);
            await page.mouse.wheel(0,480);
            await page.evaluate(async ()=>{
                const {map,layeredBackground}=window.experiment;
                const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
                map.easeTo({center:[121.50,31.24],zoom:14.4,duration:420});
                await wait(120);
                map.easeTo({center:[121.46,31.24],zoom:12.6,duration:420});
                await new Promise(resolve=>map.once('idle',resolve));
                await layeredBackground.settle();
            });
            await cdp.send('Page.stopScreencast');
            for(const [i,frame] of sample.entries()){
                writeFileSync(root+'/dpr'+dpr+'-'+String(i).padStart(2,'0')+'.jpeg',Buffer.from(frame.data,'base64'));
            }
            for(const viewport of [{width:1280,height:800},{width:2250,height:1660}]){
                await page.evaluate(()=>{window.layeredWitness.stage='resize';});
                await page.setViewportSize(viewport);
                await page.waitForFunction(({width,height})=>{
                    const {map,layeredBackground}=window.experiment;
                    return [map,layeredBackground.background].every(m=>{
                        const canvas=m.getCanvas();
                        return canvas.clientWidth===width&&canvas.clientHeight===height-64;
                    });
                },viewport);
                await page.evaluate(()=>{
                    const {map,layeredBackground}=window.experiment;
                    map.redraw();
                    window.layeredWitness.resizes.push({foreground:window.experiment.resolution.size(),
                        background:layeredBackground.size()});
                });
            }
            const observed=await page.evaluate(()=>({
                ...window.layeredWitness,errors:window.experiment.layeredBackground.faults
            }));
            const cameraMismatches=observed.frames.filter(x=>x.camera.some((v,i)=>Math.abs(v-x.backgroundPainted[i])>1e-7));
            const layoutMismatches=observed.frames.filter(x=>x.rects[0].some((v,i)=>Math.abs(v-x.rects[1][i])>.5));
            results.push({dpr,renderer,initial,screencast:sample.map(x=>x.at),
                ...observed,cameraMismatches,layoutMismatches,
                passed:!cameraMismatches.length&&!layoutMismatches.length&&!observed.errors.length&&
                    observed.frames.some(f=>f.moving)&&sample.length>0});
        }catch(error){
            results.push({dpr,passed:false,error:String(error)});
        }finally{
            await context.close();
            writeFileSync(root+'/motion.json',JSON.stringify(results,null,2));
        }
    }
}finally{
    await browser.close();
}
console.table(results.map(r=>({dpr:r.dpr,passed:r.passed,frames:r.frames?.length,
    cameraMismatches:r.cameraMismatches?.length,layoutMismatches:r.layoutMismatches?.length,error:r.error})));
if(results.some(r=>!r.passed))process.exitCode=1;
