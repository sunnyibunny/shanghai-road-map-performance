import {chromium} from 'playwright-core';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {inspectRenderer,saveTrace,verifyRenderer} from './browser-evidence.mjs';
import {applyAdminRaster,applyExperimentalFills,applyTrimmedFills,warmRoute} from './experimental-fills.mjs';
import {applyLayeredBackground} from './layered-background.mjs';
import {launchVideoWorkload} from './video-workload.mjs';

const [dir,profile='standard',rounds='3']=process.argv.slice(2);
if(!['standard','large','wide','wide-dynamic','wide-pressure','normal-dynamic'].includes(profile)||!Number.isInteger(+rounds)||+rounds<1)
    throw new Error('Invalid GPU diagnostic configuration');
mkdirSync(dir,{recursive:true});
const source=process.env.SHANGHAI_BASE??'http://127.0.0.1:4173';
const tasks=JSON.parse(readFileSync('bench/task-scenes.json'));
const routeName=process.env.SHANGHAI_GPU_ROUTE??'dense';
const competitorCount=Number(process.env.SHANGHAI_GPU_COMPETITORS??0);
const videoFile=process.env.SHANGHAI_GPU_VIDEO;
if(videoFile&&competitorCount)throw new Error('Select one concurrent workload');
if(!Number.isInteger(competitorCount)||competitorCount<0||competitorCount>3)
    throw new Error('SHANGHAI_GPU_COMPETITORS must be an integer from 0 to 3');
if(!['dense','central','outer'].includes(routeName))throw new Error('Invalid GPU route');
const routeKeys=tasks.routes[routeName].slice(routeName==='dense'?0:1);
const experiments=process.env.SHANGHAI_GPU_LAYERS?.split(',');
const rasterCompare=experiments?.some(variant=>['raster','raster-half','admin-raster','admin-raster-half',
    'admin-raster-split','admin-raster-webp'].includes(variant));
const trimCompare=experiments?.some(variant=>variant.startsWith('trim-'));
const haloCompare=experiments?.some(variant=>variant.startsWith('halo-'));
const fillAACompare=experiments?.some(variant=>variant.includes('-aa'));
const groupedTileCompare=experiments?.includes('grouped-merged');
const warmCompare=rasterCompare||trimCompare||haloCompare||fillAACompare||
    experiments?.includes('grouped-merged')||process.env.SHANGHAI_GPU_WARM==='1';
const factorialVariants={
    'split-original':{style:'split',resolution:'original'},
    'split-balanced':{style:'split',resolution:'balanced'},
    'split-motion-balanced':{style:'split',resolution:'motion-balanced'},
    'split-live-buffer':{style:'split',resolution:'original'},
    'merged-original':{style:'merged',resolution:'original'},
    'merged-balanced':{style:'merged',resolution:'balanced'},
    'grouped-merged':{style:'merged',resolution:'original',tiles:'grouped'},
    'dual-native':{style:'split',resolution:'original',backgroundScale:1},
    'dual-half':{style:'split',resolution:'original',backgroundScale:.5},
    'dual-no-transition':{style:'split',resolution:'original',backgroundScale:.5,noTransitions:true},
    'dual-three-eighths':{style:'split',resolution:'original',backgroundScale:.375,noTransitions:true},
    'dual-quarter':{style:'split',resolution:'original',backgroundScale:.25,noTransitions:true},
    'dual-eighth':{style:'split',resolution:'original',backgroundScale:.125,noTransitions:true},
    'dual-sixteenth':{style:'split',resolution:'original',backgroundScale:.0625,noTransitions:true},
    'dual-admin':{style:'split',resolution:'original',backgroundScale:.5,adminOnly:true}
};
if((rasterCompare||trimCompare)&&routeName==='outer')throw new Error('The fill prototypes cover only dense and central routes');
const layerGroups={'no-fills':['admin-land','open-water','local-water','parks','local-green'],
    'no-admin-fill':['admin-land'],'no-water-fill':['open-water','local-water'],
    'no-green-fill':['parks','local-green'],
    'no-borders':['district-outline','local-admin'],'no-poi-circles':['facilities']};
if(experiments?.some(v=>!['base','no-halos','minor-halos','thin-minor','opaque-admin','raster','raster-half','admin-raster','admin-raster-half',
    'admin-raster-split','admin-raster-webp',
    'trim-water','trim-both','halo-two-pass','halo-combined','no-fill-aa','no-admin-aa',
    'no-watergreen-aa','no-open-water-aa','no-local-water-aa','no-parks-aa','no-local-green-aa',
    'roads-merged','roads-major-merged','roads-major-nosort',...Object.keys(factorialVariants),
    ...Object.keys(layerGroups)].includes(v)))
    throw new Error('Unknown layer experiment');
const isWide=profile.startsWith('wide');
const viewport=isWide?(profile==='wide-pressure'?{width:2880,height:1800}:{width:2250,height:1660}):profile==='large'?{width:1920,height:1140}:
    JSON.parse(readFileSync('bench/scenes.json')).viewport;
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH??
    'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
const rows=[];
const settings=[];
if(experiments){
    for(const phase of (process.env.SHANGHAI_GPU_PHASES??'gpu,frames').split(',')){
        for(let round=1;round<=+rounds;round++){
            for(let i=0;i<experiments.length;i++){
                const variant=experiments[(round-1+i)%experiments.length];
                settings.push({resolution:factorialVariants[variant]?.resolution??'original',
                    style:factorialVariants[variant]?.style,forced:false,phase,round,variant});
            }
        }
    }
}else if(profile==='standard'){
    for(const [resolution,forced] of [['original',false],['fixed',false],['dynamic',false],['dynamic',true]])
        settings.push({resolution,forced,phase:'gpu',round:1});
}else{
    const dynamic=profile.endsWith('-dynamic');
    const strategies=dynamic?['original','fixed','dynamic','adaptive']:
        (process.env.SHANGHAI_RESOLUTIONS?.split(',')??['original','light','fixed']);
    const phases=process.env.SHANGHAI_GPU_PHASES?.split(',')??(dynamic?['frames']:['gpu','frames']);
    for(const phase of phases)for(let round=1;round<=+rounds;round++){
        for(let step=0;step<strategies.length;step++){
            const resolution=strategies[(round-1+step)%strategies.length];
            settings.push({resolution,forced:false,phase,round});
        }
    }
}
let video;
try {
    if(videoFile)video=await launchVideoWorkload(process.env.CHROME_PATH??
        'C:/Program Files/Google/Chrome/Application/chrome.exe',videoFile);
    for(const {resolution,style,forced,phase,round,variant} of settings){
        const page=await browser.newPage({viewport,deviceScaleFactor:2});
        const competitorPages=[];
        const row={resolution,forced,profile,phase,round,viewport,dpr:2,variant,routeName,
            styleMode:style??factorialVariants[variant]?.style??null,
            tileStrategy:factorialVariants[variant]?.tiles??(warmCompare&&!groupedTileCompare?'filter':'base')};
        row.runtimeErrors={pageErrors:[],consoleErrors:[],requestFailures:[],httpErrors:[]};
        page.on('pageerror',error=>row.runtimeErrors.pageErrors.push(String(error)));
        page.on('console',message=>{if(message.type()==='error')row.runtimeErrors.consoleErrors.push({text:message.text(),location:message.location()});});
        page.on('requestfailed',request=>row.runtimeErrors.requestFailures.push({url:request.url(),failure:request.failure()?.errorText??'unknown'}));
        page.on('response',response=>{if(response.status()>=400)row.runtimeErrors.httpErrors.push({status:response.status(),url:response.url()});});
        rows.push(row);
        try {
            const variantStyle=style??factorialVariants[variant]?.style??(variant==='roads-merged'?'merged':
                variant==='roads-major-merged'?'major-merged':
                variant==='roads-major-nosort'?'major-merged-nosort':'split');
            const budget=profile.endsWith('-dynamic')?await page.evaluate(()=>new Promise(resolve=>{
                const frames=[];
                let prior;
                function measure(now){
                    if(prior!=null)frames.push(now-prior);
                    prior=now;
                    if(frames.length===24)resolve(frames.sort((a,b)=>a-b)[12]);
                    else requestAnimationFrame(measure);
                }
                requestAnimationFrame(measure);
            })):16.7;
            const networkRun=(variant==='base'||variant==='admin-raster'||variant==='admin-raster-half'||
                variant==='admin-raster-split'||variant==='admin-raster-webp')?
                `admin-raster-${routeName}-${phase}-${round}-${variant}`:null;
            if(networkRun)row.networkRun=networkRun;
            await page.goto(source+'/?'+new URLSearchParams({context:'full',source:'mvt',
                style:variantStyle,
                view:routeKeys[0],resolution,budget,...(isWide&&{l8:'main'}),
                ...(networkRun&&{run:networkRun}),
                ...(variant==='admin-raster-split'&&{adminRaster:'split',adminRasterRoute:routeName}),
                ...(variant?.startsWith('halo-')&&{haloProbe:'1',haloMode:variant.slice('halo-'.length)}),
                ...(warmCompare&&{tiles:factorialVariants[variant]?.tiles??
                    (groupedTileCompare?'base':'filter'),fontExperiment:'staged'})}));
            await page.waitForFunction(()=>window.fullMap?.state.firstReady);
            row.roadSourceLayers=await page.evaluate(()=>window.experiment.map.getStyle().layers
                .filter(layer=>layer.source==='roads').map(layer=>layer['source-layer']));
            if(variant==='grouped-merged'&&(!row.roadSourceLayers.length||
                row.roadSourceLayers.some(name=>!['local','collector','arterial','expressway'].includes(name))))
                throw new Error('Grouped source-layer routing was not applied');
            if(variant?.startsWith('halo-')&&!await page.evaluate(()=>!!document.querySelector('script[src*="haloProbe=1"]')))
                throw new Error('Experimental halo bundle was not selected');
            row.renderer=await inspectRenderer(page);
            verifyRenderer(row.renderer,'hardware');
            if(!row.renderer.renderer.includes('Iris(R) Xe'))throw new Error('Expected Intel Iris Xe');
            const route=routeKeys.slice(1).map(key=>tasks.views[key]);
            if(variant==='admin-raster'||variant==='admin-raster-half'||variant==='admin-raster-webp')await applyAdminRaster(page,
                source+(variant==='admin-raster-half'?'/experimental-admin-raster-half/':
                    variant==='admin-raster-webp'?'/experimental-admin-raster-webp/':'/experimental-admin-raster/')+
                    routeName+'/{z}/{x}/{y}.'+(variant==='admin-raster-webp'?'webp':'png'),
                routeName==='dense'?13:14);
            else if(variant==='raster'||variant==='raster-half')await applyExperimentalFills(page,{
                url:source+(variant==='raster-half'?'/experimental-fills-half/':'/experimental-fills/')+
                    '{z}/{x}/{y}.png',z:routeName==='dense'?13:14});
            else if(variant?.startsWith('trim-'))
                await applyTrimmedFills(page,source+'/experimental-trim/{z}/{x}/{y}.pbf',variant);
            else if(variant?.includes('-aa'))await page.evaluate(async variant=>{
                const groups={
                    'no-fill-aa':['admin-land','open-water','local-water','parks','local-green'],
                    'no-admin-aa':['admin-land'],
                    'no-watergreen-aa':['open-water','local-water','parks','local-green'],
                    'no-open-water-aa':['open-water'],
                    'no-local-water-aa':['local-water'],
                    'no-parks-aa':['parks'],
                    'no-local-green-aa':['local-green']
                };
                const {map}=window.experiment;
                for(const id of groups[variant])map.setPaintProperty(id,'fill-antialias',false);
                await new Promise(resolve=>{map.once('idle',resolve);map.triggerRepaint();});
            },variant);
            else if(variant&&variant!=='base'&&variant!=='roads-merged'&&variant!=='roads-major-merged'&&
                variant!=='roads-major-nosort'&&!Object.hasOwn(factorialVariants,variant)&&
                !variant.startsWith('halo-'))await page.evaluate(async ({variant,drop})=>{
                const {map}=window.experiment;
                if(drop)for(const id of drop)map.setLayoutProperty(id,'visibility','none');
                else if(variant==='opaque-admin'){
                    // Precompose the constant district tint over the fixed page background.
                    map.setPaintProperty('admin-land','fill-color','#f2f3ee');
                    map.setPaintProperty('admin-land','fill-opacity',1);
                }
                else for(const id of (variant==='no-halos'?['town-name','local-name','facility-name','river-name']:
                    ['local-name','facility-name']))map.setPaintProperty(id,'text-halo-width',variant==='thin-minor'?.6:0);
                await new Promise(resolve=>{map.once('idle',resolve);map.triggerRepaint();});
            },{variant,drop:layerGroups[variant]});
            const backgroundScale=factorialVariants[variant]?.backgroundScale;
            if(backgroundScale)row.layeredBackground=await applyLayeredBackground(page,backgroundScale,
                {adminOnly:factorialVariants[variant].adminOnly,noTransitions:factorialVariants[variant].noTransitions});
            if(variant==='split-live-buffer')await page.evaluate(()=>{
                const context=window.experiment.map.painter.context;
                const probe=context.createVertexBuffer({length:0,bytesPerElement:1,arrayBuffer:new ArrayBuffer(0)},[],true);
                const prototype=Object.getPrototypeOf(probe);
                const update=prototype.updateData;
                probe.destroy();
                prototype.updateData=function(array){
                    const bytes=array.length*array.bytesPerElement;
                    if(array.length!==this.length||!Number.isSafeInteger(bytes)||bytes<=0||
                        bytes>=array.arrayBuffer?.byteLength||!this.dynamicDraw)return update.call(this,array);
                    this.bind();
                    this.context.gl.bufferSubData(this.context.gl.ARRAY_BUFFER,0,new Uint8Array(array.arrayBuffer,0,bytes));
                };
            });
            const hotReplay=process.env.SHANGHAI_GPU_REPLAY==='hot';
            if(warmCompare||hotReplay)await warmRoute(page,tasks.views[routeKeys[0]],route);
            if(backgroundScale)await page.evaluate(()=>window.experiment.layeredBackground.settle());
            for(let i=0;i<competitorCount;i++){
                const competitor=await browser.newPage({viewport:{width:1280,height:800},deviceScaleFactor:2});
                competitorPages.push(competitor);
                await competitor.goto(source+'/?'+new URLSearchParams({context:'full',source:'mvt',style:'split',
                    tiles:'filter',view:routeKeys[0],resolution:'original',fontExperiment:'staged'}));
                await competitor.waitForFunction(()=>window.fullMap?.state.firstReady,null,{timeout:60000});
                await competitor.evaluate(()=>{
                    const {map}=window.experiment;
                    map.on('render',()=>map.triggerRepaint());
                    map.triggerRepaint();
                });
            }
            row.gpuCompetitors=competitorCount;
            row.replay=hotReplay?'hot':'fresh-route';
            const cdp=phase==='trace'?await page.context().newCDPSession(page):null;
            if(cdp)await cdp.send('Tracing.start',{transferMode:'ReturnAsStream',
                categories:'devtools.timeline,disabled-by-default-devtools.timeline.frame,toplevel,blink.user_timing,loading,cc,viz,gpu,benchmark'});
            const videoStart=await video?.start();
            try {
            Object.assign(row,await page.evaluate(async ({route,forced,phase,variant,trimCompare,haloCompare})=>{
                const {map,animate,resolution,layeredBackground}=window.experiment;
                const backgroundStarts=[];
                const cameraEvidence=[];
                if(phase==='trace'){
                    const bg=layeredBackground?.background;
                    const camera=target=>[...target.getCenter().toArray(),target.getZoom(),target.getBearing()];
                    let lastPainted=bg?camera(bg):null;
                    bg?.on('render',()=>{
                        lastPainted=camera(bg);
                        performance.mark('shanghai:background-rendered');
                    });
                    map.on('render',()=>{
                        cameraEvidence.push({at:performance.now(),foreground:camera(map),background:lastPainted});
                        performance.mark('shanghai:foreground-rendered');
                    });
                }
                const backgroundPainter=layeredBackground?.background.painter;
                const drawBackground=backgroundPainter?.render;
                const bgGl=backgroundPainter?.context.gl;
                const bgExt=phase==='gpu'&&bgGl?.getExtension('EXT_disjoint_timer_query_webgl2');
                const bgPending=[];
                const backgroundGpu={samples:[],disjoint:0,unfinished:0};
                function collectBackground() {
                    if(bgGl.getParameter(bgExt.GPU_DISJOINT_EXT)){
                        backgroundGpu.disjoint+=bgPending.length;
                        for(const {query} of bgPending.splice(0))bgGl.deleteQuery(query);
                        return;
                    }
                    while(bgPending.length&&bgGl.getQueryParameter(bgPending[0].query,bgGl.QUERY_RESULT_AVAILABLE)){
                        const {query,at}=bgPending.shift();
                        const ms=bgGl.getQueryParameter(query,bgGl.QUERY_RESULT)/1e6;
                        if(ms>0&&Number.isFinite(ms))backgroundGpu.samples.push({at,ms});
                        bgGl.deleteQuery(query);
                    }
                }
                if(backgroundPainter)backgroundPainter.render=function(...args){
                    const start=performance.now();
                    if(bgExt)collectBackground();
                    const query=bgExt&&bgPending.length<10?bgGl.createQuery():null;
                    if(query)bgGl.beginQuery(bgExt.TIME_ELAPSED_EXT,query);
                    try {return drawBackground.apply(this,args);}
                    finally {
                        if(query){
                            bgGl.endQuery(bgExt.TIME_ELAPSED_EXT);
                            bgPending.push({query,at:start});
                        }
                        backgroundStarts.push([start,performance.now()]);
                    }
                };
                const initialChanges=resolution.state.changes.length;
                const painter=map.painter;
                const gl=painter.context.gl;
                function fillTriangles(){
                    const manager=map.style.tileManagers.reference;
                    const layers=[
                        variant==='trim-both'?'trimmed-admin':'admin-land',
                        variant.startsWith('trim-')?'trimmed-water':'local-water'
                    ];
                    return Object.fromEntries(layers.map(id=>{
                        const layer=map.style.getLayer(id);
                        let triangles=0;
                        for(const key of manager.getRenderableIds()){
                            const bucket=manager.getTileByID(key)?.getBucket(layer);
                            for(const segment of bucket?.segments.get()??[])triangles+=segment.primitiveLength;
                        }
                        return [id,triangles];
                    }));
                }
                const ext=!forced&&['gpu','trace'].includes(phase)&&gl.getExtension('EXT_disjoint_timer_query_webgl2');
                const pending=[];
                const stats={supported:forced?null:Boolean(ext),issued:0,disjoint:0,invalid:0,unfinished:0,samples:[]};
                const originalRender=painter.render;
                const uploads=[];
                const uploadMethods=['bufferData','bufferSubData'];
                const originals=phase==='trace'?Object.fromEntries(uploadMethods.map(name=>[name,gl[name]])):{};
                const resourceStart=performance.now();
                if(phase==='trace'){
                    performance.setResourceTimingBufferSize(10000);
                    performance.mark('road-probe-clock');
                }
                for(const [name,native] of Object.entries(originals))gl[name]=function(...args){
                    const data=args[name==='bufferData'?1:2];
                    const elementSize=data?.BYTES_PER_ELEMENT??1;
                    const bytes=typeof data==='number'?data:data?
                        (args[4]||(data.byteLength/elementSize)-(args[3]??0))*elementSize:0;
                    const at=performance.now();
                    try{return native.apply(this,args);}
                    finally{uploads.push({at,end:performance.now(),bytes,target:args[0],name});}
                };
                const drawCounts=[];
                const methods=['drawArrays','drawElements','drawArraysInstanced','drawElementsInstanced'];
                const originalDraws=phase==='calls'?Object.fromEntries(methods.map(name=>[name,gl[name]])):{};
                const measureLocalName=phase==='calls'&&haloCompare;
                const originalUseProgram=painter.useProgram;
                const programs=new Map();
                let calls;
                let localNameByMode;
                let localNameMode;
                if(measureLocalName)painter.useProgram=function(...args){
                    const program=originalUseProgram.apply(this,args);
                    if(!programs.has(program)){
                        const draw=program.draw;
                        programs.set(program,draw);
                        program.draw=function(...args){
                            localNameMode=args[9]==='local-name'?args[6].u_is_halo:undefined;
                            try{return draw.apply(this,args);}
                            finally{localNameMode=undefined;}
                        };
                    }
                    return program;
                };
                for(const [name,native] of Object.entries(originalDraws))gl[name]=function(...args){
                    if(calls)calls[name]=(calls[name]??0)+1;
                    if(localNameByMode&&localNameMode!==undefined)
                        localNameByMode[localNameMode]=(localNameByMode[localNameMode]??0)+1;
                    return native.apply(this,args);
                };
                if(phase==='calls')painter.render=function(...args){
                    calls={};
                    if(measureLocalName)localNameByMode={};
                    try {return originalRender.apply(this,args);}
                    finally {
                        drawCounts.push({at:performance.now(),calls,localNameByMode});
                        calls=null;
                        localNameByMode=null;
                    }
                };
                const collect=()=>{
                    if(gl.getParameter(ext.GPU_DISJOINT_EXT)){
                        stats.disjoint+=pending.length;
                        for(const {query} of pending.splice(0))gl.deleteQuery(query);
                        return;
                    }
                    while(pending.length&&gl.getQueryParameter(pending[0].query,gl.QUERY_RESULT_AVAILABLE)){
                        const {query,at,buffer,cpuStart}=pending.shift();
                        const ns=gl.getQueryParameter(query,gl.QUERY_RESULT);
                        if(ns>0&&Number.isFinite(ns))stats.samples.push({at,buffer,ms:ns/1e6,
                            ...(phase==='trace'&&{cpuStart,availableAt:performance.now()})});
                        else stats.invalid++;
                        gl.deleteQuery(query);
                    }
                };
                if(ext)painter.render=function(...args){
                    const cpuStart=performance.now();
                    collect();
                    const query=pending.length<10?gl.createQuery():null;
                    if(!query)return originalRender.apply(this,args);
                    gl.beginQuery(ext.TIME_ELAPSED_EXT,query);
                    try {return originalRender.apply(this,args);}
                    finally {
                        gl.endQuery(ext.TIME_ELAPSED_EXT);
                        stats.issued++;
                        pending.push({query,at:performance.now(),buffer:resolution.size(),cpuStart});
                    }
                };
                const checkpoints=[];
                const warm=await new Promise(resolve=>{
                    const samples=[];
                    let prior;
                    function tick(at){
                        if(prior!=null)samples.push(at-prior);
                        prior=at;
                        if(samples.length===24)resolve(samples);
                        else requestAnimationFrame(tick);
                    }
                    requestAnimationFrame(tick);
                });
                let injection;
                if(forced){
                    const end=performance.now()+650;
                    const stall=()=>{
                        const next=performance.now()+28;
                        while(performance.now()<next){ /* Controlled frame delay for the state-machine check. */ }
                        if(performance.now()<end)injection=requestAnimationFrame(stall);
                    };
                    injection=requestAnimationFrame(stall);
                }
                try {
                    for(const target of route){
                        if(phase==='trace')performance.mark('road-leg-'+checkpoints.length);
                        const motion=await animate([{...target,...(forced&&checkpoints.length===0?{duration:1050}:{})}]);
                        if(layeredBackground)await layeredBackground.settle();
                        const recovery=resolution.afterRestore();
                        if(recovery)await recovery;
                        const {roads,labels,camera,themes,roadIds}=window.fullMap.inspect(Boolean(variant),target.anchors);
                        checkpoints.push({buffer:resolution.size(),roads,labels,camera,themes,roadIds,motion,
                            ...(layeredBackground&&{backgroundBuffer:layeredBackground.size(),
                                backgroundReadyAt:performance.now()}),
                            checkedAt:performance.now(),...(trimCompare&&{fillTriangles:fillTriangles()})});
                    }
                    if(ext){
                        for(let i=0;i<20&&(pending.length||bgPending.length);i++){
                            await new Promise(resolve=>requestAnimationFrame(resolve));
                            collect();
                            if(bgExt)collectBackground();
                        }
                        stats.unfinished=pending.length;
                        backgroundGpu.unfinished=bgPending.length;
                    }
                } finally {
                    painter.render=originalRender;
                    if(backgroundPainter)backgroundPainter.render=drawBackground;
                    for(const {query} of bgPending)bgGl.deleteQuery(query);
                    if(measureLocalName){
                        painter.useProgram=originalUseProgram;
                        for(const [program,draw] of programs)program.draw=draw;
                    }
                    for(const [name,native] of Object.entries(originalDraws))gl[name]=native;
                    for(const [name,native] of Object.entries(originals))gl[name]=native;
                    for(const {query} of pending)gl.deleteQuery(query);
                    cancelAnimationFrame(injection);
                }
                const changes=resolution.state.strategy==='motion-balanced'?
                    resolution.state.changes.slice(initialChanges):resolution.state.changes;
                return {stats,resolutionState:{...resolution.state,changes},
                    ...(layeredBackground&&{backgroundStarts,backgroundErrors:layeredBackground.faults,
                        ...(bgExt&&{backgroundGpu})}),
                    checkpoints,warm,...(cameraEvidence.length&&{cameraEvidence}),...(phase==='calls'&&{drawCounts}),
                    ...(phase==='trace'&&{uploads,clock:performance.getEntriesByName('road-probe-clock').at(-1).startTime,
                        resources:performance.getEntriesByType('resource').filter(r=>r.startTime>=resourceStart)
                            .map(r=>({url:r.name,start:r.startTime,end:r.responseEnd,transfer:r.transferSize}))}),
                    painterSpans:window.experiment.painterSpans?.filter(([at])=>checkpoints.some(({motion})=>
                        at>=motion.start&&at<=motion.motionEnd))};
            },{route,forced,phase,variant,trimCompare,haloCompare}));
            } finally {
                if(video)row.video=await video.stop(videoStart);
                if(cdp)await saveTrace(cdp,dir+'/'+(variant??resolution)+'-'+round+'.trace.json.gz');
            }
            const changes=row.resolutionState.changes;
            row.passed=row.checkpoints.every(({roads,labels,themes},i)=>roads>0&&labels.length>0&&
                (Object.hasOwn(layerGroups,variant)||route[i].required.every(k=>themes[k])));
            if(row.video){
                const {before,after,decoder,platformDecoder}=row.video;
                if(after.paused||after.width!==1920||after.height!==1080||after.time-before.time<0.5||
                    after.frames-before.frames<20||!/D3D11|MediaFoundation/i.test(decoder??'')||platformDecoder!=='true')
                    throw new Error('1080p hardware video playback was not confirmed: '+JSON.stringify(row.video));
            }
            if(backgroundScale)row.passed&&=row.backgroundStarts.length>0&&row.backgroundErrors.length===0&&
                row.checkpoints.every(c=>c.backgroundBuffer.join()===row.layeredBackground.backgroundBuffer.join()&&
                    c.buffer.join()===row.resolutionState.original.join());
            if(phase==='quality'){
                await page.screenshot({path:dir+'/'+variant+'-end.png'});
                await page.evaluate(async ({a,b})=>{
                    const {map,layeredBackground}=window.experiment;
                    const idle=new Promise(resolve=>map.once('idle',resolve));
                    map.jumpTo({center:a.center.map((value,i)=>(value+b.center[i])/2),zoom:(a.zoom+b.zoom)/2});
                    map.triggerRepaint();
                    await idle;
                    if(layeredBackground)await layeredBackground.settle();
                },{a:tasks.views[routeKeys[0]],b:route[0]});
                await page.screenshot({path:dir+'/'+variant+'-midpoint.png'});
            }
            if(haloCompare&&phase==='calls'){
                const counts=[0,1,2].map(mode=>row.drawCounts.reduce((sum,frame)=>
                    sum+(frame.localNameByMode?.[mode]??0),0));
                row.haloProbeVerified=variant==='halo-combined'?
                    counts[2]>0&&counts[0]===0&&counts[1]===0:
                    counts[0]>0&&counts[1]>0&&counts[2]===0;
                if(!row.haloProbeVerified)throw new Error('Unexpected local-name halo draw modes: '+counts.join(','));
            }
            if(['dynamic','adaptive','motion-balanced'].includes(resolution)){
                row.passed&&=row.checkpoints.every(p=>p.buffer.join()===row.resolutionState.original.join());
                row.recoveries=changes.filter(c=>c.reason==='restore').map(c=>{
                    const stop=row.checkpoints.find(p=>p.motion.start<c.at&&p.checkedAt>=c.frameAt);
                    return stop?stop.checkedAt-stop.motion.motionEnd:null;
                });
                row.passed&&=row.recoveries.every(Number.isFinite);
                if(resolution==='motion-balanced'){
                    row.passed&&=changes.filter(c=>c.reason==='motion'&&c.before.join()!==c.after.join()).length===route.length&&
                        row.recoveries.length===route.length;
                }
            }
            if(profile!=='standard'&&phase==='frames'&&round===1)
                await page.screenshot({path:dir+'/'+(variant??resolution)+'-'+routeName+'-return.png'});
            if(forced){
                const sequence=changes.map(c=>c.reason);
                const restore=changes.find(c=>c.reason==='restore');
                const checkpoint=row.checkpoints[0];
                row.recoveryMs=checkpoint.checkedAt-checkpoint.motion.motionEnd;
                row.passed&&=sequence.join() === 'over-budget,restore'&&
                    checkpoint.checkedAt>=restore.frameAt&&restore.frameAt>=restore.at&&
                    row.checkpoints.every(p=>p.buffer.join()===row.resolutionState.original.join());
                await page.screenshot({path:dir+'/forced-restored.png'});
            }
            if(networkRun){
                const requests=await page.evaluate(async run=>{
                    const response=await fetch('/bench-network?run='+encodeURIComponent(run));
                    if(!response.ok)throw new Error('Network evidence endpoint failed');
                    return response.json();
                },networkRun);
                row.network={requests:requests.filter(item=>item.status==='finished').length,
                    background:requests.filter(item=>item.status==='finished'&&item.category==='background')
                        .reduce((acc,item)=>({requests:acc.requests+1,bytes:acc.bytes+item.payloadBytes}),{requests:0,bytes:0}),
                    rasterTiles:requests.filter(item=>item.status==='finished'&&
                        /\/experimental-admin-raster(?:-half|-compact|-webp)?\//.test(item.pathname))
                        .reduce((acc,item)=>({requests:acc.requests+1,bytes:acc.bytes+item.payloadBytes}),{requests:0,bytes:0})};
            }
        } catch(error) {
            row.passed=false;
            row.error=String(error);
        } finally {
            for(const competitor of competitorPages)await competitor.close();
            await page.close();
            writeFileSync(dir+'/gpu-diagnostic.json',JSON.stringify(rows,null,2));
        }
    }
} finally {
    await video?.close();
    await browser.close();
}
console.table(rows.map(r=>({variant:r.variant??r.resolution,forced:r.forced,passed:r.passed,
    supported:r.stats?.supported,samples:r.stats?.samples.length,error:r.error})));
if(rows.some(r=>!r.passed))process.exitCode=1;
