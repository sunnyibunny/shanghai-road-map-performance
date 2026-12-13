import {createHash,randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,readdirSync,writeFileSync} from 'node:fs';
import {resolve,relative,isAbsolute,join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {gunzipSync} from 'node:zlib';
import {VectorTile} from '@mapbox/vector-tile';
import Pbf from 'pbf';
import {replayWorkflow} from '../scripts/workflow-state.mjs';

const args=process.argv.slice(2);
const batchArg=args.find(x=>!x.startsWith('--'));
if(args.filter(x=>x.startsWith('--')).length)throw new Error('Usage: node bench/verify-project-assurance.mjs [workbench-batch-directory]');
let generated=resolve('generated');
const batch=batchArg?resolve(batchArg):null;
const label=new Date().toISOString().replace(/[:.]/g,'-')+'-'+randomUUID().slice(0,8);
const output=resolve('results/project-verification',label);
mkdirSync(output,{recursive:true});
const checks=[];
const require=(condition,message)=>{if(!condition)throw new Error(message);};
const json=path=>JSON.parse(readFileSync(path,'utf8'));
const lines=path=>readFileSync(path,'utf8').trim().split(/\r?\n/).filter(Boolean).map(JSON.parse);
const close=(a,b)=>Number.isFinite(a)&&Number.isFinite(b)&&Math.abs(a-b)<=1e-7*Math.max(1,Math.abs(a),Math.abs(b));
function check(name,details){checks.push({name,status:'passed',...details});}

function verifyRoadTiles(){
    if(batch){
        const manifestPath=join(batch,'run-manifest.json');
        if(existsSync(manifestPath)){
            const m=json(manifestPath),digest=m.snapshot?.sha256;
            if(/^[a-z0-9][a-z0-9-]{0,62}$/.test(m.city??'')&&/^[a-f0-9]{64}$/.test(digest??'')){
                const candidates=[resolve('generated/workbench',m.city,digest.slice(0,16)),
                    resolve('artifacts/intermediate',m.city,digest.slice(0,16))];
                const candidate=candidates.find(path=>existsSync(join(path,'roads.geojson'))&&
                    existsSync(join(path,'tiles-manifest.json')));
                if(candidate)generated=candidate;
                else if(m.city!=='shanghai')throw new Error(`City-specific road artifacts not found: ${candidates.join(', ')}`);
            }
        }
    }
    const source=json(join(generated,'roads.geojson'));
    const meta=json(join(generated,'tiles-meta.json'));
    const manifest=json(join(generated,'tiles-manifest.json'));
    require(Array.isArray(source.features)&&Array.isArray(manifest)&&manifest.length>0,'Road source or tile manifest is empty');
    const classes=new Map();
    for(const f of source.features){
        require(Number.isSafeInteger(f.id)&&typeof f.properties?.highway==='string','Road source has an invalid ID/category');
        require(!classes.has(f.id),`Duplicate road source ID ${f.id}`);
        classes.set(f.id,f.properties.highway);
    }
    const seenByZoom=new Map();
    const countsByZoom=new Map();
    const hash=createHash('sha256');
    const uniqueManifest=new Set(manifest);
    require(uniqueManifest.size===manifest.length,'Tile manifest contains duplicate paths');
    for(const key of manifest){
        require(/^\d+\/\d+\/\d+\.pbf$/.test(key),`Invalid tile path ${key}`);
        const z=Number(key.split('/')[0]);
        require(z>=meta.settings.minzoom&&z<=meta.settings.maxzoom,`Tile outside configured zoom range: ${key}`);
        const compressed=readFileSync(join(generated,'tiles',key+'.gz'));
        const bytes=gunzipSync(compressed);
        hash.update(key+'\n').update(bytes);
        const vector=new VectorTile(new Pbf(bytes));
        const layer=vector.layers[meta.settings.layer];
        require(layer,`Missing ${meta.settings.layer} layer in ${key}`);
        let zoomSeen=seenByZoom.get(z);
        if(!zoomSeen)seenByZoom.set(z,zoomSeen=new Set());
        countsByZoom.set(z,(countsByZoom.get(z)??0)+1);
        for(let i=0;i<layer.length;i++){
            const feature=layer.feature(i);
            require(classes.has(feature.id),`Tile ${key} contains unknown road ID ${feature.id}`);
            require(feature.properties.highway===classes.get(feature.id),`Tile ${key} changes category for road ${feature.id}`);
            zoomSeen.add(feature.id);
        }
    }
    require(hash.digest('hex')===meta.tileSetSha256,'Tile-set SHA-256 differs from tiles-meta.json');
    for(let z=meta.settings.minzoom;z<=meta.settings.maxzoom;z++){
        const expected=meta.byZoom[String(z)];
        require(expected,`Missing zoom summary ${z}`);
        require((countsByZoom.get(z)??0)===expected.tiles,`Tile count differs at zoom ${z}`);
        require((seenByZoom.get(z)?.size??0)===expected.uniqueRoadIds,`Unique road count differs at zoom ${z}`);
        if(z===meta.settings.maxzoom)require(seenByZoom.get(z)?.size===classes.size,
            `Maximum zoom does not preserve all ${classes.size} source road IDs`);
    }
    check('road-tile-preservation',{artifactDirectory:generated,sourceRoads:classes.size,tiles:manifest.length,
        zooms:[meta.settings.minzoom,meta.settings.maxzoom],sha256:meta.tileSetSha256,
        properties:['tile decompresses and decodes','every tile ID exists in source','highway category is preserved',
            'manifest counts and digest match metadata','maximum zoom contains every source ID']});
}

function describe(values){
    if(!values.length)return null;
    const sorted=[...values].sort((a,b)=>a-b);
    const at=p=>{const t=(sorted.length-1)*p;return sorted[Math.floor(t)]*(1-t%1)+sorted[Math.ceil(t)]*(t%1);};
    return {n:sorted.length,median:at(.5),q1:at(.25),q3:at(.75),min:sorted[0],max:sorted.at(-1)};
}
function sameDistribution(actual,expected,where){
    if(!expected){require(actual==null,`Expected an empty distribution at ${where}`);return;}
    require(actual&&expected,`Missing distribution at ${where}`);
    for(const key of ['n','median','q1','q3','min','max']){
        require(key==='n'?actual[key]===expected[key]:close(actual[key],expected[key]),
            `Distribution mismatch at ${where}.${key}: ${actual[key]} != ${expected[key]}`);
    }
}
function verifyStatistics(dir){
    const rawPath=join(dir,'runs.jsonl'),roundPath=join(dir,'rounds.jsonl'),statsPath=join(dir,'statistics.json');
    if(![rawPath,roundPath,statsPath].every(existsSync))return false;
    const runs=lines(rawPath),attempts=lines(roundPath),statistics=json(statsPath);
    const variants=['software-geojson','software-mvt','hardware-geojson','hardware-mvt'];
    const metrics=['road_ready_ms','whole_ready_ms','task_ms','frame_p95_ms'];
    const validRuns=runs.filter(r=>r.valid_round&&r.status==='ok');
    const validAttempts=attempts.filter(a=>a.valid);
    const perRound=[];
    for(const a of validAttempts){
        const rows=validRuns.filter(r=>r.round===a.round&&r.attempt===a.attempt);
        const byVariant=new Map(rows.map(r=>[`${r.backend}-${r.source}`,r]));
        require(rows.length===4&&byVariant.size===4&&variants.every(v=>byVariant.has(v)),
            `Accepted attempt ${a.round}/${a.attempt} does not have exactly four groups`);
        const result={round:a.round,attempt:a.attempt,comparisons:{}};
        for(const metric of metrics){
            const values=variants.map(v=>byVariant.get(v)[metric]);
            require(values.every(Number.isFinite),`Non-finite ${metric} in accepted attempt ${a.round}/${a.attempt}`);
            const diffs={A_software:values[1]-values[0],A_hardware:values[3]-values[2],
                C_geojson:values[2]-values[0],C_mvt:values[3]-values[1],AC:values[3]-values[0]};
            diffs.interaction=diffs.A_hardware-diffs.A_software;
            result.comparisons[metric]=diffs;
        }
        perRound.push(result);
    }
    require(perRound.length===validAttempts.length,'Could not pair all accepted rounds');
    require(statistics.per_round?.length===perRound.length,'Summary per_round count differs from accepted rounds');
    for(let i=0;i<perRound.length;i++){
        const a=statistics.per_round[i],b=perRound[i];
        require(a.round===b.round&&a.attempt===b.attempt,`Summary pair order mismatch at index ${i}`);
        for(const metric of metrics)for(const [name,value] of Object.entries(b.comparisons[metric]))
            require(close(a.comparisons?.[metric]?.[name],value),`Paired difference mismatch: ${metric}/${name}/${b.round}`);
    }
    for(const variant of variants){
        const sample=validRuns.filter(r=>`${r.backend}-${r.source}`===variant);
        for(const metric of metrics)sameDistribution(statistics.stats?.[variant]?.[metric],
            describe(sample.map(r=>r[metric])),`${variant}.${metric}`);
    }
    const compareNames=['A_software','A_hardware','C_geojson','C_mvt','AC','interaction'];
    for(const metric of metrics)for(const name of compareNames)sameDistribution(statistics.paired?.[metric]?.[name],
        describe(perRound.map(r=>r.comparisons[metric][name])),`paired.${metric}.${name}`);
    check('paired-statistics-recomputation',{acceptedRounds:validAttempts.length,acceptedSamples:validRuns.length,
        metrics,properties:['accepted attempt maps to exactly four unique groups','same-round differences are recomputed',
            'group quantiles and paired quantiles match raw samples']});
    return true;
}

function verifyBatch(){
    if(!batch)return;
    const manifestPath=join(batch,'run-manifest.json');
    require(existsSync(manifestPath),'Batch has no run-manifest.json');
    const m=json(manifestPath);
    require(m.runId&&m.city&&m.status&&m.progress,'Batch manifest is missing required identity/status fields');
    const stages=['preflight','artifacts','service','sampling','validation','summary','cleanup'];
    const stageIds=Object.keys(m.stages??{});
    let previous=-1;
    for(const stage of stageIds){
        const index=stages.indexOf(stage);
        require(index>previous,`Workflow stage order mismatch at ${stage}`);
        previous=index;
    }
    if(!['running','historical'].includes(m.status))require(m.stages?.cleanup?.status==='done','Final run did not finish cleanup');
    if(m.status==='completed')require(stageIds.join(',')===stages.join(','),'Completed run omitted workflow stages');
    if(m.status==='completed')require(m.progress.accepted===m.progress.expected,'Completed run lacks all expected samples');
    if(m.status==='cancelled')require(m.serviceStopped!==false,'Cancelled run still reports a live service');
    if(Array.isArray(m.workflow?.events)){
        const replayed=replayWorkflow(m.workflow.events);
        require(replayed.finished&&replayed.status===m.status,'Recorded workflow events do not reproduce the final status');
        require(JSON.stringify(replayed.terminal)===JSON.stringify(m.workflow.terminal),
            'Recorded workflow terminal state differs from replay');
        for(const [name,value] of Object.entries(replayed.stages))
            require(m.stages?.[name]?.status===value.status,`Recorded workflow trace differs at ${name}`);
        check('workflow-trace-conformance',{runId:m.runId,events:m.workflow.events.length,
            terminalStatus:replayed.status,properties:['production reducer replays recorded phase events',
                'replayed phase outcomes match manifest','replayed terminal status/resources match manifest']});
    }
    const evidence=[];
    for(const [key,value] of Object.entries(m.evidence??{})){
        const path=resolve(batch,value),rel=relative(batch,path);
        require(!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..\\')&&!rel.startsWith('../'),
            `Evidence path escapes batch directory: ${key}`);
        require(existsSync(path),`Missing evidence file ${key}: ${value}`);
        evidence.push(key);
    }
    const reportPath=join(batch,'report.html');
    if(existsSync(reportPath)){
        const report=readFileSync(reportPath,'utf8');
        for(const match of report.matchAll(/(?:href|src)="([^"]+)"/g)){
            const value=match[1];
            if(/^(?:https?:|data:|#|mailto:)/i.test(value))continue;
            const path=resolve(batch,value),rel=relative(batch,path);
            require(!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..\\')&&!rel.startsWith('../'),
                `Report link escapes batch directory: ${value}`);
            require(existsSync(path),`Report link target is missing: ${value}`);
        }
    }
    let measured=false;
    for(const candidate of ['measured','']){
        const dir=candidate?join(batch,candidate):batch;
        if(verifyStatistics(dir)){measured=true;break;}
    }
    check('run-and-report-evidence',{runId:m.runId,runStatus:m.status,stages:stageIds,
        evidenceFiles:evidence.length,statisticsRecomputed:measured,
        properties:['manifest stage order and cleanup state','completed/cancelled status constraints',
            'evidence paths remain within batch and exist','all report link targets exist within the batch']});
}

function runModel(){
    const resultPath=join(output,'workflow-model.json');
    const result=spawnSync(process.execPath,['bench/verify-project-model.mjs',resultPath],{encoding:'utf8',windowsHide:true});
    if(result.stdout)process.stdout.write(result.stdout);
    if(result.stderr)process.stderr.write(result.stderr);
    require(result.status===0,`SMT workflow model check failed: ${result.error??result.status}`);
    const proof=json(resultPath);
    require(proof.status==='passed'&&proof.checks.length>=4&&proof.checks.every(p=>p.status==='passed'),
        'Shared workflow model-check output is incomplete or failed');
    check('workflow-shared-code-model',{explored:proof.explored,domain:proof.domain,
        implementation:proof.implementation,boundary:proof.boundary});
}

try{
    runModel();
    verifyRoadTiles();
    verifyBatch();
    const result={schema_version:1,status:'passed',created:new Date().toISOString(),
        scope:['exhaustive model check of the production workflow reducer','generated road tile ID/category preservation',
            ...(batch?['run manifest, summary, and report evidence consistency']:[])],
        limitations:['Workflow stage transitions are checked by exhaustive execution of the same reducer used by the orchestrator; the outer process/OS event wiring is not fully verified.',
            'Data, statistics, and report checks validate this finite artifact batch; they are not proofs about all possible inputs.',
            'Browser/GPU rendering and performance claims remain empirical.'],checks};
    writeFileSync(join(output,'assurance.json'),JSON.stringify(result,null,2)+'\n');
    console.log(`Project assurance passed: ${output}`);
}catch(error){
    const result={schema_version:1,status:'failed',created:new Date().toISOString(),error:String(error),checks};
    writeFileSync(join(output,'assurance.json'),JSON.stringify(result,null,2)+'\n');
    console.error(`Project assurance failed: ${error.message}\nEvidence: ${output}`);
    process.exitCode=1;
}
