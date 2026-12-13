const $ = id=>document.getElementById(id);
const stages = {preflight:'预检',artifacts:'制品',service:'服务',sampling:'采样',validation:'校验',summary:'汇总',cleanup:'清理'};
const states = {running:'运行中',historical:'历史正式',completed:'已完成',partial:'部分完成',failed:'失败',cancelled:'已取消',
    done:'完成'};
let data;
let watch;
let displayed;
let selection='historical-c1';
const select = (el,values,selected)=>{
    const options=values.map(([id,text])=>new Option(text,id));
    if(options.length!==el.options.length || options.some((o,i)=>el.options[i].value!==o.value||el.options[i].text!==o.text)){
        el.replaceChildren(...options);
    }
    if(values.some(([id])=>id===selected))el.value=selected;
};
const routes=()=>select($('route'),(data.cities.find(c=>c.id===$('city').value)?.routes??[]).map(r=>[r,r]),$('route').value);
const error=text=>{ $('error').hidden=!text;$('error').textContent=text??''; };
async function post(path,payload){
    const res=await fetch('/api/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
    const value=await res.json();
    if(!res.ok&&res.status!==409)throw new Error(value.error??'任务请求失败');
    return value;
}
function redraw(){
    const cities=data.cities.map(c=>[c.id,c.label]);
    select($('city'),cities,$('city').value||'shanghai');
    select($('result-city'),cities,$('result-city').value||'shanghai');
    routes();
    const active=data.active;
    if(active)watch={...active};
    const current=watch&&data.results.find(r=>r.runId===watch.runId&&r.city===watch.city);
    const messages=current?`${states[current.status]} · ${stages[current.stage]??''} · 有效轮 ${current.progress.accepted}/${current.progress.expected} · 已采样 ${current.progress.observations}`:
        active?'任务正在启动':'当前没有运行的实验';
    if($('status').textContent!==messages)$('status').textContent=messages;
    const items=Object.entries(stages).map(([k,name])=>{
        const li=document.createElement('li');
        const phase=current?.stages?.[k]?.status;
        if(phase)li.dataset.state=phase;
        li.textContent=name+(phase?' · '+(states[phase]??phase):'');
        return li;
    });
    if(items.map(i=>i.textContent).join()!==[...$('phases').children].map(i=>i.textContent).join())$('phases').replaceChildren(...items);
    error(current?.error??current?.progress?.latestError);
    $('cancel').hidden=!active;
    $('submit').disabled=Boolean(active);
    if(current&&current.status!=='running'&&displayed!==current.runId){
        $('result-city').value=current.city;
        selection=current.runId;
        displayed=current.runId;
    }
    const itemsForCity=data.results.filter(r=>r.city===$('result-city').value);
    select($('result'),itemsForCity.map(r=>[r.runId,`${states[r.status]} · ${r.mode} · ${r.runId}`]),selection);
    const result=itemsForCity.find(r=>r.runId===$('result').value);
    const report=$('report');
    report.hidden=!result?.evidence.report;
    const base=result?`/evidence/${result.city}/${result.runId}/`:'';
    const url=result?.evidence.report?base+result.evidence.report:null;
    if(url&&report.getAttribute('src')!==url)report.src=url;
    const links={report:'离线 HTML',csv:'逐轮 CSV',summary:'配对 JSON',raw:'原始记录'};
    if($('downloads').dataset.key!==url){
        $('downloads').dataset.key=url??'';
        $('downloads').replaceChildren(...Object.entries(links).flatMap(([k,name])=>{
            if(!result?.evidence[k])return [];
            const a=document.createElement('a');
            a.href=base+result.evidence[k];a.download='';a.textContent=name;
            return [a];
        }));
    }
}
async function refresh(){
    try {const response=await fetch('/api/index'); if(!response.ok)throw new Error('批次索引读取失败'); data=await response.json(); redraw();}
    catch(e){error(e.message);}
}
$('city').addEventListener('change',routes);
$('mode').addEventListener('change',()=>{$('round-field').hidden=$('mode').value!=='formal';});
$('result-city').addEventListener('change',()=>{selection='';redraw();});
$('result').addEventListener('change',()=>{selection=$('result').value;redraw();});
$('run').addEventListener('submit',async e=>{
    e.preventDefault();$('submit').disabled=true;
    try{
        const mode=$('mode').value;
        watch=await post('run',{city:$('city').value,route:$('route').value,mode,rounds:mode==='smoke'?1:Number($('rounds').value)});
        await refresh();
    }catch(e){error(e.message);$('submit').disabled=false;}
});
$('cancel').addEventListener('click',async ()=>{
    try{if(data.active)await post('cancel',{runId:data.active.runId});}
    catch(e){error(e.message);}
});
await refresh();
setInterval(refresh,5000);
