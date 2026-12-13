import {readFileSync,existsSync,writeFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import {featureFilter} from '@maplibre/maplibre-gl-style-spec';
import {VectorTile} from '@mapbox/vector-tile';
import Pbf from 'pbf';

const [dir]=process.argv.slice(2);
const json=path=>JSON.parse(readFileSync(path));
const generated=process.env.SHANGHAI_GENERATED??'generated';
const entries=[];
const input=[];
const zoom=13;
const [lon,lat]=json('bench/task-scenes.json').views['dense-start'].center;
const x=Math.floor((lon+180)/360*2**zoom);
const y=Math.floor((1-Math.asinh(Math.tan(lat*Math.PI/180))/Math.PI)/2*2**zoom);
for(let dx=-2;dx<=2;dx++)for(let dy=-2;dy<=2;dy++){
    const path=`${generated}/tiles/${zoom}/${x+dx}/${y+dy}.pbf.gz`;
    if(!existsSync(path))continue;
    const layer=new VectorTile(new Pbf(gunzipSync(readFileSync(path)))).layers.roads;
    entries.push({path,count:layer.length});
    for(let i=0;i<layer.length;i++){
        const {id,type,properties}=layer.feature(i);
        input.push({id,type,properties});
    }
}
if(!input.length)throw new Error('No dense-view input data');
const expressions=['split','merged'].map(name=>json(dir+'/z3/match/'+name+'.json').layers.map(l=>l.filter));
const [base,match]=expressions.map(filters=>filters.map(filter=>featureFilter(filter).filter));
const global={zoom};
for(const feature of input){
    for(let i=0;i<base.length;i++)
        if(base[i](global,feature)!==match[i](global,feature))throw new Error('Decoded-feature classification differs');
}
function measure(engine,count){
    let hits=0;
    const started=performance.now();
    for(let i=0;i<count;i++)for(const filter of engine)for(const feature of input)hits+=Number(filter(global,feature));
    return {ms:performance.now()-started,hits};
}
for(let i=0;i<5;i++){measure(base,2);measure(match,2);}
const rows=[];
for(let round=1;round<=12;round++){
    const order=round%2?['base','match']:['match','base'];
    const results=Object.fromEntries(order.map(key=>[key,measure(key==='base'?base:match,12)]));
    if(results.base.hits!==results.match.hits)throw new Error('Benchmark hit counts differ');
    rows.push({round,order,...results,deltaMs:results.match.ms-results.base.ms});
}
writeFileSync(dir+'/expression-cost.json',JSON.stringify({node:process.version,
    packageVersion:json('node_modules/@maplibre/maplibre-gl-style-spec/package.json').version,
    input:entries,roads:input.length,evaluationsPerSample:input.length*base.length*12,rows},null,2));
