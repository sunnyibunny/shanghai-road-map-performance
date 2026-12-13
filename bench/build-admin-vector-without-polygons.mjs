import {createHash} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {gunzipSync,gzipSync} from 'node:zlib';
import {VectorTile} from '@mapbox/vector-tile';
import {fromVectorTileJs} from '@maplibre/vt-pbf';
import Pbf from 'pbf';

const rasterManifest=JSON.parse(readFileSync('generated/experimental-admin-raster-compact/manifest.json','utf8'));
const output='generated/experimental-admin-vector';
const files={},counts={dense:{sourceFeatures:0,keptFeatures:0,sourceBytes:0,outputBytes:0},
    central:{sourceFeatures:0,keptFeatures:0,sourceBytes:0,outputBytes:0}};
for(const key of Object.keys(rasterManifest.files)){
    const [route,...parts]=key.split('/');
    const tilePath=parts.join('/').replace(/\.png$/,'.pbf.gz');
    const compressed=readFileSync('generated/basemap/tiles/'+tilePath);
    const source=new VectorTile(new Pbf(gunzipSync(compressed))).layers.reference;
    const kept=[];
    for(let i=0;i<source.length;i++){
        const feature=source.feature(i);
        counts[route].sourceFeatures++;
        if(feature.properties.kind==='admin')continue;
        kept.push(feature);
    }
    counts[route].keptFeatures+=kept.length;
    const layer={name:source.name,version:source.version,extent:source.extent,length:kept.length,
        feature:index=>kept[index]};
    const data=Buffer.from(fromVectorTileJs({layers:{reference:layer}}));
    const zipped=gzipSync(data,{level:6}),dest=output+'/'+route+'/'+tilePath;
    mkdirSync(dest.slice(0,dest.lastIndexOf('/')),{recursive:true});writeFileSync(dest,zipped);
    counts[route].sourceBytes+=compressed.length;counts[route].outputBytes+=zipped.length;
    const verify=new VectorTile(new Pbf(gunzipSync(zipped))).layers.reference;
    for(let i=0;i<verify.length;i++)if(verify.feature(i).properties.kind==='admin')
        throw new Error('Admin polygon remained in filtered tile '+key);
    files[key.replace(/\.png$/,'.pbf.gz')]={sourceBytes:compressed.length,bytes:zipped.length,
        sha256:createHash('sha256').update(zipped).digest('hex'),features:verify.length};
}
writeFileSync(output+'/manifest.json',JSON.stringify({source:'generated/basemap/tiles',
    rasterManifestSha256:createHash('sha256').update(readFileSync(
        'generated/experimental-admin-raster-compact/manifest.json')).digest('hex'),
    removedProperty:'kind=admin',routes:counts,files},null,2)+'\n');
console.log(JSON.stringify({tiles:Object.keys(files).length,routes:counts},null,2));
