import {createServer} from 'node:http';
import {fork} from 'node:child_process';
import {createReadStream,existsSync,mkdirSync,readFileSync,readdirSync,realpathSync,statSync,
    copyFileSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {isAbsolute,join,relative,resolve,sep} from 'node:path';
import {profile,profiles,readJSON,runOptions,slug} from './profiles.mjs';
import {writeReport} from './workbench-report.mjs';

const root=resolve('results/workbench');
const historical='historical-c1';
const history=join(root,'shanghai',historical);
if(!existsSync(join(history,'run-manifest.json'))){
    const current='results/workbench/shanghai/clean-formal';
    const useWorkbench=existsSync(join(current,'measured/statistics.json'))&&existsSync(join(current,'diagnostic'));
    const old=useWorkbench?join(current,'measured'):'results/full-map/formal-c1';
    const diagnostic=useWorkbench?join(current,'diagnostic'):'results/full-map/trace-c1';
    if(!existsSync(join(old,'statistics.json')))throw new Error('Historical workbench data is missing; include results/workbench/shanghai/clean-formal or results/full-map/formal-c1.');
    const p=profile('shanghai');
    const evidence={summary:'statistics.json',raw:'runs.jsonl',csv:'runs.csv',rounds:'rounds.jsonl',
        failures:'failures.json',environment:'environment.json',comparison:'diagnostic/comparison.json',
        trace:'diagnostic/trace-evidence.json',report:'report.html'};
    mkdirSync(join(history,'diagnostic'),{recursive:true});
    for(const file of Object.values(evidence).filter(x=>!x.includes('/')&&x!=='report.html')){
        copyFileSync(join(old,file),join(history,file));
    }
    for(const name of readdirSync(diagnostic).filter(n=>/\.(?:png|json\.gz)$/.test(n)||['comparison.json','trace-evidence.json'].includes(n))){
        copyFileSync(join(diagnostic,name),join(history,'diagnostic',name));
    }
    const m={city:'shanghai',label:p.city.label,runId:historical,mode:'formal',route:'central',status:'historical',
        progress:{accepted:10,expected:10,observations:40},snapshot:p.data,original:old,evidence};
    writeReport(history,m);
    writeFileSync(join(history,'run-manifest.json'),JSON.stringify(m,null,2));
}

let active=null;
function index(){
    return profiles().flatMap(({id})=>{
        const directory=join(root,id);
        if(!existsSync(directory))return [];
        return readdirSync(directory,{withFileTypes:true}).filter(x=>x.isDirectory()&&slug.test(x.name)).flatMap(x=>{
            try{
                const value=readJSON(join(directory,x.name,'run-manifest.json'));
                if(value.city!==id||value.runId!==x.name)return [];
                const {city,runId,label,mode,route,status,stage,progress,stages,error,evidence,started,finished}=value;
                return [{city,runId,label,mode,route,status,stage,progress,stages,error,evidence,started,finished}];
            }catch{return [];}
        });
    }).sort((a,b)=>(b.started??'').localeCompare(a.started??''));
}
const json=(response,status,value)=>response.writeHead(status,{'Content-Type':'application/json; charset=utf-8',
    'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}).end(JSON.stringify(value));
const types={html:'text/html; charset=utf-8',mjs:'text/javascript; charset=utf-8',png:'image/png',
    svg:'image/svg+xml',json:'application/json',jsonl:'application/x-ndjson',csv:'text/csv; charset=utf-8',
    gz:'application/gzip',log:'text/plain; charset=utf-8'};
function file(res,filename,type){
    const st=statSync(filename);
    if(!st.isFile())return json(res,404,{error:'文件不存在'});
    res.writeHead(200,{'Content-Type':type,'Content-Length':st.size,'Cache-Control':'no-store',
        'X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'self'; object-src 'none'; base-uri 'none'"});
    createReadStream(filename).on('error',()=>res.destroy()).pipe(res);
}
const launch = opts => {
    const runId='web-'+new Date().toISOString().replace(/[:.]/g,'-').toLowerCase()+'-'+randomUUID().slice(0,8);
    const child=fork('scripts/reproduce.mjs',['--city',opts.city,'--route',opts.route,'--mode',opts.mode,
        '--rounds',String(opts.rounds),'--run-id',runId],{stdio:['ignore','inherit','inherit','ipc'],windowsHide:true});
    active={child,city:opts.city,runId};
    const task=active;
    child.once('exit',()=>{if(active===task)active=null;});
    child.once('error',()=>{if(active===task)active=null;});
    return {city:opts.city,runId};
};
async function body(req){
    let data='';
    for await(const part of req){
        data+=part;
        if(data.length>4096)throw new Error('请求过长');
    }
    return JSON.parse(data||'{}');
}
const server=createServer(async(req,res)=>{
    try {
        const port=server.address().port;
        const origin='http://127.0.0.1:'+port;
        if(req.headers.host!==new URL(origin).host)return json(res,403,{error:'仅接受回环实验台地址'});
        const path=new URL(req.url,origin).pathname;
        if(req.method==='GET'){
            if(path==='/'||path==='/workbench')return file(res,'web/workbench.html',types.html);
            if(path==='/workbench.mjs')return file(res,'web/workbench.mjs',types.mjs);
            if(path==='/api/index')return json(res,200,{cities:profiles(),results:index(),
                active:active&&{city:active.city,runId:active.runId},defaultResult:historical});
            const m=/^\/evidence\/([^/]+)\/([^/]+)\/(.+)$/.exec(path);
            if(m&&slug.test(m[1])&&slug.test(m[2])){
                const [,city,id,tail]=m;
                const segments=tail.split('/');
                const ext=tail.split('.').at(-1);
                const type=Object.hasOwn(types,ext)?types[ext]:null;
                const entry=index().find(r=>r.city===city&&r.runId===id);
                if(!entry||!type||segments.some(x=>!/^\w[\w.-]*$/.test(x)))return json(res,404,{error:'证据条目不存在'});
                const batch=realpathSync(join(root,city,id));
                const candidate=realpathSync(join(batch,...segments));
                const within=(parent,path)=>{
                    const rel=relative(parent,path);
                    return !isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+sep);
                };
                if(!within(batch,candidate)||!within(root,candidate)){
                    return json(res,403,{error:'无权读取此路径'});
                }
                return file(res,candidate,type);
            }
        }
        if(req.method==='POST'&&['/api/run','/api/cancel'].includes(path)){
            if(req.headers.origin!==origin||!req.headers['content-type']?.startsWith('application/json')){
                return json(res,403,{error:'只接受来自本地页面的 JSON 请求'});
            }
            const input=await body(req);
            if(path==='/api/cancel'){
                if(!active||input.runId!==active.runId)return json(res,404,{error:'此任务已结束或不存在'});
                if(active.child.connected)active.child.send({type:'cancel'});
                return json(res,202,{runId:input.runId,cancelling:true});
            }
            if(!input||Array.isArray(input)||Object.keys(input).some(k=>!['city','route','mode','rounds'].includes(k))){
                return json(res,400,{error:'无效运行字段'});
            }
            const opts=runOptions(input);
            if(active)return json(res,409,{city:active.city,runId:active.runId});
            return json(res,202,launch(opts));
        }
        return json(res,404,{error:'未找到页面'});
    }catch(error){
        if(res.headersSent){res.destroy();return;}
        return json(res,error.code==='ENOENT'?404:400,{error:error.message});
    }
});
server.listen(Number(process.env.SHANGHAI_WORKBENCH_PORT??4180),'127.0.0.1',()=>
    console.log(`http://127.0.0.1:${server.address().port}/workbench`));
function close(){
    if(active?.child.connected)active.child.send({type:'cancel'});
    server.close();
}
process.on('SIGINT',close);
process.on('SIGTERM',close);
