// Predict road tiles from recent pan or zoom trends only; never receives route targets.
const clamp=(value,low,high)=>Math.max(low,Math.min(high,value));
const mercator=([lng,lat])=>{
    const x=(lng+180)/360,sin=Math.sin(clamp(lat,-85.051129,85.051129)*Math.PI/180);
    return [x,0.5-Math.log((1+sin)/(1-sin))/(4*Math.PI)];
};

export function enablePredictivePrefetch(map,options={}){
    const config={sampleMs:120,horizonMs:300,stableSamples:3,observationMs:75,minTrendMs:180,maxTiles:3,budgetBytes:96*1024,priority:'low',
        estimateBytes:32*1024,stopMs:240,...options};
    const state={enabled:true,samples:[],requests:[],predictions:[],candidateTiles:0,aborted:0,usedPaths:[],zoomTarget:null,
        stopped:'',spentBytes:0,mode:'idle'};
    const loaded=new Set(),inflight=new Set(),seen=new Set();
    let controller=null,lastMotion=0,lastZoom=map.getZoom(),lastPrediction=null,spent=0,run=0,lastObservedAt=0;
    const sources=()=>map.getStyle()?.sources??{};
    const pathFor=(z,x,y)=>{
        const template=sources().roads?.tiles?.[0];if(!template)return null;
        return new URL(template.replace('{z}',z).replace('{x}',x).replace('{y}',y),location.href).pathname;
    };
    const urlFor=(z,x,y)=>{
        const template=sources().roads?.tiles?.[0];if(!template)return null;
        if(template.startsWith('roadmem://')){
            const url=new URL(`/road-variants/${new URL(template.replace('{z}',z).replace('{x}',x).replace('{y}',y)).hostname}/${z}/${x}/${y}.pbf`,location.origin);
            const params=new URLSearchParams(location.search);url.searchParams.set('context','full');if(params.has('run'))url.searchParams.set('run',params.get('run'));
            return url.href;
        }
        const url=new URL(template.replace('{z}',z).replace('{x}',x).replace('{y}',y),location.href);
        const params=new URLSearchParams(location.search);
        if(params.has('run')){url.searchParams.set('context','full');url.searchParams.set('run',params.get('run'));}
        return url.href;
    };
    const coverage=(center,z)=>{
        const scale=2**z,[width,height]=[map.getContainer().clientWidth,map.getContainer().clientHeight];
        const [halfX,halfY]=[width/(2*512*scale),height/(2*512*scale)];
        const minX=Math.floor((center[0]-halfX)*scale),maxX=Math.floor((center[0]+halfX)*scale);
        const minY=clamp(Math.floor((center[1]-halfY)*scale),0,scale-1),maxY=clamp(Math.floor((center[1]+halfY)*scale),0,scale-1);
        const items=[];
        for(let y=minY;y<=maxY;y++)for(let x=minX;x<=maxX;x++)
            items.push({z,x:((x%scale)+scale)%scale,y,cx:(x+0.5)/scale,cy:(y+0.5)/scale});
        return items;
    };
    const abort=reason=>{
        if(controller){controller.abort(reason);state.aborted++;controller=null;}
        lastPrediction=null;
    };
    const prefetch=async(candidates,prediction)=>{
        if(!candidates.length||spent>=config.budgetBytes||(controller&&!controller.signal.aborted))return;
        const ticket=++run,ctl=new AbortController();controller=ctl;lastPrediction=prediction;
        let cursor=0;
        const worker=async()=>{
            while(!ctl.signal.aborted&&cursor<candidates.length){
                const item=candidates[cursor++];if(spent+config.estimateBytes>config.budgetBytes)break;
                const url=urlFor(item.z,item.x,item.y);if(!url)continue;
                const path=pathFor(item.z,item.x,item.y)??new URL(url,location.href).pathname;
                if(seen.has(path)||inflight.has(path)||loaded.has(path))continue;
                seen.add(path);inflight.add(path);spent+=config.estimateBytes;
                const rec={path,z:item.z,x:item.x,y:item.y,mode:prediction.mode,started:performance.now(),bytes:0,used:false};
                state.requests.push(rec);
                try{
                    const memory=window.experiment?.roadMemoryCache;
                    if(memory){const buffer=await memory.prefetch(path);rec.bytes=buffer.byteLength;}
                    else{const response=await fetch(url,{priority:config.priority,signal:ctl.signal,cache:'force-cache'});
                        if(!response.ok)throw new Error(`HTTP ${response.status}`);
                        const buffer=await response.arrayBuffer();rec.bytes=buffer.byteLength;}
                    rec.done=performance.now();state.spentBytes+=rec.bytes;
                }catch(error){rec.error=String(error);if(ctl.signal.aborted)seen.delete(path);}
                finally{inflight.delete(path);}
            }
        };
        await Promise.all([worker(),worker()]);
        if(controller===ctl&&ticket===run)controller=null;
    };
    const launch=(items,mode,direction,center)=>{
        const chosen=items.filter(item=>{
            const path=pathFor(item.z,item.x,item.y);if(!path)return false;
            return !loaded.has(path)&&!seen.has(path)&&!inflight.has(path);
        }).sort((a,b)=>{
            if(mode==='pan')return ((b.cx-center[0])*direction[0]+(b.cy-center[1])*direction[1])-
                ((a.cx-center[0])*direction[0]+(a.cy-center[1])*direction[1]);
            return ((a.cx-center[0])**2+(a.cy-center[1])**2)-((b.cx-center[0])**2+(b.cy-center[1])**2);
        }).slice(0,config.maxTiles);
        state.mode=mode;state.candidateTiles+=chosen.length;
        if(chosen.length)prefetch(chosen,{mode,direction});
    };
    const prefetchZoom=(direction,anchor,screenPoint)=>{
        const source=sources().roads??{},min=Math.max(8,source.minzoom??8),max=Math.min(14,source.maxzoom??14);
        const currentZ=clamp(Math.floor(map.getZoom()),min,max),targetZ=clamp(currentZ+direction,min,max);
        if(targetZ===currentZ)return;
        if(state.zoomTarget!=null&&state.zoomTarget!==targetZ&&controller)abort('zoom-direction-change');
        state.zoomTarget=targetZ;
        const [width,height]=[map.getContainer().clientWidth,map.getContainer().clientHeight],a=mercator(anchor);
        const center=[a[0]-(screenPoint[0]-width/2)/(512*2**targetZ),
            a[1]-(screenPoint[1]-height/2)/(512*2**targetZ)];
        const target=coverage(center,targetZ);
        state.predictions.push({at:performance.now(),mode:'zoom-input',direction,targetZ,center,tiles:target.length});
        launch(target,'zoom', [0,0],center);
    };
    const predict=()=>{
        if(!state.enabled)return;
        const now=performance.now(),center=mercator(map.getCenter().toArray()),zoom=map.getZoom();
        if(now-lastObservedAt<config.observationMs)return;
        lastObservedAt=now;
        const sample={at:now,x:center[0],y:center[1],zoom};
        if(Math.abs(zoom-lastZoom)>0.015||state.samples.length&&
            Math.hypot(center[0]-state.samples.at(-1).x,center[1]-state.samples.at(-1).y)>1e-8)lastMotion=now;
        lastZoom=zoom;
        state.samples.push(sample);state.samples=state.samples.filter(s=>now-s.at<=700).slice(-7);
        if(now-lastMotion>config.stopMs){if(controller)abort('stopped');state.stopped='stopped';state.mode='idle';return;}
        if(state.samples.length<config.stableSamples)return;
        const a=state.samples[0],b=state.samples.at(-1),dt=(b.at-a.at)/1000;if(dt<config.minTrendMs/1000)return;
        const dz=b.zoom-a.zoom;
        const zoomSteps=state.samples.slice(1).map((s,i)=>s.zoom-state.samples[i].zoom).filter(v=>Math.abs(v)>0.012);
        const zoomDirection=Math.sign(dz),zoomConsistent=zoomSteps.length>=1&&zoomDirection!==0&&
            zoomSteps.filter(v=>Math.sign(v)===zoomDirection).length/zoomSteps.length>=0.7;
        const vx=(b.x-a.x)/dt,vy=(b.y-a.y)/dt,panSpeed=Math.hypot(vx,vy);
        if(zoomSteps.length)state.predictions.push({at:now,zoom,dz,dt,zoomSteps:zoomSteps.length,zoomDirection,
            zoomConsistent,predictedZoom:zoom+dz/dt*config.horizonMs/1000});
        if(zoomConsistent&&Math.abs(dz)>0.06&&state.zoomTarget==null){
            if(lastPrediction?.mode==='pan'&&controller)abort('zoom-start');
            const source=sources().roads??{},min=Math.max(8,source.minzoom??8),max=Math.min(14,source.maxzoom??14);
            const currentZ=clamp(Math.floor(zoom),min,max),targetZ=clamp(currentZ+zoomDirection,min,max);
            const predictedZoom=zoom+dz/dt*config.horizonMs/1000;
            state.predictions.push({at:now,zoom,dz,dt,zoomDirection,zoomConsistent,predictedZoom,targetZ,currentZ});
            if(targetZ!==currentZ){
                const target=coverage(center,targetZ),current=new Set(coverage(center,currentZ).map(t=>`${t.z}/${t.x}/${t.y}`));
                const direction=[0,0];
                state.predictions.at(-1).targetTiles=target.length;
                const candidates=target.filter(t=>!current.has(`${t.z}/${t.x}/${t.y}`));
                state.predictions.at(-1).notCurrentTiles=candidates.length;
                if(candidates.some(t=>!loaded.has(pathFor(t.z,t.x,t.y))))state.zoomTarget=targetZ;
                launch(candidates,'zoom',direction,center);
            }
            return;
        }
        if(panSpeed<0.000004)return;
        const vx0=(b.x-state.samples.at(-2).x)/Math.max(0.001,(b.at-state.samples.at(-2).at)/1000);
        const vy0=(b.y-state.samples.at(-2).y)/Math.max(0.001,(b.at-state.samples.at(-2).at)/1000);
        const dot=(vx*vx0+vy*vy0)/(panSpeed*Math.hypot(vx0,vy0)||1);
        if(dot<0.72){if(controller)abort('direction-change');state.samples=[sample];state.mode='unstable';return;}
        const direction=[vx/panSpeed,vy/panSpeed];
        if(lastPrediction?.mode==='pan'&&lastPrediction.direction[0]*direction[0]+
            lastPrediction.direction[1]*direction[1]<0.6&&controller)abort('direction-change');
        const future=[center[0]+vx*config.horizonMs/1000,center[1]+vy*config.horizonMs/1000];
        const z=clamp(Math.floor(zoom),8,14),current=new Set(coverage(center,z).map(t=>`${z}/${t.x}/${t.y}`));
        const lead=coverage(future,z),ahead=lead.filter(t=>!current.has(`${z}/${t.x}/${t.y}`));
        launch(ahead,'pan',direction,future);
    };
    map.on('sourcedataloading',event=>{
        if((event.sourceId==='roads'||event.sourceId==='roads-lower')&&event.coord){
            const {z,x,y}=event.coord.canonical,path=pathFor(z,x,y);if(!path)return;loaded.add(path);
            const request=state.requests.find(r=>r.path===path&&!r.used&&(r.done||inflight.has(path)));
            if(request){request.used=true;request.reuse=request.done?'cache':'inflight';request.usedAt=performance.now();state.usedPaths.push(path);}
        }
    });
    map.on('zoom',predict);
    const canvas=map.getCanvas(),wheel=event=>{
        if(!event.deltaY)return;
        const point=[event.offsetX,event.offsetY],anchor=map.unproject(point).toArray();
        prefetchZoom(event.deltaY<0?1:-1,anchor,point);
    };
    canvas.addEventListener('wheel',wheel,{capture:true,passive:true});
    const timer=setInterval(predict,config.sampleMs);
    state.stop=()=>{state.enabled=false;clearInterval(timer);map.off('zoom',predict);
        canvas.removeEventListener('wheel',wheel,true);abort('disabled');};
    const experiment=window.experiment??window.mapboxExperiment;
    if(experiment)experiment.predictivePrefetch=state;
    return state;
}
