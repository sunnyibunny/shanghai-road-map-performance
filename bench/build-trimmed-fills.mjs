import {VectorTile,classifyRings} from '@mapbox/vector-tile';
import {fromGeojsonVt} from '@maplibre/vt-pbf';
import Pbf from 'pbf';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {gunzipSync,gzipSync} from 'node:zlib';

const [dir,mode='audit']=process.argv.slice(2);
if(!dir||!['audit','build'].includes(mode))throw new Error('Usage: node bench/build-trimmed-fills.mjs results-directory audit|build');
const build=mode==='build';
const generated=process.env.SHANGHAI_GENERATED??'generated';
const source=generated+'/basemap';
const output=generated+'/experimental-trim';
const {settings,tilesSha256}=JSON.parse(readFileSync(source+'/tile-meta.json'));
const {extent}=settings;
const setback=32; // Two tile CSS pixels, before viewport scaling.
const tasks=JSON.parse(readFileSync('bench/task-scenes.json'));
const tiles={};
const keys={};
const select=p=>p.kind==='water'||p.kind==='green'||(p.kind==='admin'&&p.level===6);
const hash=createHash('sha256');
for(const [route,z] of [['dense',13],['central',14]]){
    const n=2**z;
    const centers=tasks.routes[route].slice(route==='central'?1:0).map(key=>tasks.views[key].center);
    const xs=centers.map(([lng])=>(lng+180)/360*n);
    const ys=centers.map(([,lat])=>(1-Math.asinh(Math.tan(lat*Math.PI/180))/Math.PI)/2*n);
    keys[route]=[];
    for(let x=Math.floor(Math.min(...xs))-3;x<=Math.floor(Math.max(...xs))+3;x++){
        for(let y=Math.floor(Math.min(...ys))-3;y<=Math.floor(Math.max(...ys))+3;y++){
            const key=z+'/'+x+'/'+y+'.pbf';
            const path=source+'/tiles/'+key+'.gz';
            if(!existsSync(path))continue;
            const raw=gunzipSync(readFileSync(path));
            const layer=new VectorTile(new Pbf(raw)).layers.reference;
            if(layer.extent!==extent)throw new Error('MVT extent mismatch: '+key);
            tiles[key]=[];
            keys[route].push(key);
            for(let i=0;i<layer.length;i++){
                const feature=layer.feature(i);
                if(feature.type!==3||!select(feature.properties))continue;
                const polygons=classifyRings(feature.loadGeometry()).map(poly=>poly.map(ring=>ring.map(({x,y})=>[x,y])));
                tiles[key].push({kind:feature.properties.kind,polygons});
            }
        }
    }
}
const python=process.env.SHANGHAI_PYTHON??'.venv/Scripts/python.exe';
const clipped=spawnSync(python,['bench/clip-fill-polygons.py'],{
    input:JSON.stringify({tiles,extent,setback,build}),encoding:'utf8',maxBuffer:64*1024*1024
});
if(clipped.status!==0)throw new Error(clipped.error?.message??clipped.stderr);
const results=JSON.parse(clipped.stdout);
const routes={};
for(const [route,list] of Object.entries(keys)){
    const totals=Object.fromEntries(['admin','water'].map(kind=>{
        const records=list.map(key=>results[key].stats[kind]);
        const totals=Object.fromEntries(Object.keys(records[0]).map(field=>
            [field,records.reduce((sum,stats)=>sum+stats[field],0)]));
        return [kind,{...totals,overlapPct:100*totals.rawOverlap/totals.coreArea,
            removedPct:100*totals.removedArea/totals.coreArea}];
    }));
    routes[route]={tiles:list.length,totals};
}
const byTile={};
for(const [key,{stats,candidate}] of Object.entries(results)){
    byTile[key]=stats;
    if(!build)continue;
    const [z,x]=key.split('/');
    const original=readFileSync(source+'/tiles/'+key+'.gz');
    const geometry=candidate.map(f=>({type:3,tags:{kind:f.kind},geometry:f.polygons.flat()}));
    const extra=fromGeojsonVt({trimmed:{features:geometry}},{extent,version:2});
    const combined=Buffer.concat([gunzipSync(original),extra]);
    const parsed=new VectorTile(new Pbf(combined));
    if(!parsed.layers.reference||parsed.layers.trimmed?.length!==geometry.length)
        throw new Error('Could not append trimmed layer: '+key);
    const zipped=gzipSync(combined);
    mkdirSync(output+'/tiles/'+z+'/'+x,{recursive:true});
    writeFileSync(output+'/tiles/'+key+'.gz',zipped);
    hash.update(key+'\n').update(combined);
    byTile[key].bytes={original:original.length,combined:zipped.length};
}
mkdirSync(dir,{recursive:true});
const report={mode,extent,setback,sourceTilesSha256:tilesSha256,routes,byTile,
    ...(build&&{trimmedTilesSha256:hash.digest('hex')})};
writeFileSync(dir+'/'+mode+'.json',JSON.stringify(report,null,2));
console.log(JSON.stringify(routes,null,2));
