import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import {VectorTile} from '@mapbox/vector-tile';
import Pbf from 'pbf';

const [output]=process.argv.slice(2);
const root=process.env.SHANGHAI_GENERATED??'generated';
const read=path=>JSON.parse(readFileSync(path));
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const lowerClasses=new Set(read('web/roads.json').filter(g=>g.minzoom<10).flatMap(g=>Object.keys(g.widths)));
const protectedWays=new Set(read(root+'/protected-roads.json'));
const baseManifest=read(root+'/tiles-manifest.json');
const baseHashes=new Map();
const originalLower=new Map();
const scenarios={};
function crosses(border,a,b) {
    return Math.min(a,b)<border&&Math.max(a,b)>=border;
}
function collectEdges(feature,extent,edges,geometry){
    for(const line of geometry){
        for(let i=1;i<line.length;i++){
            for(const [index,[along,across,border]] of [
                ['x','y',0],['x','y',extent],['y','x',0],['y','x',extent]].entries()){
                const a=line[i-1],b=line[i];
                if(!crosses(border,a[along],b[along]))continue;
                const coordinate=a[across]+(b[across]-a[across])*(border-a[along])/(b[along]-a[along]);
                if(coordinate<=2||coordinate>=extent-2)continue;
                const positions=edges[index].get(feature.id)??[];
                positions.push(coordinate);
                edges[index].set(feature.id,positions);
            }
        }
    }
}
for(const key of ['base','filter','simplify','combined']){
    const directory=key==='base'?root:root+'/variants/'+key;
    const manifest=read(directory+'/tiles-manifest.json');
    const meta=read(directory+'/tiles-meta.json');
    const levels={};
    const failures=[];
    const edgeTiles=new Map();
    const upper=manifest.filter(k=>Number(k.split('/')[0])>=12);
    if(upper.join()!==baseManifest.filter(k=>Number(k.split('/')[0])>=12).join())failures.push('Upper manifest differs');
    for(const file of manifest){
        const [z,x,y]=file.split('/').map(s=>parseInt(s,10));
        const compressed=readFileSync(directory+'/tiles/'+file+'.gz');
        const stat=levels[z]??={gzipBytes:0,vertices:0,tiles:0,upperExact:0,edgeMatches:0,edgeMismatches:0,
            protectedFeaturesCompared:0,filteredFeaturesCompared:0,highways:{}};
        stat.tiles++;
        stat.gzipBytes+=compressed.length;
        if(z>=10){
            const digest=sha(compressed);
            if(key==='base')baseHashes.set(file,digest);
            if(z>=12||key==='filter'){
                if(digest===baseHashes.get(file))stat.upperExact++;
                else failures.push(file+': compressed bytes differ');
            }
        }
        const layer=new VectorTile(new Pbf(gunzipSync(compressed))).layers.roads;
        const edges=Array.from({length:4},()=>new Map());
        const lower=new Map();
        for(let i=0;i<layer.length;i++){
            const feature=layer.feature(i);
            const highway=feature.properties.highway;
            stat.highways[highway]=(stat.highways[highway]??0)+1;
            if(z<10&&['filter','combined'].includes(key)&&!lowerClasses.has(highway))failures.push(file+': '+highway);
            const geometry=feature.loadGeometry();
            stat.vertices+=geometry.reduce((sum,line)=>sum+line.length,0);
            if(z<12){
                collectEdges(feature,layer.extent,edges,geometry);
                const filterCheck=z<10&&lowerClasses.has(highway)&&(key==='base'||key==='filter');
                if(filterCheck||protectedWays.has(feature.id)){
                    const signature=JSON.stringify(geometry);
                    lower.set(feature.id,signature);
                    if(key!=='base'){
                        if(filterCheck)stat.filteredFeaturesCompared++;
                        if(protectedWays.has(feature.id))stat.protectedFeaturesCompared++;
                        if(originalLower.get(file)?.get(feature.id)!==signature)failures.push(file+': geometry '+feature.id);
                    }
                }
            }
        }
        if(key==='base'&&z<12)originalLower.set(file,lower);
        if(z<12)edgeTiles.set([z,x,y].join('/'),{z,x,y,edges});
    }
    for(const {z,x,y,edges} of edgeTiles.values()){
        for(const [other,side,adjacent] of [[edgeTiles.get([z,x+1,y].join('/')),1,0],
            [edgeTiles.get([z,x,y+1].join('/')),3,2]]){
            if(!other)continue;
            for(const [a,b] of [[edges[side],other.edges[adjacent]],[other.edges[adjacent],edges[side]]]){
                for(const [id,positions] of a){
                    for(const pos of positions){
                        if((b.get(id)??[]).some(v=>Math.abs(v-pos)<=2))levels[z].edgeMatches++;
                        else levels[z].edgeMismatches++;
                    }
                }
            }
        }
    }
    scenarios[key]={meta,levels,failures};
}
writeFileSync(output,JSON.stringify({
    inputs:{pbf:sha(readFileSync('data/shanghai-260101.osm.pbf')),geojson:sha(readFileSync(root+'/roads.geojson')),
        sharedBasemap:read(root+'/basemap/tile-meta.json'),sharedFont:sha(readFileSync('data/fonts/NotoSansSC.ttf'))},
    seamMethod:'Both sides of adjacent canonical low-zoom edges, by road ID, nearest crossing within 2 of 8192 units; exclude crossings within 2 units of corners.',
    scenarios
},null,2));
if(Object.values(scenarios).some(s=>s.failures.length))process.exitCode=1;
