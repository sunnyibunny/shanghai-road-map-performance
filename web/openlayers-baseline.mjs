const params=new URLSearchParams(location.search),run=params.get('run');
const groups=await fetch('/roads.json').then(r=>r.json());
const all=groups.flatMap(g=>Object.entries(g.widths).map(([name,width])=>({name,width,color:g.color})));
const expr=key=>['match',['get','highway'],...all.flatMap(x=>[x.name,x[key]]),key==='width'?0:groups[0].color];
const source=new ol.source.Vector({wrapX:false});
const layer=new ol.layer.WebGLVector({source,style:{'stroke-color':expr('color'),'stroke-width':expr('width')}});
const map=new ol.Map({target:'map',layers:[layer],view:new ol.View({center:ol.proj.fromLonLat([121.4761,31.2334]),zoom:14})});
const ready=new Promise((resolve,reject)=>{
 const url='/data/roads.geojson'+(run?'?run='+encodeURIComponent(run):'');
 fetch(url).then(r=>{if(!r.ok)throw Error('GeoJSON '+r.status);return r.json()}).then(json=>{
  source.addFeatures(new ol.format.GeoJSON().readFeatures(json,{featureProjection:'EPSG:3857'}));
  map.once('rendercomplete',()=>resolve(performance.now()));
 }).catch(reject);
});
const animate=async targets=>{await ready;const frames=[];let last;
 const tick=t=>{if(last!=null)frames.push(t-last);last=t;requestAnimationFrame(tick)};requestAnimationFrame(tick);
 const start=performance.now();
 for(const target of targets) await new Promise(resolve=>map.getView().animate({center:ol.proj.fromLonLat(target.center),zoom:target.zoom,duration:target.duration},resolve));
 const end=performance.now();return {start,end,frames};};
window.openLayersExperiment={map,source,ready,animate,featureCount:()=>source.getFeatures().length};
