import {createHash} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {chromium} from 'playwright-core';
import {PNG} from 'pngjs';

const scenes=JSON.parse(readFileSync('bench/scenes.json'));
const tileMeta=JSON.parse(readFileSync('generated/tiles-meta.json'));
const [west,south,east,north]=JSON.parse(readFileSync('generated/roads-meta.json')).road_bbox;
const z=14,size=2**z;
const tileXY=([lng,lat])=>[(lng+180)/360*size,
    (1-Math.asinh(Math.tan(lat*Math.PI/180))/Math.PI)/2*size];
const route=[scenes.views.square.center,scenes.views.bund.center,scenes.views.lujiazui.center];
const xs=route.map(point=>tileXY(point)[0]),ys=route.map(point=>tileXY(point)[1]);
const coordinates=[];
for(let x=Math.floor(Math.min(...xs))-2;x<=Math.floor(Math.max(...xs))+2;x++)
 for(let y=Math.floor(Math.min(...ys))-2;y<=Math.floor(Math.max(...ys))+2;y++)
  if(x>=0&&y>=0&&x<size&&y<size)coordinates.push([x,y]);
const manifest=new Set(JSON.parse(readFileSync('generated/tiles-manifest.json')));
const keys=coordinates.map(([x,y])=>`${z}/${x}/${y}`).filter(key=>manifest.has(`${key}.pbf`));
const output='generated/experimental-road-raster';
mkdirSync(`${output}/tiles/${z}`,{recursive:true});
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH??
 'C:/Program Files/Google/Chrome/Application/chrome.exe',args:['--use-gl=angle','--use-angle=swiftshader','--enable-webgl'],headless:true});
const files={};
try{
 const page=await browser.newPage({viewport:{width:1280,height:800},deviceScaleFactor:1});
 await page.goto((process.env.SHANGHAI_BASE??'http://127.0.0.1:4173')+'/?source=mvt&style=split&view=square');
 await page.waitForFunction(()=>window.experiment?.map.isStyleLoaded()&&
  window.experiment.map.queryRenderedFeatures().some(feature=>feature.source==='roads'),null,{timeout:60000});
 await page.setViewportSize({width:512,height:512});
 await page.evaluate(()=>{
  document.querySelector('header')?.remove();
  const container=document.querySelector('#map');
  Object.assign(container.style,{position:'fixed',inset:'0',width:'512px',height:'512px'});
  document.querySelectorAll('.maplibregl-ctrl').forEach(element=>element.remove());
  window.experiment.map.resize();
 });
 for(const key of keys){
  const [,x,y]=key.split('/').map(Number);
  const center=[(x+.5)/size*360-180,Math.atan(Math.sinh(Math.PI*(1-2*(y+.5)/size)))*180/Math.PI];
  await page.evaluate(({center,z})=>{const map=window.experiment.map;map.jumpTo({center,zoom:z});map.triggerRepaint();},{center,z});
  await page.waitForFunction(()=>window.experiment.map.isSourceLoaded('roads')&&window.experiment.map.loaded(),
   null,{timeout:30000});
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  const image=await page.locator('.maplibregl-canvas').screenshot();
  const path=`${output}/tiles/${key}.png`;
  mkdirSync(path.slice(0,path.lastIndexOf('/')),{recursive:true});writeFileSync(path,image);
  files[`${key}.png`]={bytes:image.length,sha256:createHash('sha256').update(image).digest('hex')};
  console.log(key,image.length);
 }
}finally{await browser.close();}
const empty=new PNG({width:1,height:1,alpha:true});
empty.data.fill(0);writeFileSync(`${output}/empty.png`,PNG.sync.write(empty));
const rasterManifest={source:'same pre-generated MVT and MapLibre split road style',tileSize:512,imageSize:512,
 zoom:z,roadBounds:[west,south,east,north],route,coordinates:coordinates.map(([x,y])=>`${z}/${x}/${y}`),
 renderedTiles:Object.keys(files).length,tilesetSha256:tileMeta.tileSetSha256,files};
writeFileSync(`${output}/manifest.json`,JSON.stringify(rasterManifest,null,2)+'\n');
console.log(JSON.stringify({renderedTiles:Object.keys(files).length,routeTiles:coordinates.length,
 bytes:Object.values(files).reduce((sum,file)=>sum+file.bytes,0),manifest:`${output}/manifest.json`},null,2));
