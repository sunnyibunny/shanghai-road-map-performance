export const WORKFLOW_STAGES=Object.freeze([
    'preflight','artifacts','service','sampling','validation','summary','cleanup'
]);
const terminalPhaseStates=new Set(['done','partial','failed','cancelled']);
const terminalRunStates=new Set(['completed','partial','failed','cancelled']);

export function initialWorkflow(){
    return {modelVersion:1,currentStage:-1,stages:{},status:'running',finished:false,events:[]};
}

export function transitionWorkflow(previous,event){
    const state={...previous,stages:{...previous.stages},events:[...previous.events]};
    if(state.finished)throw new Error('Workflow is already terminal');
    if(event?.type==='phase'){
        const index=WORKFLOW_STAGES.indexOf(event.name);
        if(index<0)throw new Error('Unknown workflow stage '+event.name);
        if(event.status==='running'){
            if(state.stages[event.name])throw new Error('Workflow stage already exists: '+event.name);
            if(state.currentStage<0){
                if(index!==0)throw new Error('Workflow must start with preflight');
            }else{
                const currentName=WORKFLOW_STAGES[state.currentStage];
                const currentStatus=state.stages[currentName]?.status;
                if(!terminalPhaseStates.has(currentStatus))throw new Error('Previous workflow stage is still active');
                const recovering=index===WORKFLOW_STAGES.length-1&&['failed','cancelled'].includes(currentStatus);
                if(index!==state.currentStage+1&&!recovering)throw new Error('Illegal workflow stage transition');
                if(['failed','cancelled'].includes(currentStatus)&&!recovering)
                    throw new Error('Failed or cancelled workflow must enter cleanup');
            }
            state.currentStage=index;
            state.stages[event.name]={status:'running'};
        }else{
            if(!terminalPhaseStates.has(event.status))throw new Error('Unknown workflow phase outcome');
            if(index!==state.currentStage||state.stages[event.name]?.status!=='running')
                throw new Error('Only the active workflow stage can finish');
            state.stages[event.name]={status:event.status};
        }
        state.events.push({type:'phase',name:event.name,status:event.status});
        assertWorkflowInvariant(state);
        return state;
    }
    if(event?.type==='finish'){
        if(!terminalRunStates.has(event.status))throw new Error('Unknown final workflow status');
        if(state.currentStage!==WORKFLOW_STAGES.length-1||state.stages.cleanup?.status!=='done')
            throw new Error('Workflow cannot finish before cleanup completes');
        if(Object.values(state.stages).some(x=>x.status==='running'))throw new Error('Workflow has a running stage');
        if(!Number.isInteger(event.expected)||event.expected<1||event.expected>30||
           !Number.isInteger(event.accepted)||event.accepted<0||event.accepted>event.expected)
            throw new Error('Invalid accepted/expected round counts');
        if(event.serviceStopped===false)throw new Error('Measurement service is still running');
        if(event.lockHeld!==false)throw new Error('Measurement lock is still held');
        if(event.status==='completed'){
            if(event.accepted!==event.expected)throw new Error('Completed workflow lacks all expected samples');
            if(WORKFLOW_STAGES.some(name=>state.stages[name]?.status!=='done'))
                throw new Error('Completed workflow contains a non-success stage');
        }
        if(event.status==='cancelled'&&!Object.values(state.stages).some(x=>x.status==='cancelled'))
            throw new Error('Cancelled workflow has no cancelled stage');
        if(event.status==='partial'&&event.accepted<1)throw new Error('Partial workflow has no accepted samples');
        state.status=event.status;
        state.finished=true;
        state.terminal={status:event.status,accepted:event.accepted,expected:event.expected,
            serviceStopped:event.serviceStopped,lockHeld:event.lockHeld};
        state.events.push({type:'finish',...state.terminal});
        assertWorkflowInvariant(state);
        return state;
    }
    throw new Error('Unknown workflow event');
}

export function assertWorkflowInvariant(state){
    const present=Object.keys(state.stages);
    let prior=-1;
    for(const name of present){
        const index=WORKFLOW_STAGES.indexOf(name);
        if(index<=prior)throw new Error('Workflow stages are not ordered');
        if(state.stages[name].status==='running'&&index!==state.currentStage)
            throw new Error('A non-current workflow stage is running');
        prior=index;
    }
    if(present.length&&WORKFLOW_STAGES.indexOf(present.at(-1))!==state.currentStage)
        throw new Error('Current workflow stage does not match stage history');
    if(state.finished){
        if(state.status==='completed'&&state.terminal.accepted!==state.terminal.expected)
            throw new Error('Completed workflow violates sample-count invariant');
        if(state.status==='cancelled'&&state.terminal.status!=='cancelled')
            throw new Error('Cancelled workflow terminal state mismatch');
        if(state.terminal.serviceStopped===false||state.terminal.lockHeld!==false)
            throw new Error('Terminal workflow retained a service or measurement lock');
    }else if(state.status!=='running')throw new Error('Non-terminal workflow has terminal status');
    return true;
}

export function replayWorkflow(events){
    let state=initialWorkflow();
    for(const event of events)state=transitionWorkflow(state,event);
    return state;
}
