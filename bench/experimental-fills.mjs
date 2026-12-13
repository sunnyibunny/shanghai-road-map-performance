export const fillIds=['admin-land','open-water','local-water','parks','local-green'];

export async function applyAdminRaster(page,url,z){
    await page.evaluate(async ({url,z})=>{
        const {map}=window.experiment;
        map.addSource('admin-raster',{type:'raster',tiles:[url],tileSize:512,minzoom:z,maxzoom:z});
        map.addLayer({id:'admin-raster',type:'raster',source:'admin-raster',
            paint:{'raster-fade-duration':0}},'admin-land');
        map.setPaintProperty('admin-land','fill-opacity',0);
        await new Promise(resolve=>{map.once('idle',resolve);map.triggerRepaint();});
    },{url,z});
}

export async function applyExperimentalFills(page,{url=null,z}={}){
    await page.evaluate(async ({ids,url,z})=>{
        const {map}=window.experiment;
        if(url){
            map.addSource('experimental-fills',{type:'raster',tiles:[url],tileSize:512,minzoom:z,maxzoom:z});
            map.addLayer({id:'experimental-fills',type:'raster',source:'experimental-fills',
                paint:{'raster-fade-duration':0}},ids[0]);
        }
        for(const id of ids)map.setPaintProperty(id,'fill-opacity',0);
        await new Promise(resolve=>{map.once('idle',resolve);map.triggerRepaint();});
    },{ids:fillIds,url,z});
}

export async function warmRoute(page,start,route){
    await page.evaluate(async ({start,route})=>{
        const {map,animate,errors}=window.experiment;
        for(const target of route)await animate([target]);
        await new Promise(resolve=>{map.once('idle',resolve);map.jumpTo(start);map.triggerRepaint();});
        if(errors.length)throw new Error(errors.join());
    },{start,route});
}

export async function applyTrimmedFills(page,url,variant){
    await page.evaluate(async ({url,includeAdmin})=>{
        const {map}=window.experiment;
        const candidates=includeAdmin?[['admin','admin-land'],['water','local-water']]:[['water','local-water']];
        for(const [kind,id] of candidates){
            const style=map.getStyle().layers.find(layer=>layer.id===id);
            map.setPaintProperty(id,'fill-opacity',0);
            map.addLayer({...style,id:'trimmed-'+kind,'source-layer':'trimmed',
                filter:['==',['get','kind'],kind]},id);
        }
        map.getSource('reference').setTiles([url]);
        await new Promise(resolve=>{map.once('idle',resolve);map.triggerRepaint();});
    },{url,includeAdmin:variant==='trim-both'});
}
