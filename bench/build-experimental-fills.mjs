import {chromium} from 'playwright-core';
import {createHash} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {inspectRenderer,verifyRenderer} from './browser-evidence.mjs';
import {fillIds} from './experimental-fills.mjs';

const tasks=JSON.parse(readFileSync('bench/task-scenes.json'));
const base=process.env.SHANGHAI_BASE??'http://127.0.0.1:4173';
const output='generated/experimental-fills';
const margin=16;
const size=512;
const viewport={width:size+2*margin,height:size+2*margin};
const jobs=[];
for(const [route,z] of [['dense',13],['central',14]]){
    const scale=2**z;
    const mercator=(lng,lat)=>[(lng+180)/360*scale,
        (1-Math.asinh(Math.tan(lat*Math.PI/180))/Math.PI)/2*scale];
    const corners=tasks.routes[route].slice(route==='central'?1:0).map(key=>mercator(...tasks.views[key].center));
    const [xs,ys]=[0,1].map(i=>corners.map(c=>c[i]));
    // A three-tile margin covers the widest view and intermediate points along easing.
    for(let x=Math.floor(Math.min(...xs))-3;x<=Math.floor(Math.max(...xs))+3;x++){
        for(let y=Math.floor(Math.min(...ys))-3;y<=Math.floor(Math.max(...ys))+3;y++){
            const lng=(x+.5)/scale*360-180;
            const lat=Math.atan(Math.sinh(Math.PI*(1-2*(y+.5)/scale)))*180/Math.PI;
            jobs.push({z,x,y,center:[lng,lat]});
        }
    }
}
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH??
    'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
const files={};
try{
    const page=await browser.newPage({viewport,deviceScaleFactor:2});
    await page.goto(base+'/?context=full&source=mvt&style=split&tiles=filter&view=dense-start');
    await page.waitForFunction(()=>window.experiment?.map.isStyleLoaded(),null,{timeout:45000});
    const renderer=await inspectRenderer(page);
    verifyRenderer(renderer,'hardware');
    await page.evaluate(fillIds=>{
        const {map}=window.experiment;
        const style=map.getStyle();
        map.remove();
        document.body.replaceChildren();
        const container=document.createElement('div');
        Object.assign(container.style,{position:'fixed',inset:'0'});
        document.body.append(container);
        window.fillMap=new maplibregl.Map({container,attributionControl:false,
            center:[121.46,31.24],zoom:13,renderWorldCopies:false,fadeDuration:0,
            style:{version:8,sources:{reference:style.sources.reference},
                layers:style.layers.filter(layer=>layer.type==='background'||fillIds.includes(layer.id))}});
    },fillIds);
    for(const {z,x,y,center} of jobs){
        await page.evaluate(({center,zoom})=>new Promise((resolve,reject)=>{
            const map=window.fillMap;
            const timeout=setTimeout(()=>reject(new Error('Fill tile render timeout')),20000);
            map.once('idle',()=>{clearTimeout(timeout);resolve();});
            map.jumpTo({center,zoom});
            map.triggerRepaint();
        }),{center,zoom:z});
        const image=await page.screenshot({clip:{x:margin,y:margin,width:size,height:size}});
        mkdirSync(output+'/'+z+'/'+x,{recursive:true});
        const key=z+'/'+x+'/'+y+'.png';
        writeFileSync(output+'/'+key,image);
        files[key]={bytes:image.length,sha256:createHash('sha256').update(image).digest('hex')};
    }
    const source='generated/basemap/manifest.json';
    writeFileSync(output+'/manifest.json',JSON.stringify({renderer,browser:browser.version(),viewport,
        dpr:2,fillIds,source,sourceManifestSha256:createHash('sha256').update(readFileSync(source)).digest('hex'),files},null,2));
    console.log(Object.keys(files).length+' static fill tiles');
}finally{await browser.close();}
