import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';

const root=process.argv[2]??'results/priority-validation';
const read=path=>JSON.parse(readFileSync(path));
const rows=path=>readFileSync(path,'utf8').trim().split(/\r?\n/).map(JSON.parse);
const trace=path=>existsSync(path)?JSON.parse(gunzipSync(readFileSync(path))).traceEvents:[];
function stats(items){
    const sorted=items.filter(Number.isFinite).sort((a,b)=>a-b);
    if(!sorted.length)return null;
    const quantile=p=>{
        const i=(sorted.length-1)*p;
        return sorted[Math.floor(i)]+(sorted[Math.ceil(i)]-sorted[Math.floor(i)])*(i%1);
    };
    return {n:sorted.length,median:quantile(.5),q1:quantile(.25),q3:quantile(.75)};
}
function firstRoad(row,events){
    const at=row.stages.firstRoadVisible;
    const painter=row.page.painterSpans.filter(([,end])=>end<=at).at(-1);
    const tiles=[...new Set(row.stages.firstRoadEvidence?.roadTiles.map(t=>t.tile))];
    const entries=row.workers.flatMap(w=>w.entries.map(e=>({
        ...e,at:e.startTime+w.origin-row.page.origin
    })));
    const evidence=tiles.map(tile=>{
        const match=phase=>entries.filter(e=>e.name==='l8:'+phase+':'+tile&&e.at+e.duration<=at).at(-1);
        const bucket=match('buckets');
        const result=match('result-ready');
        const spans=row.page.roadTileSpans.filter(s=>s.tile===tile&&s.end<=at);
        const receive=spans.find(s=>s.phase==='receive');
        const upload=spans.find(s=>s.phase==='upload'&&s.start>=receive?.end);
        return {tile,bucketMs:bucket?.duration,
            resultToReceiveMs:receive&&result?receive.start-result.at:null,
            receiveMs:receive?receive.end-receive.start:null,
            receiveToUploadMs:receive&&upload?upload.start-receive.end:null,
            uploadMs:upload?upload.end-upload.start:null,
            uploadToPainterEndMs:upload&&painter?painter[1]-upload.end:null};
    });
    const mark=events.find(e=>e.name==='shanghai:first-road-render');
    let renderToPresentationMs=null;
    if(mark){
        const sameThread=e=>e.pid===mark.pid&&e.tid===mark.tid;
        const frameStart=events.filter(e=>e.name==='AnimationFrame'&&e.ph==='s'&&
            sameThread(e)&&e.ts<=mark.ts).reduce((latest,e)=>!latest||e.ts>latest.ts?e:latest,null);
        const frameEnd=events.find(e=>e.name==='AnimationFrame'&&e.ph==='f'&&
            sameThread(e)&&e.id===frameStart?.id&&e.ts>=mark.ts);
        if(frameEnd&&events.some(e=>e.name==='AnimationFrame::Presentation'&&
            sameThread(e)&&e.ts===frameEnd.ts)) renderToPresentationMs=(frameEnd.ts-mark.ts)/1000;
    }
    return {variant:row.variant,round:row.round,firstRoadMs:at,wholeReadyMs:row.stages.wholeReady,
        targetBucketMs:row.stages.buckets.reduce((sum,[start,end])=>sum+end-start,0),
        renderToPresentationMs,evidence};
}
function gpu(row,events){
    const inMotion=at=>row.checkpoints.some(({motion})=>at>=motion.start&&at<=motion.motionEnd);
    const camera=row.cameraEvidence.filter(sample=>inMotion(sample.at));
    const pairedCamera=camera.filter(sample=>sample.background);
    const mismatch=pairedCamera.filter(({foreground,background})=>
        foreground.some((value,i)=>Math.abs(value-background[i])>1e-8));
    const mark=events.find(e=>e.name==='shanghai:foreground-rendered');
    const anchorTime=row.cameraEvidence[0].at;
    const active=mark?events.filter(e=>inMotion(anchorTime+(e.ts-mark.ts)/1000)):[];
    const durations=(name,sameRenderer=false)=>stats(active.filter(e=>e.name===name&&e.ph==='X'&&
        (!sameRenderer||e.pid===mark.pid)).map(e=>e.dur/1000));
    return {variant:row.variant,round:row.round,foregroundDraws:row.painterSpans.filter(([at])=>inMotion(at)).length,
        backgroundDraws:row.backgroundStarts?.filter(([at])=>inMotion(at)).length??0,
        matchedCameraFrames:pairedCamera.length-mismatch.length,observedCameraFrames:pairedCamera.length,
        displayDrawAndSwapMs:durations('Display::DrawAndSwap'),
        compositorDrawFrameMs:durations('DirectRenderer::DrawFrame'),
        rendererCompositorChangesMs:durations('LayerTreeHost::ApplyCompositorChanges',true)};
}
const summary={formal:{},firstRoad:{},gpu:{}};
for(const route of ['center','outer']){
    const dir=root+'/'+route+'-formal';
    if(existsSync(dir+'/statistics.json'))summary.formal[route]=read(dir+'/statistics.json');
}
for(const view of ['square','jiading']){
    const dir=root+'/first-road-'+view;
    if(!existsSync(dir+'/runs.jsonl'))continue;
    const input=rows(dir+'/runs.jsonl');
    summary.firstRoad[view]={failed:input.filter(row=>!row.ok).length,runs:input.filter(row=>row.ok)
        .map(row=>firstRoad(row,trace(dir+'/'+row.round+'-'+row.variant+'.json.gz')))};
}
for(const route of ['dense','central','dense-compose','central-compose']){
    const dir=root+'/gpu-'+route;
    if(!existsSync(dir+'/gpu-diagnostic.json'))continue;
    const input=read(dir+'/gpu-diagnostic.json');
    summary.gpu[route]={failed:input.filter(row=>!row.passed).length,runs:input.filter(row=>row.passed)
        .map(row=>gpu(row,trace(dir+'/'+row.variant+'-'+row.round+'.trace.json.gz')))};
}
writeFileSync(root+'/summary.json',JSON.stringify(summary,null,2));
