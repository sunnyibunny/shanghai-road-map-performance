const params=new URLSearchParams(location.search);
const [groups,scenes,data]=await Promise.all([
 fetch('/roads.json').then(response=>response.json()),
 fetch('/scenes.json').then(response=>response.json()),
 fetch(`/data/roads.geojson${params.has('run')?'?run='+encodeURIComponent(params.get('run')):''}`).then(response=>{
  if(!response.ok)throw new Error(`Road request failed: ${response.status}`);
  return response.json();
 })
]);
const views=scenes.views,view=views[params.get('view')]??views.square;
const map=L.map('map',{preferCanvas:true,renderer:L.canvas({padding:.5}),zoomControl:false,
 attributionControl:false,zoomAnimation:false,fadeAnimation:false,markerZoomAnimation:false,
 inertia:false,worldCopyJump:false}).setView([view.center[1],view.center[0]],view.zoom+1);
const groupFor=new Map(groups.flatMap(group=>Object.keys(group.widths).map(highway=>[highway,group])));
const byGroup=new Map(groups.map(group=>[group.id,{type:'FeatureCollection',features:[]}]));
for(const feature of data.features){
 const group=groupFor.get(feature.properties.highway);
 if(group)byGroup.get(group.id).features.push(feature);
}
const baseWidth=new Map(groups.flatMap(group=>Object.entries(group.widths)));
const roadLayers=[];
for(const group of groups){
 const layer=L.geoJSON(byGroup.get(group.id),{renderer:map.options.renderer,
  filter:feature=>map.getZoom()>=group.minzoom,
  style:feature=>({color:group.color,weight:baseWidth.get(feature.properties.highway),opacity:1,
   lineCap:'round',lineJoin:'round',fill:false})});
 layer.addTo(map);roadLayers.push(layer);
}
const events=[];let renders=0;
map.on('layeradd',()=>{});
map.on('moveend',()=>events.push({type:'moveend',at:performance.now()}));
map.on('move',()=>{renders++;});
await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
document.querySelector('#status').textContent='道路已就绪';
const readyAt=performance.now();events.push({type:'idle',at:readyAt});
function animate(target){
 return new Promise(resolve=>{
  const frames=[];let previous=performance.now(),handle;
  const start=previous;
  const tick=now=>{frames.push(now-previous);previous=now;handle=requestAnimationFrame(tick);};
  handle=requestAnimationFrame(tick);
  map.once('moveend',()=>{const motionEnd=performance.now();cancelAnimationFrame(handle);
   requestAnimationFrame(()=>resolve({start,motionEnd,end:performance.now(),frames,renders}));
  });
  map.panTo([target.center[1],target.center[0]],{animate:true,duration:target.duration/1000});
 });
}
window.leafletExperiment={map,events,roadLayers,featureCount:data.features.length,readyAt,animate};
