import {createHash} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {chromium} from 'playwright-core';

const input='generated/experimental-admin-raster';
const output='generated/experimental-admin-raster-half';
const manifest=JSON.parse(readFileSync(input+'/manifest.json','utf8'));
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH??
    'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
try{
    const page=await browser.newPage();
    await page.setContent('<!doctype html><canvas width="512" height="512"></canvas>');
    const tiles=Object.keys(manifest.files).map(path=>({path,
        data:readFileSync(input+'/'+path).toString('base64')}));
    const images=await page.evaluate(async tiles=>{
        const canvas=document.querySelector('canvas'),context=canvas.getContext('2d',{alpha:true});
        context.imageSmoothingEnabled=true;context.imageSmoothingQuality='high';
        const output=[];
        for(const tile of tiles){
            const bytes=Uint8Array.from(atob(tile.data),char=>char.charCodeAt(0));
            const bitmap=await createImageBitmap(new Blob([bytes],{type:'image/png'}));
            if(bitmap.width!==1024||bitmap.height!==1024)throw new Error('Unexpected admin raster dimensions');
            context.clearRect(0,0,512,512);context.drawImage(bitmap,0,0,512,512);bitmap.close();
            const blob=await new Promise((resolve,reject)=>canvas.toBlob(value=>value?resolve(value):
                reject(new Error('Admin raster PNG encode failed')),'image/png'));
            output.push({path:tile.path,data:Array.from(new Uint8Array(await blob.arrayBuffer()))});
        }
        return output;
    },tiles);
    const files={};
    for(const tile of images){
        const data=Buffer.from(tile.data),path=output+'/'+tile.path;
        mkdirSync(path.slice(0,path.lastIndexOf('/')),{recursive:true});writeFileSync(path,data);
        files[tile.path]={width:512,height:512,bytes:data.length,
            sha256:createHash('sha256').update(data).digest('hex')};
    }
    const result={sourceManifestSha256:createHash('sha256').update(readFileSync(input+'/manifest.json')).digest('hex'),
        downsample:{from:1024,to:512,filter:'Canvas2D high-quality image smoothing'},files};
    writeFileSync(output+'/manifest.json',JSON.stringify(result,null,2)+'\n');
    console.log(JSON.stringify({tiles:Object.keys(files).length,
        sourceBytes:Object.values(manifest.files).reduce((sum,file)=>sum+file.bytes,0),
        outputBytes:Object.values(files).reduce((sum,file)=>sum+file.bytes,0)},null,2));
}finally{await browser.close();}
