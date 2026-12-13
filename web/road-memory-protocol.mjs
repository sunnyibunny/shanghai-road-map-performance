// Share predicted vector tile bytes with MapLibre's custom-protocol tile loader.
export function installRoadMemoryProtocol(maplibregl,{origin,run,variant='filter'}={}){
    const cache=new Map(),inflight=new Map();
    const stats={tileLoads:0,memoryHits:0,inflightJoins:0,networkFetches:0,prefetchFetches:0,bytes:0};
    const upstream=key=>{
        const url=new URL(`/road-variants/${variant}${key}`,origin);
        url.searchParams.set('context','full');if(run)url.searchParams.set('run',run);
        return url.href;
    };
    const get=(key,kind='tile')=>{
        if(kind==='tile')stats.tileLoads++;
        if(cache.has(key)){if(kind==='tile')stats.memoryHits++;return Promise.resolve(cache.get(key));}
        if(inflight.has(key)){if(kind==='tile')stats.inflightJoins++;return inflight.get(key);}
        stats.networkFetches++;if(kind==='prefetch')stats.prefetchFetches++;
        const promise=fetch(upstream(key),{cache:'no-store'}).then(async response=>{
            if(!response.ok)throw new Error(`Tile request failed: ${response.status}`);
            const data=await response.arrayBuffer();cache.set(key,data);stats.bytes+=data.byteLength;return data;
        }).finally(()=>inflight.delete(key));
        inflight.set(key,promise);return promise;
    };
    maplibregl.addProtocol('roadmem',async params=>{
        const key=new URL(params.url).pathname;
        return {data:(await get(key,'tile')).slice(0)};
    });
    return {
        prefetch:(key)=>get(key,'prefetch'),
        get stats(){return {...stats,cachedTiles:cache.size,inflightTiles:inflight.size};},
        dispose(){maplibregl.removeProtocol('roadmem');cache.clear();inflight.clear();}
    };
}
