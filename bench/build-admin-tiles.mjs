import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {dirname} from 'node:path';
import {gzipSync,gunzipSync} from 'node:zlib';
import {VectorTile} from '@mapbox/vector-tile';
import {fromGeojsonVt} from '@maplibre/vt-pbf';
import Pbf from 'pbf';

const root=process.env.SHANGHAI_GENERATED??'generated';
const base=root+'/basemap';
const keys=JSON.parse(readFileSync(base+'/manifest.json'));
const sums={inputs:keys.length,outputs:0,features:0,sourceBytes:0,adminBytes:0};
for(const key of keys){
    const raw=readFileSync(base+'/tiles/'+key+'.gz');
    sums.sourceBytes+=raw.length;
    const layer=new VectorTile(new Pbf(gunzipSync(raw))).layers.reference;
    const features=[];
    for(let i=0;i<layer.length;i++){
        const feature=layer.feature(i);
        if(feature.type!==3||feature.properties.kind!=='admin'||feature.properties.level!==6)continue;
        features.push({type:3,id:feature.id,tags:{kind:'admin',level:6},
            geometry:feature.loadGeometry().map(ring=>ring.map(({x,y})=>[x,y]))});
    }
    const bytes=fromGeojsonVt({reference:{features}},{extent:layer.extent,version:layer.version});
    const output=root+'/experimental-admin/'+key+'.gz';
    const decoded=new VectorTile(new Pbf(bytes)).layers.reference;
    if((decoded?.length??0)!==features.length)throw new Error('Feature count mismatch '+key);
    for(const [i,feature] of features.entries()){
        const copy=decoded.feature(i);
        if(copy.id!==feature.id||JSON.stringify(copy.loadGeometry().map(ring=>ring.map(({x,y})=>[x,y])))
            !==JSON.stringify(feature.geometry))throw new Error('Geometry mismatch '+key);
    }
    const compressed=gzipSync(bytes);
    mkdirSync(dirname(output),{recursive:true});
    writeFileSync(output,compressed);
    sums.outputs++;
    sums.features+=features.length;
    sums.adminBytes+=compressed.length;
}
writeFileSync(root+'/experimental-admin/summary.json',JSON.stringify(sums,null,2)+'\n');
console.log(sums);
