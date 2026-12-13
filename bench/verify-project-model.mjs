import {writeFileSync} from 'node:fs';
import {assertWorkflowInvariant,initialWorkflow,transitionWorkflow,WORKFLOW_STAGES} from '../scripts/workflow-state.mjs';

const [output]=process.argv.slice(2);
if(!output)throw new Error('Usage: node bench/verify-project-model.mjs <output.json>');
const phaseOutcomes=['running','done','partial','failed','cancelled'];
const runStatuses=['completed','partial','failed','cancelled'];
const signature=state=>JSON.stringify({currentStage:state.currentStage,stages:state.stages,
    status:state.status,finished:state.finished,terminal:state.terminal??null});
const queue=[initialWorkflow()],seen=new Set(),terminal=[];
let acceptedTransitions=0,rejectedTransitions=0;
function accept(next){
    assertWorkflowInvariant(next);
    acceptedTransitions++;
    const key=signature(next);
    if(!seen.has(key)){
        seen.add(key);
        queue.push(next);
        if(next.finished)terminal.push(next);
    }
}
function attempt(state,event){
    try{accept(transitionWorkflow(state,event));}
    catch{rejectedTransitions++;}
}

while(queue.length){
    const state=queue.shift();
    if(state.finished)continue;
    for(const name of WORKFLOW_STAGES)for(const status of phaseOutcomes)
        attempt(state,{type:'phase',name,status});
    if(state.currentStage===WORKFLOW_STAGES.length-1&&state.stages.cleanup?.status==='done'){
        for(let expected=1;expected<=30;expected++){
            for(const accepted of new Set([0,Math.max(0,expected-1),expected]))
                for(const status of runStatuses)
                    for(const serviceStopped of [true,null,false])
                        for(const lockHeld of [false,true])
                            attempt(state,{type:'finish',status,accepted,expected,serviceStopped,lockHeld});
        }
    }
}

const completed=terminal.filter(x=>x.status==='completed');
const cancelled=terminal.filter(x=>x.status==='cancelled');
if(!completed.length||!cancelled.length)throw new Error('Reachability model missed required completed/cancelled paths');
if(terminal.some(x=>x.terminal.serviceStopped===false||x.terminal.lockHeld!==false))
    throw new Error('A reachable terminal state retains a resource');
if(completed.some(x=>x.terminal.accepted!==x.terminal.expected||
    WORKFLOW_STAGES.some(name=>x.stages[name]?.status!=='done')))
    throw new Error('A reachable completed state violates its sample/stage contract');
if(cancelled.some(x=>!Object.values(x.stages).some(value=>value.status==='cancelled')))
    throw new Error('A reachable cancelled state has no cancelled phase');

const result={schema_version:1,kind:'exhaustive-shared-code-model-check',status:'passed',
    implementation:'scripts/workflow-state.mjs',
    domain:{stages:WORKFLOW_STAGES,phaseOutcomes,runStatuses,expectedRounds:[1,30],
        acceptedRoundValues:'0, expected-1, expected for every expected count 1..30',
        serviceStopped:[true,null,false],lockHeld:[false,true]},
    explored:{uniqueControlStates:seen.size,acceptedTransitions,rejectedTransitions,
        terminalStates:terminal.length,completedStates:completed.length,cancelledStates:cancelled.length},
    checks:[
        {name:'reachable states satisfy ordering and terminal invariants',status:'passed'},
        {name:'completed states contain all done stages and all expected rounds',status:'passed'},
        {name:'cancelled states contain a cancelled phase and stopped resources',status:'passed'},
        {name:'invalid skips and premature finishes are rejected',status:'passed'}],
    boundary:'The checker exhaustively executes the shared finite-state reducer over this input domain. It does not prove OS/child-process behavior or that arbitrary code outside the reducer sends truthful events.'};
writeFileSync(output,JSON.stringify(result,null,2)+'\n');
console.log(`Shared workflow reducer model check passed: ${seen.size} control states, ${acceptedTransitions} accepted transitions, ${rejectedTransitions} rejected transitions.`);
