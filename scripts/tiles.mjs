import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {gzipSync} from 'node:zlib';
import geojsonvt from '@maplibre/geojson-vt';
import {fromGeojsonVt} from '@maplibre/vt-pbf';
import {VectorTile} from '@mapbox/vector-tile';
import Pbf from 'pbf';
import {join} from 'node:path';
import {roadLod} from './road-lod.mjs';

const generated = path => join(process.env.SHANGHAI_GENERATED ?? 'generated',path);
const strategy=process.env.SHANGHAI_TILE_STRATEGY??'base';
if(!['base','filter','simplify','combined','grouped','grouped-width','grouped-filter','ordered','styled-ordered'].includes(strategy))
    throw new Error('Unknown tile strategy');
const grouped=strategy.startsWith('grouped');
const output=path=>strategy==='base'?generated(path):generated('variants/'+strategy+'/'+path);
const readJSON = path => JSON.parse(readFileSync(path));
const settings = readJSON(process.env.SHANGHAI_TILING ?? 'web/tiling.json');
const {minzoom, maxzoom, extent, buffer, tolerance, layer} = settings;
const roads = readFileSync(generated('roads.geojson'));
const started = performance.now();
const input=JSON.parse(roads);
const indexFor=features=>geojsonvt({type:'FeatureCollection',features},{
    maxZoom: maxzoom, extent, buffer: buffer * extent / 512, tolerance
});
const index=indexFor(input.features);
const filter=['filter','combined','grouped-filter'].includes(strategy);
const simplify=['simplify','combined'].includes(strategy);
const styleGroups=readJSON(process.env.SHANGHAI_STYLE??'web/roads.json');
const minStyle=new Map(styleGroups.flatMap(group=>Object.keys(group.widths).map(key=>[key,group.minzoom])));
const groupForHighway=new Map(styleGroups.flatMap(group=>Object.keys(group.widths).map(key=>[key,group.id])));
const widthForHighway=new Map(styleGroups.flatMap(group=>Object.entries(group.widths)));
const rankForHighway=new Map(styleGroups.flatMap((group,index)=>Object.keys(group.widths).map(key=>[key,index])));
const styleForHighway=new Map(styleGroups.flatMap((group,index)=>Object.entries(group.widths).map(([key,width])=>[key,{width,color:group.color,rank:index}])));
const lod=simplify?roadLod(input,new Set(readJSON(generated('protected-roads.json')))):null;
const [west, south, east, north] = readJSON(generated('roads-meta.json')).road_bbox;
const gzip = data => gzipSync(data, {level: 6});
const compressedRoads = gzip(roads);
if(strategy==='base')writeFileSync(output('roads.geojson.gz'), compressedRoads);
const tileHash = createHash('sha256');
const byZoom = {};
const manifest = [];
const lonTile = (lon, size) => Math.floor((lon + 180) / 360 * size);
const latTile = (lat, size) => Math.floor((1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * size);
const expected = new Map(input.features.map(feature => [feature.id, feature.properties.highway]));
for (let z = minzoom; z <= maxzoom; z++) {
    const size = 2 ** z;
    let source=input.features;
    // The lower source ends at view zoom 10. The upper source retains all classes for parent fallback.
    if(filter&&z<10)source=source.filter(f=>minStyle.get(f.properties.highway)<10);
    const error=z<10?.25:z<12?.15:0;
    const detail=lod&&error?lod(source,z,error):null;
    const current=source===input.features&&!detail?index:indexFor(detail?.features??source);
    const allowed=new Set(source.map(f=>f.id));
    const stats = byZoom[z] = {tiles: 0, bytes: 0, gzipBytes: 0, uniqueRoadIds: 0,vertices:0,
        ...(detail&&{simplification:detail.stats})};
    const seen = new Set();
    for (let x = lonTile(west, size) - 1; x <= lonTile(east, size) + 1; x++) {
        for (let y = latTile(north, size) - 1; y <= latTile(south, size) + 1; y++) {
            let tile = current.getTile(z, x, y);
            if (!tile?.features.length) continue;
            if(strategy==='ordered'||strategy==='styled-ordered')tile={...tile,features:tile.features.slice().sort((a,b)=>(rankForHighway.get(a.tags.highway)??styleGroups.length)-
                (rankForHighway.get(b.tags.highway)??styleGroups.length))};
            if(strategy==='styled-ordered')tile={...tile,features:tile.features.map(feature=>{const style=styleForHighway.get(feature.tags.highway);
                return {...feature,tags:{...feature.tags,road_width:style?.width??0,road_color:style?.color??styleGroups[0].color}}})};
            const encodedTiles=grouped?Object.fromEntries(styleGroups.map(group=>[group.id,{
                ...tile,features:tile.features.filter(feature=>groupForHighway.get(feature.tags.highway)===group.id)
                    .map(feature=>strategy==='grouped-width'?{...feature,tags:{...feature.tags,
                        base_width:widthForHighway.get(feature.tags.highway)}}:feature)
            }]).filter(([,groupTile])=>groupTile.features.length)):{[layer]:tile};
            const data=fromGeojsonVt(encodedTiles,{extent,version:2});
            const decodedTile=new VectorTile(new Pbf(data));
            let decodedCount=0;
            for(const [sourceLayer,groupTile] of Object.entries(encodedTiles)){
                const decoded=decodedTile.layers[sourceLayer];
                if(!decoded||decoded.length!==groupTile.features.length)throw new Error('Tile feature count mismatch');
                decodedCount+=decoded.length;
                for(let i=0;i<decoded.length;i++){
                    const feature=decoded.feature(i);
                    if(!allowed.has(feature.id)||expected.get(feature.id)!==feature.properties.highway||
                        (grouped&&groupForHighway.get(feature.properties.highway)!==sourceLayer)||
                        (strategy==='grouped-width'&&feature.properties.base_width!==widthForHighway.get(feature.properties.highway)))
                        throw new Error(`Road ID, category, or source layer mismatch: ${feature.id}`);
                    seen.add(feature.id);
                    stats.vertices+=feature.loadGeometry().reduce((sum,line)=>sum+line.length,0);
                }
            }
            if(decodedCount!==tile.features.length)throw new Error('Grouped tile road count mismatch');
            const directory = output(`tiles/${z}/${x}`);
            const key = `${z}/${x}/${y}.pbf`;
            mkdirSync(directory, {recursive: true});
            const compressed = gzip(data);
            writeFileSync(output(`tiles/${key}.gz`), compressed);
            manifest.push(key);
            tileHash.update(key + '\n').update(data);
            stats.tiles++;
            stats.bytes += data.length;
            stats.gzipBytes += compressed.length;
        }
    }
    stats.uniqueRoadIds = seen.size;
}
if (byZoom[maxzoom].uniqueRoadIds !== expected.size) throw new Error('Missing roads at max zoom');
writeFileSync(output('tiles-manifest.json'), JSON.stringify(manifest));
if(strategy==='base')writeFileSync(output('empty.pbf.gz'), gzip(Buffer.alloc(0)));
const result = {settings, byZoom, strategy,geojsonGzipBytes: compressedRoads.length,
    tileSetSha256: tileHash.digest('hex'), seconds: (performance.now() - started) / 1000};
writeFileSync(output('tiles-meta.json'), JSON.stringify(result, null, 2));
console.log(result);
