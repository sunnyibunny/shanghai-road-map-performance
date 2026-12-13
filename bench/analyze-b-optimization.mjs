import {readFileSync,writeFileSync} from 'node:fs';
import {PNG} from 'pngjs';
const label=process.argv[2]??'b-ordered-formal-r1',dir=`results/b-external-comparison/${label}`;
const rows=readFileSync(`${dir}/runs.jsonl`,'utf8').trim().split(/\r?\n/).map(JSON.parse);
const median=a=>{a=a.slice().sort((x,y)=>x-y);const m=Math.floor(a.length/2);return a.length%2?a[m]:(a[m-1]+a[m])/2};
const distribution=a=>{const s=a.slice().sort((x,y)=>x-y);return{median:median(s),q1:s[Math.floor((s.length-1)*.25)],q3:s[Math.ceil((s.length-1)*.75)]}};
const sample=id=>rows.filter(x=>x.method===id&&x.status==='ok');
const paired=(field,left,right)=>sample(left).map(x=>x[field]-rows.find(y=>y.method===right&&y.round===x.round)?.[field]);
function imageDiff(aPath,bPath){const a=PNG.sync.read(readFileSync(aPath)),b=PNG.sync.read(readFileSync(bPath));let changed=0,sq=0;
 if(a.width!==b.width||a.height!==b.height)throw Error('Screenshot dimensions differ');
 for(let i=0;i<a.data.length;i+=4){let max=0;for(let c=0;c<3;c++){const d=Math.abs(a.data[i+c]-b.data[i+c]);max=Math.max(max,d);sq+=d*d}if(max>16)changed++}
 return{changed_over_16_percent:100*changed/(a.width*a.height),rgb_rmse:Math.sqrt(sq/(a.width*a.height*3))};
}
const methods=[...new Set(rows.map(x=>x.method))].filter(x=>x!=='mapbox_single');
const quality=[];
for(const method of [...methods,'mapbox_single'])for(let round=1;round<=10;round++)quality.push({round,method,
 diffFromMapLibreSingle:imageDiff(`${dir}/images/${round}-maplibre_single-initial.png`,`${dir}/images/${round}-${method}-initial.png`)});
const summary={label,valid_samples:Object.fromEntries([...methods,'mapbox_single'].map(id=>[id,sample(id).length])),
 methods:Object.fromEntries([...methods,'mapbox_single'].map(id=>{const s=sample(id);return[id,{road_layers:s[0]?.road_layers,median_first_idle_ms:distribution(s.map(x=>x.initial_ready_ms)),
 median_post_motion_idle_ms:distribution(s.map(x=>x.hot_ready_ms),),median_frame_p95_ms:distribution(s.map(x=>x.frame_p95_ms)),
 median_road_tile_bytes:median(s.map(x=>x.network.reduce((n,r)=>n+(r.payloadBytes??0),0))),tile_request_count:median(s.map(x=>x.network.length))}]})),
 paired_differences:Object.fromEntries(['maplibre_ordered',...methods.filter(x=>x==='maplibre_attrs'),'mapbox_single'].filter(id=>sample(id).length).map(id=>[`${id}_minus_maplibre_single`,{
 first_idle_ms:distribution(paired('initial_ready_ms',id,'maplibre_single')),frame_p95_ms:distribution(paired('frame_p95_ms',id,'maplibre_single'))}])),
 image_quality:{threshold:16,all_pass:quality.every(x=>x.diffFromMapLibreSingle.changed_over_16_percent===0),max_changed_over_16_percent:Math.max(...quality.map(x=>x.diffFromMapLibreSingle.changed_over_16_percent)),max_rgb_rmse:Math.max(...quality.map(x=>x.diffFromMapLibreSingle.rgb_rmse)),comparisons:quality}};
writeFileSync(`${dir}/analysis.json`,JSON.stringify(summary,null,2)+'\n');
console.log(JSON.stringify({dir,valid_samples:summary.valid_samples,methods:summary.methods,paired:summary.paired_differences,image_quality:{all_pass:summary.image_quality.all_pass,max_rgb_rmse:summary.image_quality.max_rgb_rmse}},null,2));
