export function configureResolution(map, strategy, budget) {
    const state = {strategy,budget,changes:[]};
    const size = () => {
        const gl=map.painter.context.gl;
        return [gl.drawingBufferWidth,gl.drawingBufferHeight];
    };
    const original=map.getPixelRatio();
    state.original=size();
    let resizing=false;
    let recovery=null;
    const change=(ratio,reason)=>{
        if(map.getPixelRatio()===ratio)return;
        const before=size();
        resizing=true;
        try { map.setPixelRatio(ratio); }
        finally { resizing=false; }
        const event={at:performance.now(),reason,ratio,before,after:size()};
        state.changes.push(event);
        return event;
    };
    const fixedRatios={fixed:.75,light:.875,balanced:.9,fine:.9375};
    if(Object.hasOwn(fixedRatios,strategy))change(original*fixedRatios[strategy],'fixed');
    if(['dynamic','adaptive','motion-balanced'].includes(strategy)){
        const adaptive=strategy==='adaptive';
        const motionBalanced=strategy==='motion-balanced';
        let handle,previous,level=0,lastChange=-Infinity;
        const frames=[];
        function tick(now){
            if(previous!==undefined){
                frames.push(now-previous);
                if(frames.length>12)frames.shift();
                const slow=frames.filter(x=>x>budget*1.25).length;
                if(frames.length===12&&now-lastChange>=250&&(
                    level===0&&slow>=(adaptive?3:9)||adaptive&&level===1&&slow>=6)){
                    change(original*(adaptive&&level===0?.875:.75),'over-budget');
                    level++;
                    lastChange=now;
                    if(adaptive)frames.length=0;
                }
            }
            previous=now;
            handle=requestAnimationFrame(tick);
        }
        map.on('movestart',()=>{
            if(resizing)return;
            cancelAnimationFrame(handle);
            previous=undefined;frames.length=0;level=0;
            recovery=null;
            if(motionBalanced){
                handle=requestAnimationFrame(()=>{
                    if(map.isMoving()&&change(original*.9,'motion'))level=1;
                });
            }else handle=requestAnimationFrame(tick);
        });
        map.on('moveend',()=>{
            if(resizing)return;
            cancelAnimationFrame(handle);
            if(level){
                level=0;
                // MapLibre emits synthetic movement events during a stationary resize.
                recovery=new Promise(resolve=>queueMicrotask(()=>{
                    if(map.isMoving()){resolve();return;}
                    const restored=change(original,'restore');
                    if(!restored){resolve();return;}
                    lastChange=performance.now();
                    map.once('render',()=>{
                        restored.frameAt=performance.now();
                        resolve();
                    });
                    map.triggerRepaint();
                }));
            }
        });
    }
    return {state,size,afterRestore:()=>recovery};
}
