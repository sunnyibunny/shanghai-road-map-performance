import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';

const [suite,mode,label,route='central',rounds=mode==='formal'?'10':'1',dpr='1',selection]=process.argv.slice(2);
const read=path=>JSON.parse(readFileSync(path));
const options=read('bench/followup-config.json');
const selected=suite==='integration'&&selection?read(selection).selected:null;
const matrix=selected?{base:selected.resolution?{resolution:'original'}:{},selected}:options[suite];
if(!matrix||!['pilot','formal','trace'].includes(mode)||!label||!['1','2'].includes(dpr)||
    (suite==='integration'&&(!matrix.selected||Array.isArray(matrix.selected)))) {
    throw new Error('Usage: node bench/followup.mjs A|B|C|expression|integration pilot|formal|trace label [route] [rounds] [1|2] [selection.json]');
}
const root=process.env.SHANGHAI_FOLLOWUP_RESULTS??'results/optimization-followup';
const env={...process.env,SHANGHAI_FULL_RESULTS:root,SHANGHAI_FOLLOWUP_MATRIX:JSON.stringify(matrix),
    SHANGHAI_FOLLOWUP_DPR:dpr};
const result=spawnSync(process.execPath,['bench/full-map.mjs',mode,label,route,rounds],{env,stdio:'inherit'});
if(result.error)throw result.error;
if(result.status===null)throw new Error('Batch terminated: '+result.signal);
const summary=spawnSync(process.execPath,['bench/followup-summary.mjs',root+'/'+label],{env,stdio:'inherit'});
process.exitCode=result.status||summary.status||0;
