import {chromium} from 'playwright-core';
import {writeFileSync} from 'node:fs';
import {softwareArgs,verifyRenderer} from './browser-evidence.mjs';

const observations={};
for(const backend of ['software','hardware']){
    let browser;
    try {
        browser=await chromium.launch({executablePath:process.env.CHROME_PATH,headless:true,
            args:backend==='software'?softwareArgs:[]});
        const page=await browser.newPage();
        const info=await page.evaluate(()=>{
            const gl=document.createElement('canvas').getContext('webgl2');
            const debug=gl?.getExtension('WEBGL_debug_renderer_info');
            return {renderer:debug?gl.getParameter(debug.UNMASKED_RENDERER_WEBGL):null,
                context_lost:gl?.isContextLost()??true};
        });
        const cdp=await browser.newBrowserCDPSession();
        observations[backend]={...info,browser:browser.version(),system:await cdp.send('SystemInfo.getInfo')};
        verifyRenderer(info,backend);
        observations[backend].status='ok';
    }catch(error){observations[backend]={...observations[backend],status:'failed',error:String(error)};}
    finally{await browser?.close();}
}
writeFileSync(process.argv[2],JSON.stringify(observations,null,2));
