import {readFileSync,writeFileSync} from 'node:fs';

const dir=process.argv[2];
if(!dir)throw new Error('Usage: node bench/l8-profile-export.mjs <profile-directory>');
const rows=readFileSync(`${dir}/runs.jsonl`,'utf8').trim().split(/\r?\n/).filter(Boolean).map(JSON.parse).filter(row=>row.ok);
if(!rows.length)throw new Error(`No successful profile runs in ${dir}`);

const frames=[],frameIds=new Map(),samples=[],weights=[],folded=new Map();let endValue=0;
const frameId=frame=>{
    const key=JSON.stringify(frame);
    if(frameIds.has(key))return frameIds.get(key);
    const id=frames.length;frameIds.set(key,id);frames.push({name:frame.name,file:frame.file,line:frame.line,col:frame.col});return id;
};
for(const row of rows)for(const sample of row.phaseSamples??[]){
    samples.push(sample.stack.map(frameId));weights.push(sample.weight);endValue+=sample.weight;
    const stack=sample.stack.map(frame=>`${frame.file}:${frame.name}:${frame.line}`).join(';');
    folded.set(stack,(folded.get(stack)??0)+sample.weight);
}
if(!samples.length)throw new Error(`No phase-cropped samples in ${dir}`);
writeFileSync(`${dir}/handoff.folded`,[...folded].map(([stack,weight])=>`${stack} ${weight}`).join('\n')+'\n');
writeFileSync(`${dir}/handoff.speedscope.json`,JSON.stringify({
    '$schema':'https://www.speedscope.app/file-format-schema.json',exporter:'shanghai-road-map-performance l8-profile-export',
    name:'GeoJSON index complete to main-thread road source metadata ready',activeProfileIndex:0,
    shared:{frames},profiles:[{type:'sampled',name:`Main renderer JS samples (${rows.length} cold runs)`,unit:'microseconds',
        startValue:0,endValue,samples,weights}]},null,2));
console.log(`Exported ${samples.length} samples from ${rows.length} runs to ${dir}`);
