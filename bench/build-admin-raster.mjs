import {createHash} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {chromium} from 'playwright-core';
import {inspectRenderer,verifyRenderer} from './browser-evidence.mjs';

const tasks=JSON.parse(readFileSync('bench/task-scenes.json'));
const base=process.env.SHANGHAI_BASE??'http://127.0.0.1:4173';
const output='generated/experimental-admin-raster-compact';
const margin=16,size=512,zByRoute={dense:13,central:14},jobs=[];
for(const [route,z] of Object.entries(zByRoute)){
    const scale=2**z;
    const mercator=(lng,lat)=>[(lng+180)/360*scale,
        (1-Math.asinh(Math.tan(lat*Math.PI/180))/Math.PI)/2*scale];
    const corners=tasks.routes[route].slice(route==='central'?1:0).map(key=>mercator(...tasks.views[key].center));
    const xs=corners.map(c=>c[0]),ys=corners.map(c=>c[1]);
    for(let x=Math.floor(Math.min(...xs))-3;x<=Math.floor(Math.max(...xs))+3;x++)
        for(let y=Math.floor(Math.min(...ys))-3;y<=Math.floor(Math.max(...ys))+3;y++){
            const lng=(x+.5)/scale*360-180;
            const lat=Math.atan(Math.sinh(Math.PI*(1-2*(y+.5)/scale)))*180/Math.PI;
            jobs.push({route,z,x,y,center:[lng,lat]});
        }
}
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH??
    'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
const files={};
try{
    const page=await browser.newPage({viewport:{width:size+2*margin,height:size+2*margin},deviceScaleFactor:2});
    await page.goto(base+'/?context=full&source=mvt&style=split&tiles=filter&view=dense-start');
    await page.waitForFunction(()=>window.experiment?.map.isStyleLoaded(),null,{timeout:45000});
    const renderer=await inspectRenderer(page);
    verifyRenderer(renderer,'hardware');
    if(!renderer.renderer.includes('Iris(R) Xe'))throw new Error('Expected Intel Iris Xe');
    await page.evaluate(()=>{
        const {map}=window.experiment,style=map.getStyle();
        map.remove();document.body.replaceChildren();
        const container=document.createElement('div');
        Object.assign(container.style,{position:'fixed',inset:'0'});document.body.append(container);
        window.fillMap=new maplibregl.Map({container,attributionControl:false,
            center:[121.46,31.24],zoom:13,renderWorldCopies:false,fadeDuration:0,
            style:{version:8,sources:{reference:style.sources.reference},
                layers:style.layers.filter(layer=>layer.type==='background'||
                    ['admin-land','district-outline','local-admin'].includes(layer.id))}});
    });
    for(const {route,z,x,y,center} of jobs){
        await page.evaluate(({center,zoom})=>new Promise((resolve,reject)=>{
            const map=window.fillMap,timeout=setTimeout(()=>reject(new Error('Admin tile render timeout')),20000);
            map.once('idle',()=>{clearTimeout(timeout);resolve();});map.jumpTo({center,zoom});map.triggerRepaint();
        }),{center,zoom:z});
        const image=await page.screenshot({clip:{x:margin,y:margin,width:size,height:size}});
        const key=`${route}/${z}/${x}/${y}.png`;
        mkdirSync(`${output}/${route}/${z}/${x}`,{recursive:true});
        writeFileSync(`${output}/${key}`,image);
        files[key]={bytes:image.length,sha256:createHash('sha256').update(image).digest('hex')};
    }
    const manifest={renderer,browser:browser.version(),dpr:2,tileSize:512,imageSize:1024,
        layers:['admin-land','district-outline','local-admin'],source:'generated/basemap/manifest.json',files};
    writeFileSync(output+'/manifest.json',JSON.stringify(manifest,null,2)+'\n');
    console.log(JSON.stringify({renderer,browser:browser.version(),tiles:Object.keys(files).length,
        bytes:Object.values(files).reduce((sum,file)=>sum+file.bytes,0)},null,2));
}finally{await browser.close();}
