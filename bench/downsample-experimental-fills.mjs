import {createHash} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {chromium} from 'playwright-core';

const input='generated/experimental-fills';
const output='generated/experimental-fills-half';
const manifest=JSON.parse(readFileSync(input+'/manifest.json','utf8'));
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH??
    'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
try{
    const page=await browser.newPage();
    await page.setContent('<!doctype html><canvas width="512" height="512"></canvas>');
    const tiles=Object.keys(manifest.files).map(path=>({path,
        data:readFileSync(input+'/'+path).toString('base64')}));
    const outputTiles=await page.evaluate(async tiles=>{
        const canvas=document.querySelector('canvas');
        const context=canvas.getContext('2d',{alpha:true});
        context.imageSmoothingEnabled=true;
        context.imageSmoothingQuality='high';
        const result=[];
        for(const tile of tiles){
            const bytes=Uint8Array.from(atob(tile.data),char=>char.charCodeAt(0));
            const image=await createImageBitmap(new Blob([bytes],{type:'image/png'}));
            if(image.width!==1024||image.height!==1024)throw new Error('Unexpected source PNG dimensions');
            context.clearRect(0,0,512,512);
            context.drawImage(image,0,0,512,512);
            image.close();
            const blob=await new Promise((resolve,reject)=>canvas.toBlob(value=>
                value?resolve(value):reject(new Error('Canvas PNG encoding failed')),'image/png'));
            const data=await blob.arrayBuffer();
            result.push({path:tile.path,data:Array.from(new Uint8Array(data))});
        }
        return result;
    },tiles);
    const files={};
    for(const tile of outputTiles){
        const data=Buffer.from(tile.data);
        const path=output+'/'+tile.path;
        mkdirSync(path.slice(0,path.lastIndexOf('/')),{recursive:true});
        writeFileSync(path,data);
        files[tile.path]={width:512,height:512,bytes:data.length,
            sha256:createHash('sha256').update(data).digest('hex')};
    }
    writeFileSync(output+'/manifest.json',JSON.stringify({sourceManifestSha256:createHash('sha256')
        .update(readFileSync(input+'/manifest.json')).digest('hex'),downsample:{from:1024,to:512,
        filter:'Canvas2D high-quality image smoothing'},files},null,2)+'\n');
    console.log(JSON.stringify({tiles:Object.keys(files).length,
        sourceBytes:Object.values(manifest.files).reduce((sum,file)=>sum+file.bytes,0),
        outputBytes:Object.values(files).reduce((sum,file)=>sum+file.bytes,0)},null,2));
}finally{await browser.close()}
