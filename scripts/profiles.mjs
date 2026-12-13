import {readFileSync,readdirSync} from 'node:fs';
import {resolve,relative,isAbsolute} from 'node:path';

export const readJSON = file => JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));
export const slug = /^[a-z0-9][a-z0-9-]{0,62}$/;
function local(path) {
    const absolute=resolve(path);
    const rel=relative(process.cwd(),absolute);
    if(isAbsolute(rel)||rel.startsWith('..'))throw new Error('Profile path leaves project');
    return absolute;
}
export function profile(id) {
    if(!slug.test(id))throw new Error('Invalid city ID');
    const city=readJSON(`profiles/${id}/city.json`);
    if(city.id!==id||city.schema_version!==1||!city.label)throw new Error('Invalid city profile');
    const snapshot=local(city.snapshot);
    const scenes=local(city.scenes);
    const style=local(city.style);
    const tiles=local(city.tiles);
    if(!Array.isArray(readJSON(style))||!Number.isInteger(readJSON(tiles).maxzoom))throw new Error('Invalid shared style or tile schema');
    const data=readJSON(snapshot);
    if(!/^[a-f0-9]{64}$/.test(data.sha256)||!/^[\w.-]+\.osm\.pbf$/.test(data.file)||
       !data.license||!data.replication_timestamp_utc||!data.attribution||
       (data.url&&!data.url.startsWith('https://'))) throw new Error('Invalid snapshot metadata');
    const [west,south,east,north]=city.coverage??[];
    if(!(west>=-180&&east<=180&&west<east&&south>=-85&&north<=85&&south<north))throw new Error('Invalid coverage');
    const config=readJSON(scenes);
    for(const [name,v] of Object.entries(config.views)){
        const [x,y]=v.center;
        if(!slug.test(name)||!(x>=west&&x<=east&&y>=south&&y<=north&&v.zoom>=8&&v.zoom<=18)||
            !Array.isArray(v.required)||!v.required.length)throw new Error('Invalid view '+name);
    }
    for(const [name,views] of Object.entries(config.routes)){
        if(!slug.test(name)||views.length<2||views.some((v,i)=>!Object.hasOwn(config.views,v)||
            (i>0&&!(config.views[v].duration>0&&config.views[v].duration<=10000))))throw new Error('Invalid route '+name);
    }
    return {city,snapshot,scenes,style,tiles,data,config};
}
export function profiles() {
    return readdirSync('profiles',{withFileTypes:true}).filter(x=>x.isDirectory()&&slug.test(x.name)).map(x=>{
        const {city,config}=profile(x.name);
        return {id:city.id,label:city.label,routes:Object.keys(config.routes)};
    });
}
export function runOptions({city='shanghai',mode='smoke',route='central',rounds,runId,regression=false}={}) {
    const p=profile(city);
    const n=Number(rounds??(mode==='formal'?10:1));
    if(!['smoke','formal'].includes(mode)||!Object.hasOwn(p.config.routes,route)||!Number.isInteger(n)||
        n<1||n>30||(mode==='smoke'&&n!==1)||(runId&&!slug.test(runId))||(regression&&city!=='shanghai')) {
        throw new Error('Invalid batch options');
    }
    return {city,mode,route,rounds:n,runId,regression:Boolean(regression)};
}
