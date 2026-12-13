import {createGeneratedRoadStyle} from '/road-style.generated.mjs';
const params=new URLSearchParams(location.search),run=params.get('run');
const prefab=params.has('prefab'),[groups,tiling]=prefab?[[{widths:{},color:'#7f9eae'}],{minzoom:8,maxzoom:14,layer:'roads'}]:await Promise.all([fetch('/roads.json').then(r=>r.json()),fetch('/tiling.json').then(r=>r.json())]);
const entries=groups.flatMap((g,index)=>Object.entries(g.widths).map(([name,width])=>({name,width,color:g.color,index})));
const match=property=>['match',['get','highway'],...entries.flatMap(item=>[item.name,property(item)]),property({})];
const width=match(item=>item.width??0),color=match(item=>item.color??groups[0].color),rank=match(item=>item.index??groups.length);
const query=run?'?run='+encodeURIComponent(run):'',variant=params.get('tiles'),tileTemplate=variant?`${location.origin}/road-variants/${variant}/{z}/{x}/{y}.pbf${query}`:`${location.origin}/tiles/{z}/{x}/{y}.pbf${query}`;
const center=params.has('center')?params.get('center').split(',').map(Number):[121.4761,31.2334],zoom=Number(params.get('zoom'))||14;
const map=new mapboxgl.Map({container:'map',center,zoom,interactive:true,attributionControl:false,fadeDuration:0,
 style:prefab?createGeneratedRoadStyle(tileTemplate):{version:8,sources:{roads:{type:'vector',tiles:[tileTemplate],minzoom:tiling.minzoom,maxzoom:tiling.maxzoom}},
 layers:[{id:'background',type:'background',paint:{'background-color':'#edf3f5'}},{id:'roads-single',type:'line',source:'roads','source-layer':tiling.layer,
 layout:{'line-cap':'round','line-join':'round','line-sort-key':rank},paint:{'line-color':color,'line-width':['interpolate',['linear'],['zoom'],8,['*',width,0.48],14,width,18,['*',width,2.4]]}}]}});
const events=[],stages={};let roadReadyAt=null;map.on('style.load',()=>stages.style_load??=performance.now());map.on('sourcedata',e=>{if(e.sourceId==='roads'&&e.isSourceLoaded)stages.roads_source_loaded??=performance.now()});map.on('idle',()=>{const at=performance.now();stages.idle=at;events.push({type:'idle',at})});
map.on('render',()=>{if(roadReadyAt===null&&map.isStyleLoaded()&&map.queryRenderedFeatures().some(f=>f.source==='roads')){roadReadyAt=performance.now();stages.first_roads_render=roadReadyAt}});
function animate(route){return new Promise(resolve=>{const frames=[];let previous=performance.now(),handle;const start=previous;
 function tick(now){frames.push(now-previous);previous=now;handle=requestAnimationFrame(tick)}
 function next(step){if(step===route.length){const motionEnd=performance.now();cancelAnimationFrame(handle);map.once('idle',()=>resolve({start,motionEnd,end:performance.now(),frames}));map.triggerRepaint();return}
  map.once('moveend',()=>step+1===route.length?next(step+1):queueMicrotask(()=>next(step+1)));map.easeTo({...route[step],essential:true})}
 handle=requestAnimationFrame(tick);next(0)})}
window.mapboxExperiment={map,events,stages,animate,get roadReadyAt(){return roadReadyAt}};if(params.has('predictive')){const{enablePredictivePrefetch}=await import('/predictive-prefetch.mjs');enablePredictivePrefetch(map,{sampleMs:Number(params.get('sampleMs'))||120,horizonMs:Number(params.get('horizonMs'))||300,stableSamples:Number(params.get('stableSamples'))||3,observationMs:Number(params.get('observationMs'))||75,minTrendMs:Number(params.get('minTrendMs'))||180,maxTiles:Number(params.get('maxTiles'))||3,budgetBytes:Number(params.get('budgetBytes'))||96*1024,priority:params.get('priority')||'low'})}
