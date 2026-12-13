import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {chromium} from 'playwright-core';

export async function launchVideoWorkload(executablePath, file) {
    const sha256=createHash('sha256').update(readFileSync(file)).digest('hex');
    const browser=await chromium.launch({executablePath,headless:true});
    try {
        const page=await browser.newPage({viewport:{width:1920,height:1080}});
        const cdp=await page.context().newCDPSession(page);
        const properties={};
        cdp.on('Media.playerPropertiesChanged',event=>{
            for(const {name,value} of event.properties)properties[name]=value;
        });
        await cdp.send('Media.enable');
        await page.goto(pathToFileURL(file).href);
        await page.waitForFunction(()=>document.querySelector('video')?.readyState>=2);
        const stats=()=>page.evaluate(()=>{
            const video=document.querySelector('video');
            const quality=video.getVideoPlaybackQuality();
            return {time:video.currentTime,frames:quality.totalVideoFrames,dropped:quality.droppedVideoFrames,
                width:video.videoWidth,height:video.videoHeight,paused:video.paused};
        });
        return {
            async start(){
                await page.evaluate(async ()=>{
                    const video=document.querySelector('video');
                    video.pause();
                    video.muted=true;
                    video.currentTime=3;
                    await new Promise(resolve=>video.addEventListener('seeked',resolve,{once:true}));
                    await video.play();
                    await new Promise(resolve=>video.requestVideoFrameCallback(resolve));
                });
                return stats();
            },
            async stop(before){
                const after=await stats();
                await page.evaluate(()=>document.querySelector('video').pause());
                return {app:'Google Chrome',version:browser.version(),sha256,before,after,decoder:properties.kVideoDecoderName,
                    platformDecoder:properties.kIsPlatformVideoDecoder};
            },
            close:()=>browser.close()
        };
    }catch(error){
        await browser.close();
        throw error;
    }
}
