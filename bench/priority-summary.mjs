import {existsSync,readFileSync,readdirSync,writeFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import {PNG} from 'pngjs';

const [root='results/next-priorities']=process.argv.slice(2);
function quantile(values,p=.5){
    const ordered=values.filter(Number.isFinite).sort((a,b)=>a-b);
    if(!ordered.length)return null;
    const index=(ordered.length-1)*p;
    return ordered[Math.floor(index)]*(1-index%1)+ordered[Math.ceil(index)]*(index%1);
}
const summary=values=>({n:values.filter(Number.isFinite).length,
    median:quantile(values),q1:quantile(values,.25),q3:quantile(values,.75)});
const sum=values=>values.reduce((total,value)=>total+value,0);
const count=(events,type)=>events.filter(event=>event.type===type).length;
const isTile=r=>r.category==='roads'||r.category==='background';
const equal=(left,right)=>JSON.stringify(left)===JSON.stringify(right);

function font(row){
    const [first,target]=row.stops;
    const final=row.stops.at(-1);
    const detail=target.fonts.find(entry=>new URL(entry.name).pathname==='/fonts/detail.woff2');
    const background=first.tileEvents.filter(event=>event.sourceId==='reference'&&
        event.type==='sourcedata'&&event.at<=first.at);
    const transfers=(row.workers??[]).flatMap(worker=>worker.entries.map(entry=>{
        const offset=worker.origin-first.origin;
        return {name:entry.name,start:entry.startTime+offset,end:entry.responseEnd+offset};
    }));
    const overlapping=new Set(transfers.filter(t=>t.end>Math.max(detail.startTime,target.motion.start)&&
        t.start<detail.responseEnd&&t.start<target.at).map(t=>t.name));
    return {firstMs:first.at,backgroundLastMs:Math.max(...background.map(event=>event.at)),
        overviewToMotionMs:target.motion.start-first.at,arrivalWaitMs:target.wait,
        taskMs:final.at,actionMs:final.at-target.motion.start,
        detailStartFromMotionMs:detail.startTime-target.motion.start,
        detailReadyFromArrivalMs:target.state.labelsComplete-target.motion.motionEnd,
        detailBytesBeforeMotion:detail.responseEnd<=target.motion.start?detail.encodedBodySize:0,
        observedTileOverlaps:transfers.length?overlapping.size:null};
}

function buckets(row){
    return (row.workers??[]).flatMap(w=>w.entries.map(e=>({...e,start:e.startTime+w.origin-row.stops[0].origin})));
}

function frames(row){
    const spans=buckets(row);
    const allFrames=[];
    for(const stop of row.stops){
        let end=stop.motion.start;
        for(const [i,ms] of stop.motion.frames.entries()){
            const start=end;
            end+=ms;
            if(!i)continue; // The first callback need not be a full frame interval.
            allFrames.push({ms,stop:stop.key,start,end,
                sourceReady:stop.tiles.filter(e=>e.type==='sourcedata'&&e.at>=start&&e.at<end).length,
                workerOverlap:spans.filter(e=>e.start<end&&e.start+e.duration>start).length,
                painterMs:sum(stop.painter.map(([a,b])=>Math.max(0,Math.min(b,end)-Math.max(a,start))))});
        }
    }
    const slow=allFrames.filter(frame=>frame.ms>16.7*1.25);
    const timely=allFrames.filter(frame=>frame.ms<=16.7*1.25);
    const duration=sequence=>row.stops.some(stop=>stop.painter.length)?
        quantile(sequence.map(f=>f.painterMs)):null;
    const withSource=sequence=>100*sequence.filter(f=>f.sourceReady).length/sequence.length;
    return {metrics:{p95Ms:quantile(allFrames.map(f=>f.ms),.95),
        slowPct:100*slow.length/allFrames.length,frameCount:allFrames.length,
        observedLoads:sum(row.stops.map(stop=>count(stop.tiles,'sourcedataloading'))),
        slowWithSourcePct:withSource(slow),timelyWithSourcePct:withSource(timely),
        slowPainterMs:duration(slow),timelyPainterMs:duration(timely),
        postMotionWaitMs:sum(row.stops.map(stop=>stop.at-stop.motion.motionEnd)),
        slowWithWorkerPct:row.workers?100*slow.filter(f=>f.workerOverlap).length/slow.length:null},
        slow};
}

function cache(row){
    const last=row.stops.at(-1);
    const inReturn=event=>event.requestStart>=last.origin+last.start&&event.requestStart<=last.origin+last.at;
    const served=row.requests.filter(event=>isTile(event)&&inReturn(event)&&event.status==='finished');
    const reparsed=buckets(row).filter(entry=>entry.start>=last.start&&entry.start<=last.at);
    return {arrivalMs:last.at-last.start,observedLoads:count(last.tiles,'sourcedataloading'),
        servedTiles:served.length,servedBytes:sum(served.map(event=>event.payloadBytes)),
        roadBucketPasses:reparsed.length,roadBucketMs:sum(reparsed.map(entry=>entry.duration)),
        checkpointHeapMiB:Math.max(...row.stops.map(stop=>stop.heap.usedSize))/1048576,
        peakCheckpointRetained:Math.max(...row.stops.map(stop=>sum(Object.values(stop.caches).map(source=>source.retained)))),
        roadsCacheLimit:last.caches.roads.max};
}

function compareImage(dir,reference,variant,suffix){
    const paths=[reference,variant].map(name=>dir+'/'+name+suffix+'.png');
    if(!paths.every(existsSync))return null;
    const [a,b]=paths.map(path=>PNG.sync.read(readFileSync(path)));
    if(a.width!==b.width||a.height!==b.height)throw new Error('Screenshot sizes differ');
    let strong=0,delta=0;
    const crop=a.width>2000?128:64;
    for(let i=crop*a.width*4;i<a.data.length;i+=4){
        const diff=Math.max(Math.abs(a.data[i]-b.data[i]),Math.abs(a.data[i+1]-b.data[i+1]),
            Math.abs(a.data[i+2]-b.data[i+2]));
        strong+=Number(diff>16);
        delta+=diff;
    }
    const pixels=(a.height-crop)*a.width;
    return {strongPct:100*strong/pixels,meanDelta:delta/pixels};
}

function traceEvidence(path,row,slow){
    if(!existsSync(path))return null;
    const {traceEvents}=JSON.parse(gunzipSync(readFileSync(path)));
    const threads=new Map(traceEvents.filter(e=>e.ph==='M'&&e.name==='thread_name')
        .map(e=>[e.pid+':'+e.tid,e.args.name]));
    const match=/DrawFrame|DroppedFrame|SubmitCompositorFrame|PipelineReporter|GPUTask|SwapBuffers|RunTask|Paint|UpdateLayoutTree/i;
    const results=[];
    for(const [index,stop] of row.stops.entries()){
        const mark=traceEvents.find(e=>e.name==='priority:'+(index+1)+':'+stop.key+':start'&&e.cat?.includes('user_timing'));
        if(!mark)continue;
        const offset=mark.ts-stop.start*1000;
        const windows=slow.filter(f=>f.stop===stop.key);
        const events=traceEvents.filter(e=>match.test(e.name)&&e.ts>=mark.ts&&e.ts<=offset+stop.at*1000);
        const reporters=events.filter(e=>e.name==='PipelineReporter'&&e.ph==='b'&&e.args?.frame_reporter)
            .map(e=>e.args.frame_reporter).filter(e=>e.frame_type!=='FORKED');
        const states={};
        for(const report of reporters)states[report.state]=(states[report.state]??0)+1;
        results.push({stop:stop.key,states,highLatency:reporters.filter(r=>r.has_high_latency).length,
            slow:windows.map(window=>{
            const selected=events.filter(e=>e.ts-window.end*1000-offset<=0&&
                e.ts+(e.dur??0)>=window.start*1000+offset);
            const counts={};
            for(const event of selected){
                const key=(threads.get(event.pid+':'+event.tid)??event.pid+':'+event.tid)+' / '+event.name;
                counts[key]=(counts[key]??0)+1;
            }
            return {...window,counts};
        })});
    }
    return results;
}

const output={};
for(const name of readdirSync(root)){
    const dir=root+'/'+name;
    if(existsSync(dir+'/gpu-diagnostic.json')){
        const rows=JSON.parse(readFileSync(dir+'/gpu-diagnostic.json'));
        const data=rows.filter(row=>row.passed).map(row=>{
            const draws=(row.drawCounts??[]).filter(event=>row.checkpoints.some(({motion})=>
                event.at>=motion.start&&event.at<=motion.motionEnd));
            const counts=draws.filter(event=>event.localNameByMode).map(event=>event.localNameByMode);
            return {round:row.round,variant:row.variant,phase:row.phase,
            gpuMs:quantile(row.stats.samples.map(sample=>sample.ms)),
            queries:row.stats.samples.length,
            segments:row.checkpoints.map(({motion})=>{
                const samples=row.stats.samples.filter(({at})=>at>=motion.start&&at<=motion.motionEnd);
                return {gpuMs:quantile(samples.map(sample=>sample.ms)),
                    gpuP95Ms:quantile(samples.map(sample=>sample.ms),.95),queries:samples.length};
            }),
            fillTriangles:quantile(row.checkpoints.filter(stop=>stop.fillTriangles)
                .map(stop=>sum(Object.values(stop.fillTriangles)))),
            draws:quantile(draws.map(event=>sum(Object.values(event.calls)))),
            ...(counts.length&&{localNameDraws:quantile(counts.map(count=>sum(Object.values(count)))),
                localNameModes:Object.fromEntries([0,1,2].map(mode=>[mode,quantile(counts.map(count=>count[mode]??0))]))})
            };
        });
        const compare=(row,control,variant=row.variant)=>{
            const base=data.find(ref=>ref.round===row.round&&ref.phase===row.phase&&ref.variant===control);
            if(!base)return [];
            return [{round:row.round,variant,gpuMs:row.gpuMs==null||base.gpuMs==null?null:row.gpuMs-base.gpuMs,
                fillTriangles:row.fillTriangles==null||base.fillTriangles==null?null:row.fillTriangles-base.fillTriangles,
                draws:row.draws==null||base.draws==null?null:row.draws-base.draws,
                segments:row.segments.map((segment,index)=>Object.fromEntries(['gpuMs','gpuP95Ms'].map(field=>{
                    const a=segment[field],b=base.segments[index]?.[field];
                    return [field,a==null||b==null?null:a-b];
                })))}];
        };
        const values=data.filter(row=>row.variant!=='base').flatMap(row=>compare(row,'base'));
        const shaderControl=data.filter(row=>row.variant==='halo-combined')
            .flatMap(row=>compare(row,'halo-two-pass','combined - two-pass'));
        const byPair=values.concat(shaderControl);
        const variants=[...new Set(byPair.map(row=>row.variant))];
        output[name]={data,values:byPair,gpuMs:summary(values.map(row=>row.gpuMs)),draws:summary(values.map(row=>row.draws)),
            byVariant:Object.fromEntries(variants.map(variant=>{
                const paired=byPair.filter(row=>row.variant===variant);
                return [variant,{gpuMs:summary(paired.map(row=>row.gpuMs)),draws:summary(paired.map(row=>row.draws)),
                    fillTriangles:summary(paired.map(row=>row.fillTriangles)),
                    segments:(paired[0]?.segments??[]).map((_,index)=>Object.fromEntries(['gpuMs','gpuP95Ms']
                        .map(field=>[field,summary(paired.map(row=>row.segments[index]?.[field]))])))}];
            })),failures:rows.filter(row=>!row.passed)};
        continue;
    }
    if(!existsSync(dir+'/runs.jsonl'))continue;
    const rows=readFileSync(dir+'/runs.jsonl','utf8').trim().split('\n').map(JSON.parse);
    const valid=rows.filter(row=>row.ok);
    if(!valid.length){
        output[name]={failures:rows};
        continue;
    }
    const suite=JSON.parse(readFileSync(dir+'/config.json')).suite;
    const baseline=suite==='schedule'?'staged':suite==='cache'?'default':
        suite.startsWith('fill-')||suite.startsWith('halo-')?'warm':'first';
    const fields=Object.keys(suite==='schedule'?font(valid[0]):suite==='cache'?cache(valid[0]):frames(valid[0]).metrics);
    if(suite==='fill-raster')fields.push('rasterBytes');
    if(suite==='fill-trim')fields.push('trimmedResponseBytes');
    const data=valid.map(row=>{
        const frameData=['frames','trace','fill-screen','fill-raster','fill-trim','halo-screen','halo-combined','fill-antialias'].includes(suite)?frames(row):null;
        if(suite==='fill-raster')frameData.metrics.rasterBytes=sum(row.requests
            .filter(r=>r.status==='finished'&&r.pathname.startsWith('/experimental-fills/')).map(r=>r.payloadBytes));
        if(suite==='fill-trim')frameData.metrics.trimmedResponseBytes=sum(row.requests
            .filter(r=>r.status==='finished'&&r.pathname.startsWith('/experimental-trim/')).map(r=>r.payloadBytes));
        return {round:row.round,variant:row.variant,
            metrics:frameData?.metrics??(suite==='schedule'?font(row):cache(row)),
            ...(suite==='halo-screen'&&{segments:row.stops.map(stop=>{
                const values=stop.motion.frames.slice(1);
                return {key:stop.key,p95Ms:quantile(values,.95),
                    slowPct:100*values.filter(ms=>ms>16.7*1.25).length/values.length};
            })}),
            ...(suite==='trace'&&{trace:traceEvidence(dir+'/'+row.round+'-'+row.variant+'.json.gz',row,frameData.slow)})};
    });
    const records=variant=>data.filter(row=>row.variant===variant);
    const variants=[...new Set(rows.map(row=>row.variant))];
    const stats=values=>Object.fromEntries(fields.map(field=>[field,summary(values.map(value=>value[field]))]));
    const groups=Object.fromEntries(variants.map(variant=>[variant,stats(records(variant).map(row=>row.metrics))]));
    const comparisons=variants.filter(v=>v!==baseline).map(v=>[v,v,baseline]);
    if(suite==='halo-combined')comparisons.push(['combined - two-pass','halo-combined','halo-two-pass']);
    const pairs=Object.fromEntries(comparisons.map(([label,variant,control])=>{
        const values=records(variant).flatMap(row=>{
            const ref=records(control).find(other=>other.round===row.round);
            if(!ref)return [];
            return [{round:row.round,...Object.fromEntries(fields.map(field=>{
                const [x,y]=[row.metrics[field],ref.metrics[field]];
                return [field,Number.isFinite(x)&&Number.isFinite(y)?x-y:null];
            }))}];
        });
        const segments=suite==='halo-screen'?records(variant)[0]?.segments.map(({key},index)=>[key,
            Object.fromEntries(['p95Ms','slowPct'].map(field=>[field,summary(records(variant).flatMap(row=>{
                const ref=records(baseline).find(other=>other.round===row.round);
                return ref?[row.segments[index][field]-ref.segments[index][field]]:[];
            }))]))]):undefined;
        return [label,{values,stats:stats(values),...(segments&&{segments:Object.fromEntries(segments)})}];
    }));
    const quality=Object.fromEntries(variants.filter(v=>v!==baseline).map(variant=>{
        const mismatches=valid.filter(row=>row.variant===variant).flatMap(row=>{
            const ref=valid.find(other=>other.variant===baseline&&other.round===row.round);
            if(!ref)return [];
            return row.stops.flatMap((stop,i)=>{
                const a=ref.stops[i].content,b=stop.content;
                const diff={round:row.round,stop:stop.key,roadDelta:b.roads-a.roads,
                    lostLabels:a.labels.filter(label=>!b.labels.includes(label)),
                    exactRoadIds:!a.roadIds||equal(a.roadIds,b.roadIds),
                    ...(suite==='fill-trim'&&{exactThemes:equal(Object.entries(a.themes).sort(),Object.entries(b.themes).sort()),
                        exactAnchors:equal(a.matched,b.matched)})};
                return diff.roadDelta||diff.lostLabels.length||!diff.exactRoadIds||
                    diff.exactThemes===false||diff.exactAnchors===false?[diff]:[];
            });
        });
        const compareMid=suite==='fill-raster'||suite==='fill-trim'||suite==='halo-combined'||suite==='fill-antialias';
        const suffix=suite==='schedule'||compareMid?'-final':suite==='cache'?'-return':null;
        return [variant,{mismatches,raster:suffix?compareImage(dir,baseline,variant,suffix):null,
            ...(compareMid&&{midZoom:compareImage(dir,baseline,variant,'-mid-zoom')})}];
    }));
    output[name]={data,groups,pairs,quality,failures:rows.filter(row=>!row.ok)};
}
writeFileSync(root+'/summary.json',JSON.stringify(output,null,2));
