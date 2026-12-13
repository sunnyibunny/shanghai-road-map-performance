import {spawn,spawnSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {createReadStream,existsSync,mkdirSync,readFileSync,renameSync,rmdirSync,statfsSync,
    appendFileSync,writeFileSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {profile,readJSON,runOptions} from './profiles.mjs';
import {writeReport} from './workbench-report.mjs';
import {initialWorkflow,transitionWorkflow,WORKFLOW_STAGES} from './workflow-state.mjs';

const switches = new Map([['--city','city'],['--route','route'],['--mode','mode'],['--rounds','rounds'],['--run-id','runId']]);
const cli = {};
for(let i=2;i<process.argv.length;i++){
    const arg=process.argv[i];
    if(arg==='--regression')cli.regression=true;
    else if(switches.has(arg)&&process.argv[i+1])cli[switches.get(arg)]=process.argv[++i];
    else throw new Error('Unknown or incomplete option '+arg);
}
const options=runOptions(cli);
const p=profile(options.city);
const runId=options.runId??new Date().toISOString().replace(/[:.]/g,'-').toLowerCase()+'-'+randomUUID().slice(0,8);
const dir=resolve('results/workbench',options.city,runId);
const generated=resolve('generated/workbench',options.city,p.data.sha256.slice(0,16));
const env={...process.env,SHANGHAI_GENERATED:generated,SHANGHAI_SNAPSHOT:p.snapshot,SHANGHAI_TASK_SCENES:p.scenes,
    SHANGHAI_STYLE:p.style,SHANGHAI_TILING:p.tiles,
    SHANGHAI_FULL_RESULTS:dir,SHANGHAI_GPU_RESULTS:dir,SHANGHAI_RESULTS:dir};
const stages=WORKFLOW_STAGES;
const state={schema_version:1,...options,runId,label:p.city.label,snapshot:p.data,profile:p.city,
    started:new Date().toISOString(),status:'running',stages:{},progress:{accepted:0,expected:options.rounds,observations:0},
    evidence:{log:'workflow.log'}};
mkdirSync(dirname(dir),{recursive:true});
mkdirSync(dir);
const log = (message) => {appendFileSync(join(dir,'workflow.log'),message);process.stdout.write(message);};
const retryClock=new Int32Array(new SharedArrayBuffer(4));
let workflow=initialWorkflow();
function save(){
    const target=join(dir,'run-manifest.json');
    writeFileSync(target+'.tmp',JSON.stringify(state,null,2));
    for(let i=0;;i++){
        try{renameSync(target+'.tmp',target);break;}
        catch(error){
            if(!['EPERM','EACCES','EBUSY'].includes(error.code)||i===29)throw error;
            Atomics.wait(retryClock,0,0,25);
        }
    }
}
function phase(name,status){
    workflow=transitionWorkflow(workflow,{type:'phase',name,status});
    state.workflow={modelVersion:workflow.modelVersion,events:workflow.events};
    state.stage=name;
    state.stages[name]??={started:new Date().toISOString()};
    Object.assign(state.stages[name],{status,...(status!=='running'&&{ended:new Date().toISOString()})});
    save();
}
const active=new Set();
let cancelled=false;
function interrupt(){
    cancelled=true;
    for(const p of active)stop(p);
}
process.on('SIGINT',interrupt);
process.on('SIGTERM',interrupt);
process.on('message',m=>{if(m?.type==='cancel')interrupt();});
function stop(child){
    if(child.exitCode!==null||child.signalCode!==null||!child.pid)return;
    if(process.platform==='win32'){
        spawnSync('taskkill.exe',['/pid',String(child.pid),'/t','/f'],{windowsHide:true,stdio:'ignore'});
    }else{
        try{process.kill(-child.pid,'SIGTERM');}catch(error){if(error.code!=='ESRCH')throw error;}
    }
}
function command(exe,args,onOutput=()=>{}){
    if(cancelled)throw new Error('Cancelled');
    log(`\n> ${exe} ${args.join(' ')}\n`);
    const child=spawn(exe,args,{env,windowsHide:true,detached:process.platform!=='win32',stdio:['ignore','pipe','pipe']});
    active.add(child);
    const result=new Promise((res,rej)=>{
        child.once('error',rej);
        child.once('close',(code,signal)=>{active.delete(child);res({code,signal});});
    });
    result.catch(()=>{});
    for(const stream of [child.stdout,child.stderr]) {
        stream.setEncoding('utf8');
        stream.on('data',data=>{log(data);onOutput(data);});
    }
    return {child,result};
}
async function run(exe,args,onOutput,allowFailure=false){
    const {code,signal}=await command(exe,args,onOutput).result;
    if(cancelled)throw new Error('Cancelled');
    if(code!==0&&!allowFailure)throw new Error(args.join(' ')+' exited '+(code??signal));
    return code;
}
const node = (args,onOutput,allowFailure)=>run(process.execPath,args,onOutput,allowFailure);
const check = (exe,args) => spawnSync(exe,args,{windowsHide:true,encoding:'utf8',timeout:12000});
const hash = data=>createHash('sha256').update(data).digest('hex');
async function hashFile(file){
    const digest=createHash('sha256');
    for await(const chunk of createReadStream(file))digest.update(chunk);
    return digest.digest('hex');
}
const files = ['roads.geojson','roads.geojson.gz','roads-meta.json','tiles-meta.json','tiles-manifest.json','empty.pbf.gz',
    'basemap/reference.geojson','basemap/reference-meta.json','basemap/tile-meta.json','basemap/manifest.json'];
function artifacts(){
    return [...files,...readJSON(join(generated,'tiles-manifest.json')).map(x=>'tiles/'+x+'.gz'),
        ...readJSON(join(generated,'basemap/manifest.json')).map(x=>'basemap/tiles/'+x+'.gz')];
}
async function artifactDigest(){
    const h=createHash('sha256');
    for(const name of artifacts()){
        if(cancelled)throw new Error('Cancelled');
        h.update(name+'\n'+await hashFile(join(generated,name))+'\n');
    }
    return h.digest('hex');
}
const sources=['scripts/prepare.py','scripts/tiles.mjs','scripts/prepare-basemap.py','scripts/basemap-tiles.mjs',
    p.style,p.tiles,'data/fonts/manifest.json','package-lock.json','requirements.txt'];
const recipe=hash(Buffer.concat([Buffer.from(p.data.sha256),...sources.map(f=>readFileSync(f))]));
const fingerprint=join(generated,'verified-cache.json');
const lock=resolve('generated/workbench/.measurement-lock');
let locked=false;
let service;
let precheck;
let problem;
function progress(){
    try{
        const rows=readFileSync(join(dir,'measured','attempts.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
        state.progress.observations=rows.length;
        state.progress.latestError=rows.findLast(r=>r.error)?.error;
    }catch{}
    try{
        state.progress.accepted=readFileSync(join(dir,'measured','rounds.jsonl'),'utf8').trim().split('\n')
            .map(JSON.parse).filter(r=>r.valid).length;
    }catch{}
    save();
}
save();
try {
    phase(stages[0],'running');
    mkdirSync(dirname(lock),{recursive:true});
    try{mkdirSync(lock);}catch(error){
        if(error.code==='EEXIST')throw new Error('Another workbench run owns the measurement lock (generated/workbench/.measurement-lock)');
        throw error;
    }
    locked=true;
    const free=statfsSync(process.cwd(),{bigint:true});
    if(free.bavail*free.bsize<512n*1024n*1024n)throw new Error('At least 512 MiB of free disk is required');
    const chrome=process.env.CHROME_PATH??(process.platform==='win32'?'C:/Program Files/Google/Chrome/Application/chrome.exe':'/usr/bin/google-chrome');
    if(!existsSync(chrome))throw new Error('Chrome not found; set CHROME_PATH');
    env.CHROME_PATH=chrome;
    const pyvenv=resolve('.venv',process.platform==='win32'?'Scripts/python.exe':'bin/python');
    if(!existsSync(pyvenv)){
        const candidates=process.env.SHANGHAI_PYTHON ? [[process.env.SHANGHAI_PYTHON,[]]] :
            [['py',['-3.12']],['python3',[]],['python',[]]];
        const base=candidates.find(([exe,prefix])=>check(exe,[...prefix,'-c','import sys; assert sys.version_info >= (3,12)']).status===0);
        if(!base)throw new Error('Python 3.12+ not found; set SHANGHAI_PYTHON');
        await run(base[0],[...base[1],'-m','venv','.venv']);
    }
    const python=check(pyvenv,['--version']);
    if(python.status!==0)throw new Error('Virtual environment Python not usable');
    const pyLock=hash(readFileSync('requirements.txt'));
    const pyStamp=join('.venv','workbench-requirements.sha256');
    if(!existsSync(pyStamp)||readFileSync(pyStamp,'utf8')!==pyLock){
        await run(pyvenv,['-m','pip','install','-r','requirements.txt','--disable-pip-version-check']);
        writeFileSync(pyStamp,pyLock);
    }
    const jsLock=hash(readFileSync('package-lock.json'));
    const jsStamp=join('node_modules','workbench-lock.sha256');
    if(!existsSync(jsStamp)||readFileSync(jsStamp,'utf8')!==jsLock){
        const npm=process.env.SHANGHAI_NPM_CLI??process.env.npm_execpath;
        if(npm)await node([npm,'ci','--no-audit']);
        else if(process.platform==='win32')throw new Error('Start with npm run reproduce or set SHANGHAI_NPM_CLI');
        else await run('npm',['ci','--no-audit']);
        writeFileSync(jsStamp,jsLock);
    }
    state.environment={node:process.version,npm:process.env.npm_config_user_agent,python:python.stdout.trim(),pythonPath:pyvenv,
        chrome,freeBytes:Number(free.bavail*free.bsize),recipe,sceneSha256:await hashFile(p.scenes),
        profileSha256:await hashFile(`profiles/${options.city}/city.json`)};
    for(const [file,expected] of Object.entries(readJSON('data/fonts/manifest.json').sha256)){
        if(await hashFile('data/fonts/'+file)!==expected)throw new Error('Font checksum mismatch: '+file);
    }
    const snapshot=join(dirname(p.snapshot),p.data.file);
    if(!existsSync(snapshot)&&!p.data.url)throw new Error('Local PBF not found: '+p.data.file);
    if(existsSync(snapshot)&&await hashFile(snapshot)!==p.data.sha256)throw new Error('Snapshot checksum mismatch');
    await node(['bench/workbench-probe.mjs',join(dir,'preflight-webgl.json')]);
    state.evidence.preflight='preflight-webgl.json';
    phase(stages[0],'done');
    phase(stages[1],'running');
    let cached=false;
    if(existsSync(fingerprint)&&existsSync(snapshot)){
        try{const prior=readJSON(fingerprint);cached=prior.recipe===recipe&&prior.digest===await artifactDigest();}
        catch(error){log('Cache inspection: '+error.message+'\n');}
    }
    if(!cached){
        mkdirSync(generated,{recursive:true});
        for(const [exe,args] of [[pyvenv,['scripts/prepare.py']],[process.execPath,['scripts/tiles.mjs']],
            [pyvenv,['scripts/prepare-basemap.py']],[process.execPath,['scripts/basemap-tiles.mjs']]])await run(exe,args);
        writeFileSync(fingerprint,JSON.stringify({recipe,digest:await artifactDigest()}));
    }
    state.artifacts={cached,...readJSON(fingerprint),roads:readJSON(join(generated,'tiles-meta.json')),
        background:readJSON(join(generated,'basemap/tile-meta.json'))};
    phase(stages[1],'done');
    phase(stages[2],'running');
    env.SHANGHAI_PORT='0';
    delete env.SHANGHAI_BASE;
    let started='';
    service=command(process.execPath,['scripts/server.mjs'],data=>{started+=data;});
    for(let i=0;i<100&&!env.SHANGHAI_BASE;i++){
        if(cancelled)throw new Error('Cancelled');
        if(service.child.exitCode!==null)throw new Error('Measurement server exited');
        const url=started.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
        if(url){
            try{
                const r=await fetch(url+'/task-scenes.json',{signal:AbortSignal.timeout(2000)});
                if(r.ok&&JSON.stringify(await r.json())===JSON.stringify(p.config))env.SHANGHAI_BASE=url;
            }catch{}
        }
        if(!env.SHANGHAI_BASE)await delay(200);
    }
    if(!env.SHANGHAI_BASE)throw new Error('Measurement server did not become ready');
    state.service=env.SHANGHAI_BASE;
    phase(stages[2],'done');
    phase(stages[3],'running');
    const mode=options.mode;
    const pulse=setInterval(progress,5000);
    let measurement;
    try{measurement=await node(['bench/full-map.mjs',mode,'measured',options.route,String(options.rounds)],nullOutput,true);}
    finally{clearInterval(pulse);progress();}
    phase(stages[3],measurement===0?'done':'partial');
    phase(stages[4],'running');
    precheck=mode==='formal'?'diagnostic':'measured';
    const diagnostic=mode==='formal'?await node(['bench/full-map.mjs','trace',precheck,options.route],nullOutput,true):measurement;
    const visual=diagnostic===0?await node(['bench/full-map-check.mjs',join(dir,precheck)],nullOutput,true):diagnostic;
    if(mode==='formal'&&diagnostic===0)await node(['bench/trace-summary.mjs',join(dir,precheck),join(dir,precheck,'trace-evidence.json')]);
    if(options.regression){
        await node(['bench/run.mjs','smoke','1','legacy']);
        await node(['bench/gpu.mjs','smoke','gpu-legacy']);
    }
    phase(stages[4],visual===0?'done':'partial');
    phase(stages[5],'running');
    if(existsSync(join(dir,'measured','runs.jsonl')))await node(['bench/full-map-summary.mjs',join(dir,'measured')]);
    if(measurement||visual)problem='Some required measurement or visual checks failed; inspect retained evidence.';
    phase(stages[5],'done');
}catch(error){
    problem=error.message;
    phase(state.stage,cancelled?'cancelled':'failed');
    log(problem+'\n');
    const measured=join(dir,'measured');
    if(!cancelled&&existsSync(join(measured,'runs.jsonl'))&&existsSync(join(measured,'rounds.jsonl'))&&
        !existsSync(join(measured,'statistics.json'))){
        try{await node(['bench/full-map-summary.mjs',measured]);}
        catch(summaryError){log('Partial summary: '+summaryError.message+'\n');}
    }
}finally{
    phase(stages[6],'running');
    for(const child of active)stop(child);
    if(service)await service.result.catch(()=>{});
    if(locked){rmdirSync(lock);locked=false;}
    state.serviceStopped=service?service.child.exitCode!==null||service.child.signalCode!==null:null;
    state.status=cancelled?'cancelled':problem?(state.progress.accepted?'partial':'failed'):'completed';
    state.error=problem;
    state.finished=new Date().toISOString();
    const candidates={summary:'measured/statistics.json',raw:'measured/runs.jsonl',csv:'measured/runs.csv',
        rounds:'measured/rounds.jsonl',failures:'measured/failures.json',environment:'measured/environment.json',
        comparison:precheck+'/comparison.json',trace:precheck+'/trace-evidence.json'};
    for(const [key,file] of Object.entries(candidates))if(existsSync(join(dir,file)))state.evidence[key]=file;
    try{state.evidence.report='report.html';writeReport(dir,state);}
    catch(error){delete state.evidence.report;state.status='failed';state.error=error.message;}
    phase(stages[6],'done');
    workflow=transitionWorkflow(workflow,{type:'finish',status:state.status,
        accepted:state.progress.accepted,expected:state.progress.expected,
        serviceStopped:state.serviceStopped,lockHeld:locked});
    state.workflow={modelVersion:workflow.modelVersion,events:workflow.events,terminal:workflow.terminal};
    save();
    log(`\n${state.status}: ${dir}\n`);
    if(state.status!=='completed')process.exitCode=1;
    if(process.connected)process.disconnect();
}
function nullOutput(){}
