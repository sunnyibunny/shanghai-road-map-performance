export async function applyLayeredBackground(page, scale, {cancelOnMove=false,adminOnly=false,noTransitions=false}={}) {
    return page.evaluate(async ({scale,cancelOnMove,adminOnly,noTransitions}) => {
        const attemptStart=performance.now();
        const {map} = window.experiment;
        const {layers, sources} = map.getStyle();
        const fills = layers.filter(layer => layer.id === 'admin-land' && layer.type === 'fill');
        if (!fills.length || !layers.some(layer => layer.id === 'background')) throw new Error('Missing base fills');

        const container = map.getContainer();
        const host = document.createElement('div');
        Object.assign(host.style,{position:'absolute',inset:'0',pointerEvents:'none'});
        const canvasContainer=map.getCanvasContainer();
        const oldCanvasStyle={position:canvasContainer.style.position,zIndex:canvasContainer.style.zIndex};
        container.prepend(host);
        canvasContainer.style.position='relative';
        canvasContainer.style.zIndex='1';
        const legend = document.querySelector('#legend');
        const oldLegendZ=legend?.style.zIndex;
        if (legend) legend.style.zIndex='2';
        let background=null;
        let syncCamera=()=>{};
        const onResize=()=>{background.resize();syncCamera(true)};
        const onRender=()=>syncCamera();
        let canceled=false;
        let cancelActiveWait=()=>{};
        const onMoveStart=()=>{canceled=true;cancelActiveWait()};
        if(cancelOnMove)map.once('movestart',onMoveStart);
        const cleanup=()=>{
            map.off('movestart',onMoveStart);
            map.off('resize',onResize);
            map.off('render',onRender);
            background?.remove();
            host.remove();
            canvasContainer.style.position=oldCanvasStyle.position;
            canvasContainer.style.zIndex=oldCanvasStyle.zIndex;
            if(legend)legend.style.zIndex=oldLegendZ;
        };
        const run=new URLSearchParams(location.search).get('run');
        const phases={attemptStart,constructorStart:performance.now()};
        background = new maplibregl.Map({
            container:host, interactive:false, attributionControl:false, renderWorldCopies:false, trackResize:false,
            center:map.getCenter(), zoom:map.getZoom(), fadeDuration:0, maxPitch:0,
            pixelRatio:map.getPixelRatio()*scale,
            transformRequest(url,type){
                if(!run||type!=='Tile')return {url};
                const tracked=new URL(url,location.origin);
                if(tracked.origin===location.origin&&/^\/(basemap|experimental-admin)\//.test(tracked.pathname)){
                    tracked.searchParams.set('context','full');
                    tracked.searchParams.set('run',run);
                }
                return {url:tracked.href};
            },
            style:{version:8,...(noTransitions&&{transition:{duration:0,delay:0}}),
                sources:{reference:adminOnly?{...sources.reference,
                tiles:[location.origin+'/experimental-admin/{z}/{x}/{y}.pbf']}:sources.reference},
                layers:[layers.find(layer => layer.id === 'background'),...fills]}
        });
        phases.constructorEnd=performance.now();
        background.once('style.load',()=>{phases.styleLoaded=performance.now()});
        background.once('load',()=>{phases.backgroundLoaded=performance.now()});
        const recordRender=()=>{
            const at=performance.now();
            phases.firstRender??=at;
            if(background.getSource('reference')&&background.isSourceLoaded('reference')&&background.areTilesLoaded()){
                phases.firstTilesReadyRender=at;
                background.off('render',recordRender);
            }
        };
        background.on('render',recordRender);
        const faults=[];
        background.on('error',e=>faults.push(String(e.error)));
        const settle = target => new Promise((resolve,reject) => {
            const timeout=setTimeout(()=>finish(new Error('Layered map did not become idle')),15000);
            function done(){finish(null,true)}
            function finish(error,value){
                clearTimeout(timeout);target.off('idle',done);cancelActiveWait=()=>{};
                error?reject(error):resolve(value);
            }
            cancelActiveWait=()=>finish(null,false);
            target.once('idle',done);target.triggerRepaint();
        });
        const waitForIdle=async target=>{
            if(!cancelOnMove){await settle(target);return true}
            return settle(target);
        };
        try {
        if(!await waitForIdle(background)){cleanup();return {cancelled:true,attemptMs:performance.now()-attemptStart}}
        if(canceled){cleanup();return {cancelled:true,attemptMs:performance.now()-attemptStart}}
        phases.backgroundIdle=performance.now();
        // The foreground camera has already advanced when its render event fires.
        // Draw the background for that camera before the browser composites the canvases.
        syncCamera=function(force=false) {
            const center=map.getCenter(), previous=background.getCenter();
            const changed=center.lng!==previous.lng||center.lat!==previous.lat||
                map.getZoom()!==background.getZoom()||map.getBearing()!==background.getBearing();
            if(changed)background.jumpTo({center,zoom:map.getZoom(),bearing:map.getBearing()});
            if(changed||force)background.redraw();
        }
        map.on('resize',onResize);
        map.on('render',onRender);
        if(!await waitForIdle(map)||canceled||map.isMoving()){
            cleanup();return {cancelled:true,attemptMs:performance.now()-attemptStart}
        }
        phases.foregroundIdle=performance.now();
        map.off('movestart',onMoveStart);
        if(noTransitions){
            for(const layer of fills)map.setPaintProperty(layer.id,'fill-opacity-transition',{duration:0,delay:0});
            map.setPaintProperty('background','background-opacity-transition',{duration:0,delay:0});
        }
        for (const layer of fills) map.setPaintProperty(layer.id,'fill-opacity',0);
        map.setPaintProperty('background','background-opacity',0);
        phases.cutover=performance.now();
        map.once('render',()=>{phases.firstForegroundRenderAfterCutover=performance.now()});
        if(!cancelOnMove)await settle(map);
        phases.helperReady=performance.now();
        const size=()=> {
            const gl=background.painter.context.gl;
            return [gl.drawingBufferWidth,gl.drawingBufferHeight];
        };
        window.experiment.layeredBackground={background,faults,size,settle:()=>settle(background),
            readyAt:performance.now(),phases};
        return {backgroundBuffer:size(),foregroundBuffer:[map.getCanvas().width,map.getCanvas().height],
            backgroundLayers:fills.map(layer=>layer.id)};
        } catch(error){cleanup();throw error}
    }, {scale,cancelOnMove,adminOnly,noTransitions});
}
