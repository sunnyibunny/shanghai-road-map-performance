import {createHash} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {chromium} from 'playwright-core';

const input=process.env.SHANGHAI_ADMIN_RASTER_INPUT??'generated/experimental-admin-raster';
const output='generated/experimental-admin-raster-webp';
const manifest=JSON.parse(readFileSync(input+'/manifest.json','utf8'));
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH??
    'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
try{
    const page=await browser.newPage();
    await page.setContent('<!doctype html><canvas width="1024" height="1024"></canvas>');
    const tiles=Object.keys(manifest.files).map(path=>({path,data:readFileSync(input+'/'+path).toString('base64')}));
    const encoded=await page.evaluate(async tiles=>{
        const canvas=document.querySelector('canvas'),context=canvas.getContext('2d',{alpha:true}),result=[];
        for(const tile of tiles){
            const bytes=Uint8Array.from(atob(tile.data),char=>char.charCodeAt(0));
            const bitmap=await createImageBitmap(new Blob([bytes],{type:'image/png'}));
            context.clearRect(0,0,canvas.width,canvas.height);context.drawImage(bitmap,0,0);bitmap.close();
            const blob=await new Promise((resolve,reject)=>canvas.toBlob(value=>value?resolve(value):
                reject(new Error('WebP encode failed')),'image/webp',0.96));
            result.push({path:tile.path,data:Array.from(new Uint8Array(await blob.arrayBuffer()))});
        }
        return result;
    },tiles);
    const files={};
    for(const tile of encoded){
        const data=Buffer.from(tile.data),path=output+'/'+tile.path.replace(/\.png$/,'.webp');
        mkdirSync(path.slice(0,path.lastIndexOf('/')),{recursive:true});writeFileSync(path,data);
        files[tile.path.replace(/\.png$/,'.webp')]={width:1024,height:1024,bytes:data.length,
            sha256:createHash('sha256').update(data).digest('hex')};
    }
    writeFileSync(output+'/manifest.json',JSON.stringify({sourceManifestSha256:createHash('sha256')
        .update(readFileSync(input+'/manifest.json')).digest('hex'),encoding:'WebP quality 0.96',files},null,2)+'\n');
    console.log(JSON.stringify({tiles:Object.keys(files).length,
        sourceBytes:Object.values(manifest.files).reduce((sum,file)=>sum+file.bytes,0),
        outputBytes:Object.values(files).reduce((sum,file)=>sum+file.bytes,0)},null,2));
}finally{await browser.close();}
