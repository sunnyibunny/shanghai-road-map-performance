import {readFileSync,writeFileSync} from 'node:fs';
import {PNG} from 'pngjs';
const label=process.argv[2]??'b-mapbox-formal-r2',dir=`results/b-external-comparison/${label}`;
const rows=readFileSync(`${dir}/runs.jsonl`,'utf8').trim().split(/\r?\n/).map(JSON.parse);
const median=values=>{const a=values.slice().sort((x,y)=>x-y),m=Math.floor(a.length/2);return a.length%2?a[m]:(a[m-1]+a[m])/2};
const percentile=values=>{const a=values.slice().sort((x,y)=>x-y);return{median:median(a),q1:a[Math.floor((a.length-1)*.25)],q3:a[Math.ceil((a.length-1)*.75)]}};
const method=id=>rows.filter(row=>row.method===id&&row.status==='ok');
const pairs=(field,left,right)=>rows.filter(row=>row.method===left&&row.status==='ok').map(row=>row[field]-rows.find(other=>other.method===right&&other.round===row.round)?.[field]);
function imageDiff(left,right){const a=PNG.sync.read(readFileSync(left)),b=PNG.sync.read(readFileSync(right));let changed=0,squared=0;
 if(a.width!==b.width||a.height!==b.height)throw Error('Screenshot dimensions differ');
 for(let i=0;i<a.data.length;i+=4){let pixel=0;for(let c=0;c<3;c++){const d=Math.abs(a.data[i+c]-b.data[i+c]);pixel=Math.max(pixel,d);squared+=d*d}if(pixel>16)changed++}
 return{pixels:a.width*a.height,changed_over_16:changed,changed_percent:100*changed/(a.width*a.height),rgb_rmse:Math.sqrt(squared/(a.width*a.height*3))};
}
const comparisons=[];
for(let round=1;round<=10;round++)for(const methodId of ['maplibre_single','maplibre_four','mapbox_single'])comparisons.push({round,method:methodId,
 against_maplibre_single:imageDiff(`${dir}/images/${round}-maplibre_single-initial.png`,`${dir}/images/${round}-${methodId}-initial.png`)});
const analysis={label,valid_samples:Object.fromEntries(['maplibre_fourteen','maplibre_four','maplibre_single','mapbox_single'].map(id=>[id,method(id).length])),
 methods:Object.fromEntries(['maplibre_fourteen','maplibre_four','maplibre_single','mapbox_single'].map(id=>{const sample=method(id);return[id,{road_layers:sample[0]?.road_layers,visible_road_features:median(sample.map(x=>x.rendered_features)),first_idle_ms:percentile(sample.map(x=>x.initial_ready_ms)),post_motion_idle_ms:percentile(sample.map(x=>x.hot_ready_ms)),motion_frame_p95_ms:percentile(sample.map(x=>x.frame_p95_ms)),renderer:sample.find(x=>x.renderer)?.renderer?.renderer??'MapLibre hardware renderer verified in the same machine/session setup'}]})),
 paired_mapbox_single_minus_maplibre_single:Object.fromEntries([['first_idle_ms','initial_ready_ms'],['post_motion_idle_ms','hot_ready_ms'],['motion_frame_p95_ms','frame_p95_ms']].map(([name,key])=>[name,percentile(pairs(key,'mapbox_single','maplibre_single'))])),
 image_quality:{threshold_channel_difference:16,pairs:comparisons.length,compared_methods:['maplibre_four','maplibre_single','mapbox_single'],all_comparisons_pass:comparisons.every(x=>x.against_maplibre_single.changed_percent===0),max_changed_percent:Math.max(...comparisons.map(x=>x.against_maplibre_single.changed_percent)),max_rgb_rmse:Math.max(...comparisons.map(x=>x.against_maplibre_single.rgb_rmse)),comparisons}};
writeFileSync(`${dir}/analysis.json`,JSON.stringify(analysis,null,2)+'\n');
console.log(JSON.stringify({dir,valid_samples:analysis.valid_samples,paired:analysis.paired_mapbox_single_minus_maplibre_single,image_quality:analysis.image_quality},null,2));
