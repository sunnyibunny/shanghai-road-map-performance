const probes=[
    ["const vectorTile = params.encoding !== 'mlt'\n                    ? new VectorTile(new Pbf(response.data))\n                    : new MLTVectorTile(response.data);",
        `const decodeStart = performance.now();
                const vectorTile = params.encoding !== 'mlt'
                    ? new VectorTile(new Pbf(response.data))
                    : new MLTVectorTile(response.data);
                if (params.source === 'roads') performance.measure('l8:decode:' + params.tileID.canonical.z + '/' +
                    params.tileID.canonical.x + '/' + params.tileID.canonical.y, {start:decodeStart,end:performance.now()});`],
    ['result = extend({ rawTileData: rawData.slice(0), encoding: params.encoding }, result, cacheControl, resourceTiming);',
        `if (params.source === 'roads') {
                    const {z,x,y} = params.tileID.canonical;
                    performance.mark('l8:result-ready:' + z + '/' + x + '/' + y);
                }
                result = extend({ rawTileData: rawData.slice(0), encoding: params.encoding }, result, cacheControl, resourceTiming);`],
    ['const result = yield parsePromise;\n        abortController.signal.throwIfAborted();',
        `const result = yield parsePromise;
        if (new URL(requestParameters.url).pathname === '/data/roads.geojson') performance.mark('l8:json-ready');
        abortController.signal.throwIfAborted();`],
    ['this._geoJSONIndex = this._createGeoJSONIndex(data, params);',
        `const indexStart = performance.now();
                this._geoJSONIndex = this._createGeoJSONIndex(data, params);
                if (params.source === 'roads') performance.measure('l8:index', {start:indexStart,end:performance.now()});`],
    ['const geoJSONTile = this._geoJSONIndex.getTile(z, x, y);',
        `const tileStart = performance.now();
        const geoJSONTile = this._geoJSONIndex.getTile(z, x, y);
        if (params.source === 'roads') performance.measure('l8:get-tile:' + z + '/' + x + '/' + y,
            {start:tileStart,end:performance.now()});`],
    ['const layerFamilies = layerIndex.familiesBySource[this.source];',
        `const layerFamilies = layerIndex.familiesBySource[this.source];
            const bucketStart = performance.now();`],
    ['// options.glyphDependencies looks like:',
        `if (this.source === 'roads') {
                const {z,x,y} = this.tileID.canonical;
                performance.measure('l8:buckets:' + z + '/' + x + '/' + y, {start:bucketStart,end:performance.now()});
            }
            // options.glyphDependencies looks like:`]
];

export function instrumentL8Worker(source){
    for(const [old,replacement] of probes){
        if(source.indexOf(old)<0||source.indexOf(old)!==source.lastIndexOf(old))
            throw new Error('MapLibre instrumentation anchor changed: '+old);
        source=source.replace(old,replacement);
    }
    return "performance.setResourceTimingBufferSize(4096);\n"+source;
}
