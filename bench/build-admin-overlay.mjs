import {createHash} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {chromium} from 'playwright-core';
import {inspectRenderer,verifyRenderer} from './browser-evidence.mjs';

const tasks=JSON.parse(readFileSync('bench/task-scenes.json'));
const base=process.env.SHANGHAI_BASE??'http://127.0.0.1:4173';
const output='generated/experimental-admin-overlay',margin=16,size=512,zByRoute={dense:13,central:14},jobs=[];
for(const [route,z] of Object.entries(zByRoute)){
    const scale=2**z,mercator=(lng,lat)=>[(lng+180)/360*scale,
        (1-Math.asinh(Math.tan(lat*Math.PI/180))/Math.PI)/2*scale];
    const corners=tasks.routes[route].slice(route==='central'?1:0).map(key=>mercator(...tasks.views[key].center));
    const xs=corners.map(c=>c[0]),ys=corners.map(c=>c[1]);
    for(let x=Math.floor(Math.min(...xs))-3;x<=Math.floor(Math.max(...xs))+3;x++)
        for(let y=Math.floor(Math.min(...ys))-3;y<=Math.floor(Math.max(...ys))+3;y++){
            const lng=(x+.5)/scale*360-180,lat=Math.atan(Math.sinh(Math.PI*(1-2*(y+.5)/scale)))*180/Math.PI;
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
    const renderer=await inspectRenderer(page);verifyRenderer(renderer,'hardware');
    if(!renderer.renderer.includes('Iris(R) Xe'))throw new Error('Expected Intel Iris Xe');
    await page.evaluate(()=>{
        const {map}=window.experiment,style=map.getStyle();map.remove();document.body.replaceChildren();
        const container=document.createElement('div');Object.assign(container.style,{position:'fixed',inset:'0'});
        document.body.append(container);
        window.fillMap=new maplibregl.Map({container,attributionControl:false,center:[121.46,31.24],zoom:13,
            renderWorldCopies:false,fadeDuration:0,preserveDrawingBuffer:true,
            style:{version:8,sources:{reference:style.sources.reference},
                layers:style.layers.filter(layer=>layer.id==='admin-land')}});
    });
    for(const {route,z,x,y,center} of jobs){
        await page.evaluate(({center,zoom})=>new Promise((resolve,reject)=>{
            const map=window.fillMap,timeout=setTimeout(()=>reject(new Error('Admin overlay render timeout')),20000);
            map.once('idle',()=>{clearTimeout(timeout);resolve();});map.jumpTo({center,zoom});map.triggerRepaint();
        }),{center,zoom:z});
        const bytes=await page.evaluate(({size,margin})=>{
            const source=window.fillMap.getCanvas(),canvas=document.createElement('canvas');
            canvas.width=canvas.height=size*2;
            canvas.getContext('2d').drawImage(source,margin*2,margin*2,size*2,size*2,0,0,size*2,size*2);
            return canvas.toDataURL('image/png').split(',')[1];
        },{size,margin});
        const image=Buffer.from(bytes,'base64'),key=`${route}/${z}/${x}/${y}.png`,path=output+'/'+key;
        mkdirSync(path.slice(0,path.lastIndexOf('/')),{recursive:true});writeFileSync(path,image);
        files[key]={bytes:image.length,sha256:createHash('sha256').update(image).digest('hex')};
    }
    writeFileSync(output+'/manifest.json',JSON.stringify({renderer,browser:browser.version(),dpr:2,
        tileSize:512,imageSize:1024,alpha:true,layers:['admin-land'],files},null,2)+'\n');
    console.log(JSON.stringify({tiles:Object.keys(files).length,
        bytes:Object.values(files).reduce((sum,file)=>sum+file.bytes,0)},null,2));
}finally{await browser.close();}
