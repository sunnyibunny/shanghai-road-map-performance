const params = new URLSearchParams(location.search);
const full = params.get('context') === 'full';
const trackedURL = url => {
    if (!params.has('run')) return url;
    const tracked = new URL(url,location.origin);
    if (full) tracked.searchParams.set('context','full');
    tracked.searchParams.set('run',params.get('run'));
    return tracked.href;
};
const loadJSON = async url => {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Cannot load ${url}: ${response.status}`);
    return response.json();
};
const [groups, tiling, scenes, tasks, reference] = await Promise.all([
    ...['/roads.json','/tiling.json','/scenes.json'].map(url => loadJSON(full ? trackedURL(url) : url)),
    full ? loadJSON(trackedURL('/task-scenes.json')) : null,
    full ? import(trackedURL('/basemap.mjs')) : null
]);
const tiled = params.get('source') === 'mvt';
const bboxGeoJSON = params.get('source') === 'bbox';
const rasterizedRoads = params.get('source') === 'raster';
const styleMode = params.get('style') ?? 'split';
const mergeGroups = {split:[],merged:groups.map(g=>g.id),local:['local'],collector:['collector'],
    'local-collector':['local','collector']};
const merged = styleMode==='merged';
const views = full ? tasks.views : scenes.views;
const selectedView = Object.hasOwn(views, params.get('view')) ? params.get('view') : 'overview';
const adminRasterRoute=params.get('adminRaster')==='split'&&full?params.get('adminRasterRoute'):null;
if(adminRasterRoute&&!['dense','central'].includes(adminRasterRoute))throw new Error('Invalid admin raster route');
for (const [name, source, style] of [
    ['基线','geojson','split'], ['仅 A','mvt','split'],
    ['仅 B','geojson','merged'], ['A+B','mvt','merged'], ['B 单层','geojson','single']
]) {
    const link = document.createElement('a');
    const query = new URLSearchParams({source, style, view:selectedView});
    if(style==='single-nosort')query.set('tiles','ordered');
    if(style==='single-attrs')query.set('tiles','styled-ordered');
    if (full) query.set('context','full');
    link.href = `?${query}`;
    link.textContent = name;
    if ((source === 'mvt') === tiled && style === styleMode) link.setAttribute('aria-current', 'page');
    document.querySelector('nav').append(link);
}
const selector = document.querySelector('#view');
if (full) {
    const labels = {overview:'上海总览',square:'人民广场',nanjing:'南京东路',bund:'外滩',lujiazui:'陆家嘴',
        jiading:'嘉定新城',yuanxiang:'远香湖',lingang:'临港'};
    if(tasks.label){
        document.querySelector('h1').textContent=tasks.label+'路网';
        document.title=tasks.label+'路网性能实验';
    }
    selector.replaceChildren(...Object.entries(views).map(([key,v]) => new Option(v.label??labels[key]??key,key)));
    document.querySelector('#legend').hidden = false;
}
selector.value = selectedView;
const tileStrategy=params.get('tiles')??'base';
const variantTiles=['filter','simplify','combined','grouped','grouped-width','grouped-filter','ordered','styled-ordered'].includes(tileStrategy);
const filtered=tiled&&['filter','combined','grouped-filter'].includes(tileStrategy);
const groupedTiles=tiled&&['grouped','grouped-width','grouped-filter'].includes(tileStrategy);
if(groupedTiles&&styleMode!=='merged')throw new Error('Grouped tiles require the four-group merged road style');
const source = rasterizedRoads ? {
    type:'raster',tiles:[`${location.origin}/road-raster/{z}/{x}/{y}.png`],
    tileSize:512,minzoom:tiling.minzoom,maxzoom:tiling.maxzoom
} : tiled ? {
    type: 'vector', tiles: [`${location.origin}${variantTiles?'/road-variants/'+tileStrategy:'/tiles'}/{z}/{x}/{y}.pbf`],
    minzoom: tiling.minzoom, maxzoom: tiling.maxzoom
} : {
    type: 'geojson', data: bboxGeoJSON ? {type:'FeatureCollection',features:[]} : '/data/roads.geojson', maxzoom: tiling.maxzoom,
    tolerance: tiling.tolerance, buffer: tiling.buffer
};
source.attribution = '<a href="https://www.openstreetmap.org/copyright">© OpenStreetMap contributors</a>';
const layers = [{id:'background',type:'background',paint:{'background-color':'#edf3f5'}}];
if(full){
    if(adminRasterRoute){
        layers.push({id:'admin-raster-precomposed',type:'raster',source:'admin-raster-precomposed',
            paint:{'raster-fade-duration':0}},...reference.belowRoads.filter(layer=>layer.id!=='admin-land'));
    }else layers.push(...reference.belowRoads);
}
const highway = ['get','highway'];
if (rasterizedRoads) layers.push({id:'roads-raster',type:'raster',source:'roads',
    paint:{'raster-fade-duration':0,'raster-resampling':'linear'}});
else if(styleMode==='single'||styleMode==='single-nosort'||styleMode==='single-attrs') {
    const entries=groups.flatMap((group,index)=>Object.entries(group.widths).map(([name,width])=>({name,width,color:group.color,index,minzoom:group.minzoom})));
    const match=property=>['match',highway,...entries.flatMap(item=>[item.name,property(item)]),property({})];
    const attrs=styleMode==='single-attrs';
    const width=attrs?['number',['get','road_width'],0]:match(item=>item.width??0);
    const color=attrs?['get','road_color']:match(item=>item.color??groups[0].color);
    const rank=match(item=>item.index??groups.length);
    const item={id:'roads-single',type:'line',source:'roads',layout:{'line-cap':'round','line-join':'round',...(styleMode==='single'&&{'line-sort-key':rank})},
        paint:{'line-color':color,'line-width':['interpolate',['linear'],['zoom'],8,['*',width,0.48],14,width,18,['*',width,2.4]]}};
    if(tiled)item['source-layer']=tiling.layer;
    layers.push(item);
} else for (const group of groups) {
    const mergeMajor=styleMode==='major-merged'||styleMode==='major-merged-nosort';
    if(mergeMajor&&group.id==='expressway')continue;
    const entries = Object.entries(group.widths);
    const expressway=mergeMajor&&group.id==='arterial'?
        groups.find(item=>item.id==='expressway'):null;
    const mergedEntries=expressway?entries.concat(Object.entries(expressway.widths)):entries;
    const merge = mergeMajor&&group.id==='arterial'||
        (mergeGroups[styleMode]??[]).includes(group.id);
    const partitions = merge ? [mergedEntries] : entries.map(entry => [entry]);
    for (const part of partitions) {
        const classes=part.map(([name])=>name);
        const color=expressway?['match',highway,...entries.flatMap(([name])=>[name,group.color]),
            ...Object.entries(expressway.widths).flatMap(([name])=>[name,expressway.color]),group.color]:group.color;
        const order=expressway&&styleMode==='major-merged'?['match',highway,...entries.flatMap(([name])=>[name,2]),
            ...Object.entries(expressway.widths).flatMap(([name])=>[name,3]),2]:null;
        const filter=groupedTiles&&merge?null:params.get('roadFilter')==='match'&&part.length>1
            ? ['match',highway,classes,true,false] : ['in',highway,['literal',classes]];
        const width = factor => groupedTiles&&tileStrategy==='grouped-width'?
            ['*',['number',['get','base_width'],0],factor]:part.length === 1 ? part[0][1] * factor :
            ['match', highway, ...part.flatMap(([name, value]) => [name, value * factor]), 0];
        const item = {
            id: merge ? group.id : part[0][0], type:'line', source:'roads',
            minzoom:group.minzoom, layout:{'line-cap':'round','line-join':'round',...(order&&{'line-sort-key':order})},
            ...(filter&&{filter}),
            paint:{'line-color':color,
                'line-width':['interpolate',['linear'],['zoom'],8,width(0.48),14,width(1),18,width(2.4)]}
        };
        if(tiled)item['source-layer']=groupedTiles&&merge?group.id:tiling.layer;
        if(filtered&&group.minzoom<10)layers.push({...item,id:item.id+'-lower',source:'roads-lower',maxzoom:10});
        layers.push(filtered?{...item,minzoom:Math.max(item.minzoom,10)}:item);
    }
}
if(full)layers.push(...reference.aboveRoads.filter(layer=>!adminRasterRoute||
    !['district-outline','local-admin'].includes(layer.id)));
const sources = {roads:source};
if(filtered){
    sources['roads-lower']={...source,maxzoom:9};
    sources.roads={...source,minzoom:10};
}
if(full){
    sources.reference=reference.backgroundSource(location.origin);
    if(adminRasterRoute){
        sources.reference.tiles=[`${location.origin}/experimental-admin-vector/${adminRasterRoute}/{z}/{x}/{y}.pbf`];
        sources['admin-raster-precomposed']={type:'raster',
            tiles:[`${location.origin}/experimental-admin-raster-compact/${adminRasterRoute}/{z}/{x}/{y}.png`],
            tileSize:512,minzoom:adminRasterRoute==='dense'?13:14,maxzoom:adminRasterRoute==='dense'?13:14};
    }
}
const {center,zoom} = views[selectedView];
if(params.get('l8')==='worker')maplibregl.setWorkerUrl('/vendor/l8-worker.js');
const map = new maplibregl.Map({
    container:'map', center,zoom,fadeDuration:0, renderWorldCopies:false,
    ...(params.get('tileRequests')==='retain'&&{cancelPendingTileRequestsWhileZooming:false}),
    maxPitch:0, style:{version:8, sources, layers},
    ...(params.has('tileCacheLevels')&&{maxTileCacheZoomLevels:Number(params.get('tileCacheLevels'))}),
    transformRequest(url) {
        if (params.has('run')) {
            const tracked = new URL(url, location.origin);
            if (tracked.origin === location.origin &&
                (tracked.pathname === '/data/roads.geojson' || tracked.pathname.startsWith('/tiles/') ||
                 tracked.pathname.startsWith('/road-raster/') ||
                 tracked.pathname.startsWith('/road-variants/') ||
                 (full && (tracked.pathname.startsWith('/basemap/')||
                     tracked.pathname.startsWith('/experimental-admin-vector/')||
                     tracked.pathname.startsWith('/experimental-admin-raster-compact/')||
                     /^\/experimental-admin-raster(?:-half|-webp)?\//.test(tracked.pathname))))) {
                return {url:trackedURL(tracked.href)};
            }
        }
        return {url};
    }
});
const events = [];
const errors = [];
let renders = 0;
map.on('render', () => renders++);
for (const type of ['load','moveend','idle']) {
    map.on(type, () => {
        events.push({type, at:performance.now(), renders});
        if (type === 'idle') document.querySelector('#status').textContent = '道路已就绪';
    });
}
map.on('error', event => errors.push(String(event.error)));
if (bboxGeoJSON) {
    let requestId = 0;
    const loadViewport = async () => {
        const id = ++requestId;
        const [[west,south],[east,north]] = map.getBounds().toArray();
        const padX = (east-west)*0.12, padY = (north-south)*0.12;
        const bbox = [west-padX,south-padY,east+padX,north+padY].join(',');
        const response = await fetch(trackedURL(`/data/roads-bbox.geojson?bbox=${encodeURIComponent(bbox)}`));
        if (!response.ok) throw new Error(`Cannot load viewport GeoJSON: ${response.status}`);
        const data = await response.json();
        if (id === requestId) {
            map.getSource('roads').setData(data);
            await new Promise(resolve => map.once('idle',resolve));
            if (id === requestId && window.experiment) window.experiment.bboxReadyAt=performance.now();
        }
    };
    map.on('load', loadViewport);
    map.on('moveend', loadViewport);
}
selector.addEventListener('change', () => {
    params.set('view', selector.value);
    location.search = params;
});

function animate(route) {
    return new Promise(resolve => {
        const frames = [];
        let previous = performance.now();
        let handle;
        const start = previous;
        const firstRender = renders;
        function tick(now) {
            frames.push(now - previous);
            previous = now;
            handle = requestAnimationFrame(tick);
        }
        function next(step) {
            if (step === route.length) {
                const motionEnd = performance.now();
                cancelAnimationFrame(handle);
                const renderCount = renders - firstRender;
                map.once('idle', () => resolve({start, motionEnd, end: performance.now(), renderCount, frames}));
                map.triggerRepaint();
                return;
            }
            map.once('moveend', () => {
                if (step + 1 === route.length) next(step + 1);
                else queueMicrotask(() => next(step + 1));
            });
            map.easeTo({...route[step], essential:true});
        }
        handle = requestAnimationFrame(tick);
        next(0);
    });
}
window.experiment = {map, events, errors, animate};
if(params.has('l8')){
    const painter=map.painter;
    const original=painter.render;
    const painterSpans=[];
    painter.render=function(...args){
        const at=performance.now();
        try{return original.apply(this,args);}
        finally{painterSpans.push([at,performance.now()]);}
    };
    window.experiment.painterSpans=painterSpans;
}
if(params.has('traceTileEvents')){
    const tileEvents=[];
    window.experiment.tileEvents=tileEvents;
    for(const type of ['sourcedataloading','sourcedata','sourcedataabort']){
        map.on(type,({coord,sourceId,sourceDataType})=>{
            if(coord)tileEvents.push({type,sourceId,tile:coord.canonical,at:performance.now()});
            else if(params.get('l8')==='worker'&&sourceDataType==='metadata')
                tileEvents.push({type:'metadata',sourceId,at:performance.now()});
        });
    }
}
if(params.get('predictivePrefetch')==='1'){
    const {enablePredictivePrefetch}=await import('/predictive-prefetch.mjs');
    enablePredictivePrefetch(map);
}
if(params.get('roadTimeline')==='1'){
    const spans=window.experiment.roadTileSpans=[];
    const sources=new WeakSet();
    const tiles=new WeakSet();
    const instrument=()=>{
        for(const id of ['roads','roads-lower']){
            const road=map.getSource(id);
            if(!road||sources.has(road))continue;
            sources.add(road);
            const load=road.loadTile;
            road.loadTile=function(tile,...args){
                if(!tiles.has(tile)){
                    tiles.add(tile);
                    const {z,x,y}=tile.tileID.canonical;
                    for(const [method,phase] of [['loadVectorData','receive'],['upload','upload']]){
                        const original=tile[method];
                        tile[method]=function(...methodArgs){
                            if(window.fullMap?.state.roadFirstVisible!=null)
                                return original.apply(this,methodArgs);
                            const start=performance.now();
                            try{return original.apply(this,methodArgs);}
                            finally{spans.push({source:id,tile:[z,x,y].join('/'),phase,start,end:performance.now()});}
                        };
                    }
                }
                return load.call(this,tile,...args);
            };
        }
    };
    map.on('styledata',instrument);
    instrument();
}
if(params.has('roadRepaintProbe')){
    map.on('sourcedata',event=>{
        if(event.sourceId==='roads'&&event.coord)map.triggerRepaint();
    });
}
if(params.has('resolution')){
    const {configureResolution}=await import(full?trackedURL('/resolution.mjs'):'/resolution.mjs');
    window.experiment.resolution=configureResolution(map,params.get('resolution'),Number(params.get('budget'))||16.7);
}

if (full) {
    map.addControl(new maplibregl.ScaleControl({unit:'metric'}),'bottom-left');
    const state = {roadReady:null,firstReady:null,fontReady:null};
    const symbols = new Set(reference.labels.map(l => l.id));
    const roadLayers = layers.filter(l => l.source === 'roads'||l.source==='roads-lower').map(l => l.id);
    function inspect(detail=false, anchors=[]) {
        const roads = new Set();
        const categories = {};
        const themes = new Map();
        const labels = new Set();
        const entities = new Map();
        const matched = new Set();
        for (const f of map.queryRenderedFeatures()) {
            if (f.source === 'roads'||f.source==='roads-lower') {
                if (!roads.has(f.id)) categories[f.properties.highway] = (categories[f.properties.highway] ?? 0)+1;
                roads.add(f.id);
            } else if (f.source === 'reference' && f.sourceLayer === 'reference') {
                const p = f.properties;
                const key = p.kind+':'+p.osm;
                if (!themes.has(p.kind)) themes.set(p.kind,new Set());
                themes.get(p.kind).add(p.osm);
                if (symbols.has(f.layer.id)) labels.add(p.name);
                if (anchors.includes(key)) matched.add(key);
                if (detail) entities.set(key,p);
            }
        }
        return {roads:roads.size,categories, themes:Object.fromEntries([...themes].map(([k,ids]) => [k,ids.size])),
            labels:[...labels].sort(),matched:[...matched].sort(),camera:{center:map.getCenter().toArray(),zoom:map.getZoom()},
            ...(detail && {roadIds:[...roads].sort((a,b)=>a-b),entities:[...entities.values()]})};
    }
    map.on('render', () => {
        const activeRoadSource=filtered&&map.getZoom()<10?'roads-lower':'roads';
        if(params.get('roadPhases')==='1'&&!state.roadTileQueryInstrumented){
            const manager=map.style.tileManagers[activeRoadSource];
            const tile=Object.values(manager?._inViewTiles?._tiles??{})[0];
            if(tile){
                const prototype=Object.getPrototypeOf(tile);
                const query=prototype.queryRenderedFeatures;
                prototype.queryRenderedFeatures=function(...args){
                    const result=query.apply(this,args);
                    if(state.roadTileQueryCapture){
                        const layers=Object.entries(result).filter(([id,features])=>
                            roadLayers.includes(id)&&features.length).map(([id,features])=>({id,count:features.length}));
                        if(layers.length){
                            const {z,x,y}=this.tileID.canonical;
                            state.roadTileQueryCapture.push({tile:`${z}/${x}/${y}`,layers});
                        }
                    }
                    return result;
                };
                state.roadTileQueryInstrumented=true;
            }
        }
        const captureRoadFeatures=params.get('roadPhases')==='1'&&state.roadFirstVisible==null;
        if(captureRoadFeatures)state.roadTileQueryCapture=[];
        const visibleRoadFeatures=captureRoadFeatures?
            map.queryRenderedFeatures({layers:roadLayers}):null;
        if(params.get('l8')==='worker'&&(source.type==='geojson'||params.get('roadPhases')==='1')&&
            state.roadFirstVisible==null&&map.getSource(activeRoadSource)&&
            (visibleRoadFeatures?.length??map.queryRenderedFeatures({layers:roadLayers}).length)){
            state.roadFirstVisible=performance.now();
            if(params.get('roadTimeline')==='1')performance.mark('shanghai:first-road-render');
            if(visibleRoadFeatures){
                const manager=map.style.tileManagers[activeRoadSource];
                const tiles=Object.values(manager?._inViewTiles?._tiles??{});
                const renderedByTile=state.roadTileQueryCapture??[];
                state.roadFirstVisibleEvidence={
                    tileIds:tiles.map(tile=>{
                        const {z,x,y}=tile.tileID.canonical;
                        return `${z}/${x}/${y}`;
                    }).sort(),
                    roadTiles:renderedByTile,
                    layers:[...new Set(visibleRoadFeatures.map(feature=>feature.layer.id))].sort(),
                    roadIds:[...new Set(visibleRoadFeatures.map(feature=>feature.id).filter(Number.isFinite))]
                        .slice(0,32).sort((a,b)=>a-b),
                    renderedFeatureCount:visibleRoadFeatures.length
                };
                state.roadTileQueryCapture=null;
            }
        }
        if (state.roadReady == null && map.getSource(activeRoadSource) && map.isSourceLoaded(activeRoadSource) &&
            map.queryRenderedFeatures({layers:roadLayers}).length) state.roadReady = performance.now();
    });
    map.on('idle', () => {
        if (state.firstReady == null && state.fontReady != null && state.roadReady != null) {
            const target = views[selectedView];
            const content = inspect(false,target.anchors);
            if (content.roads && target.required.every(k => content.themes[k]) &&
                (target.landmarks??[]).every(k=>content.labels.includes(k)) &&
                (target.anchors??[]).every(k=>content.matched.includes(k))) {
                state.firstReady = {at:performance.now(),content};
            } else state.initialMissing = content;
        }
    });
    window.fullMap = {state,inspect};
    const addLabels = async () => {
        const strategy=params.get('fontExperiment');
        if(strategy)state.fontStart=performance.now();
        const assets=['subset','staged','demand'].includes(strategy)?await loadJSON(trackedURL('/fonts/subsets.json')):null;
        const loadFont=async ({url,range},reveal)=>{
            const face=new FontFace('Shanghai Noto',`url("${trackedURL(url)}")`,range?{unicodeRange:range}:undefined);
            await face.load();
            if(reveal)document.fonts.add(face);
            return face;
        };
        // Above zoom 11 several label classes are visible from the first frame.
        const staged=['staged','demand'].includes(strategy)&&zoom<11;
        await loadFont(assets?assets.files[staged?'overview':'full']:{url:'/fonts/NotoSansSC.ttf'},true);
        if(strategy)state.fontDecoded=performance.now();
        if (!map.getSource('reference')) await map.once('style.load');
        for (const item of (staged?reference.labels.slice(0,1):reference.labels)) map.addLayer(item);
        state.fontReady = performance.now();
        map.triggerRepaint();
        if(staged){
            if(strategy==='demand'){
                // Leave one zoom level for loading before detail labels become visible.
                await new Promise(resolve=>{
                    function requestDetail(){
                        if(map.getZoom()<10)return;
                        map.off('zoom',requestDetail);
                        resolve();
                    }
                    map.on('zoom',requestDetail);
                    requestDetail();
                });
            }else if(!state.firstReady)await map.once('idle');
            state.fontDetailStart=performance.now();
            await loadFont(assets.files.detail,true);
            for(const item of reference.labels.slice(1))map.addLayer(item);
            map.triggerRepaint();
        }
        if(strategy)state.labelsComplete=performance.now();
    };
    addLabels().catch(error => errors.push(String(error)));
}
