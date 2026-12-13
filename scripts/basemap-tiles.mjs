import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {gzipSync} from 'node:zlib';
import geojsonvt from '@maplibre/geojson-vt';
import {fromGeojsonVt} from '@maplibre/vt-pbf';
import {VectorTile} from '@mapbox/vector-tile';
import Pbf from 'pbf';

const directory = (process.env.SHANGHAI_GENERATED ?? 'generated')+'/basemap';
const metadata = JSON.parse(readFileSync(directory+'/reference-meta.json'));
const font = JSON.parse(readFileSync('data/fonts/manifest.json'));
const hash = data => createHash('sha256').update(data).digest('hex');
for (const [file,expected] of Object.entries(font.sha256)) {
    if (hash(readFileSync('data/fonts/'+file)) !== expected) throw new Error('Font checksum mismatch: '+file);
}
const raw = readFileSync(directory+'/reference.geojson');
if (hash(raw) !== metadata.sha256) throw new Error('Basemap GeoJSON checksum mismatch');
const started = performance.now();
const geojson = JSON.parse(raw);
const settings = {minzoom:8,maxzoom:14,extent:8192,buffer:256,tolerance:2,layer:'reference'};
const {minzoom,maxzoom,extent,buffer,tolerance,layer} = settings;
const index = geojsonvt(geojson,{maxZoom:maxzoom,extent,buffer,tolerance});
const bbox = [180,90,-180,-90];
function extend(coords) {
    if (Number.isFinite(coords[0])) {
        const [x,y] = coords;
        bbox[0] = Math.min(bbox[0],x); bbox[1] = Math.min(bbox[1],y);
        bbox[2] = Math.max(bbox[2],x); bbox[3] = Math.max(bbox[3],y);
    } else for (const part of coords) extend(part);
}
for (const f of geojson.features) extend(f.geometry.coordinates);
const [west,south,east,north] = bbox;
const xAt = (x,size) => Math.floor((x+180)/360*size);
const yAt = (y,size) => Math.floor((1-Math.asinh(Math.tan(y*Math.PI/180))/Math.PI)/2*size);
const manifest = [];
const digest = createHash('sha256');
const byZoom = {};
const original = new Set(geojson.features.map(f => f.properties.kind+':'+f.properties.osm));
for (let z=minzoom; z<=maxzoom; z++) {
    const size = 2**z;
    const seen = new Set();
    const stats = byZoom[z] = {tiles:0,gzipBytes:0,unique:0};
    for (let x=xAt(west,size)-1; x<=xAt(east,size)+1; x++) {
        for (let y=yAt(north,size)-1; y<=yAt(south,size)+1; y++) {
            const tile = index.getTile(z,x,y);
            if (!tile?.features.length) continue;
            const data = fromGeojsonVt({[layer]:tile},{extent,version:2});
            const decoded = new VectorTile(new Pbf(data)).layers[layer];
            for(let i=0;i<decoded.length;i++) {
                const {properties:p} = decoded.feature(i);
                const key = p.kind+':'+p.osm;
                if (!original.has(key)) throw new Error('Unexpected basemap ID: '+key);
                seen.add(key);
            }
            const key = `${z}/${x}/${y}.pbf`;
            const zipped = gzipSync(data,{level:6});
            mkdirSync(`${directory}/tiles/${z}/${x}`,{recursive:true});
            writeFileSync(`${directory}/tiles/${key}.gz`,zipped);
            digest.update(key+'\n').update(data);
            manifest.push(key);
            stats.tiles++;
            stats.gzipBytes += zipped.length;
        }
    }
    stats.unique = seen.size;
}
const report = {settings,bbox,byZoom,inputSha256:metadata.sha256,sourceSha256:metadata.source.sha256,
    tilesSha256:digest.digest('hex'),font,seconds:(performance.now()-started)/1000};
writeFileSync(directory+'/manifest.json',JSON.stringify(manifest));
writeFileSync(directory+'/tile-meta.json',JSON.stringify(report,null,2));
console.log(report);
