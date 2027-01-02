import { canNavigate } from './network-policy.mjs';
import {validExtraction} from './page-observation.mjs';
import { perform } from './action-execution.mjs';
// A template describes a site, semantic controls and success conditions. Runtime
// bindings refer to grants previously issued by the local service.
export const workflowOrigin=Symbol('workflowOrigin');
const stateTypes={checked:[true,false,'mixed'],pressed:[true,false,'mixed'],selected:[true,false],expanded:[true,false]};

function invalid() {
  throw Object.assign(new Error('invalid_workflow'),{code:'invalid_workflow'});
}
function fields(value,allowed) {
  if(!value || typeof value!=='object' || Array.isArray(value) ||
     Object.keys(value).some(key=>!allowed.includes(key))) invalid();
}
function string(value,limit) {
  if(typeof value!=='string' || !value.trim() || value.length>limit) invalid();
  return value;
}
function target(value,allowScope=true) {
  fields(value,allowScope ? ['role','name','within'] : ['role','name']);
  const {role,name,within}=value;
  return {role:string(role,80),name:string(name,160),...(within!==undefined && {within:target(within,false)})};
}

export function workflowRequest(params) {
  const {workflow,bindings={},workspaceId,pageId,documentId,controlGeneration,operationId,timeoutMs,waitMs}=params;
  fields(params,['workflow','bindings','workspaceId','pageId','documentId','controlGeneration','operationId','timeoutMs','waitMs']);
  if(timeoutMs!==undefined && (!Number.isInteger(timeoutMs) || timeoutMs<1 || timeoutMs>60000)) invalid();
  fields(workflow,['version','origin','steps']);
  if(![1,2].includes(workflow.version) || !Array.isArray(workflow.steps) || !workflow.steps.length || workflow.steps.length>32) invalid();
  const origin=URL.parse(workflow.origin);
  if(!origin || !['http:','https:'].includes(origin.protocol) || origin.origin!==workflow.origin) invalid();
  if(!bindings || typeof bindings!=='object' || Array.isArray(bindings)) invalid();
  const keys=new Set();
  const actions=workflow.steps.flatMap((step,index)=>{
    if(workflow.version===1 && !['click','press','upload','fillCredential','expect'].includes(step?.kind)) invalid();
    if(step?.kind==='extract' || step?.kind==='paginate') {
      const paging=step.kind==='paginate';
      fields(step,paging?['kind','extract','next','maxPages']:['kind','extract']);
      if(index!==workflow.steps.length-1) invalid();
      if(!validExtraction(step.extract)) invalid();
      const {mode,index:source=0,limit=100}=step.extract;
      const {scope='active',row=0,column=0,offset=0}=step.extract;
      const read={kind:'extract',extract:{mode,index:source,limit,scope,row,column,offset}};
      if(!paging) return read;
      if(!Number.isInteger(step.maxPages) || step.maxPages<2 || step.maxPages>10) invalid();
      const next={kind:'click',target:target(step.next),optionalNext:true};
      const firstChunk={kind:'extract',extract:{mode,index:source,limit,scope}};
      return [read,...Array.from({length:step.maxPages-1},()=>[next,firstChunk]).flat()];
    }
    const action={kind:step?.kind,target:target(step?.target)};
    switch(action.kind) {
      case 'fill':
      case 'select':
        fields(step,['kind','target','value']);
        if(typeof step.value!=='string' || step.value.length>(step.kind==='fill'?8192:256)) invalid();
        action.value=step.value;
        break;
      case 'setChecked':
        fields(step,['kind','target','checked']);
        if(typeof step.checked!=='boolean') invalid();
        action.checked=step.checked;
        break;
      case 'click':
        fields(step,['kind','target']);
        break;
      case 'press':
        fields(step,['kind','target','key']);
        if (typeof step.key !== 'string' || !step.key.length || step.key.length > 80) invalid();
        action.key = step.key;
        break;
      case 'fillCredential':
      case 'upload': {
        fields(step,['kind','target','binding']);
        const name=string(step.binding,80);
        if(!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(name) || !Object.hasOwn(bindings,name)) invalid();
        keys.add(name);
        action[action.kind==='upload'?'fileId':'credentialRef']=string(bindings[name],160);
        break;
      }
      case 'expect':
        fields(step,['kind','target','state','timeoutMs']);
        if(step.state!==undefined) fields(step.state,Object.keys(stateTypes));
        for(const [key,value] of Object.entries(step.state ?? {})) {
          if(!stateTypes[key].includes(value)) invalid();
        }
        if(step.timeoutMs!==undefined && (!Number.isInteger(step.timeoutMs) || step.timeoutMs<1 || step.timeoutMs>10000)) invalid();
        action.state=step.state ?? {};
        action.timeoutMs=step.timeoutMs ?? 5000;
        break;
      default: invalid();
    }
    return action;
  });
  if(actions.length>32) invalid();
  fields(bindings,[...keys]);
  return {workspaceId,pageId,documentId,controlGeneration,operationId,waitMs, ...(timeoutMs!==undefined && {timeoutMs}), [workflowOrigin]:origin.origin,actions};
}

// Calls ordinary observe and act execution inside the scheduler's existing
// workspace lane. Each write uses a newly published ref and current document.
export async function performWorkflow(service,ws,tab,params,op,fail) {
  const {receipt}=op;
  const origin=params[workflowOrigin];
  const check=()=>{
    if(op.cancel || op.controller.signal.aborted) fail('operation_cancelled');
    if(op.deadline !== undefined && Date.now() >= op.deadline) fail('run_timeout');
    service.requireControl(ws,params.controlGeneration,tab);
    if(!canNavigate(ws, origin) || URL.parse(tab.page.url())?.origin!==origin) fail('workflow_origin_changed');
  };
  receipt.state='running';
  receipt.phase='running';
  check();
  if(tab.documentId!==params.documentId) fail('stale_document');
  // Keep extracted content out of the durable operation journal.
  const pages=[],seen=new Set();
  let sourceDocument, stopReason;
  steps: for(let index=0; index<params.actions.length; index++) {
    let step=params.actions[index];
    if(step.kind==='extract') {
      const deadline=Date.now()+5000;
      let candidate;
      receipt.phase='verifying';
      for(;;) {
        check();
        const {data,documentId}=await service.observe(ws,tab,{extract:step.extract},true);
        check();
        const key=JSON.stringify([documentId,tab.page.url(),data.rows]);
        // Do not click again on a transient loading row or a repeated page.
        if(data.found && (!pages.length || (data.rows.length && !seen.has(key) && candidate===key))) {
          sourceDocument=documentId;
          pages.push(data);
          seen.add(key);
          receipt.completedSteps++;
          stopReason=data.truncated?'truncated':data.layer==='dialog'?'dialog':!data.rows.length?'empty':undefined;
          if(stopReason) break steps;
          break;
        }
        candidate=data.found?key:undefined;
        if(Date.now()>=deadline) {
          if(!pages.length) fail('wait_timeout');
          stopReason='unconfirmed';
          sourceDocument=documentId;
          break steps;
        }
        await new Promise(resolve=>setTimeout(resolve,100));
      }
      continue;
    }
    const next=params.actions[index+1];
    // Normalized locators include the scope. Share a fresh binding only between
    // an assertion and its immediately following press, never across a write.
    const pair=step.kind==='expect' && next?.kind==='press' &&
      JSON.stringify(step.target)===JSON.stringify(next.target);
    const deadline=Date.now()+(step.timeoutMs ?? 0);
    let view,element,probe;
    for(;;) {
      check();
      probe = pair || step.kind==='press' ? {} : undefined;
      view=await service.observe(ws,tab,{locator:step.target},step.kind==='expect' && !pair,probe);
      check();
      if(view.match.status==='ambiguous') fail('target_ambiguous');
      element=view.elements[0];
      if(step.kind!=='expect') {
        if(step.optionalNext) {
          if(view.documentId!==sourceDocument) fail('stale_document');
          if(view.foreground || !element) {
            stopReason=view.foreground?'dialog':'no_next';
            break steps;
          }
        }
        if(!element) fail('target_missing');
        break;
      }
      if(element && Object.entries(step.state).every(([k,v])=>element[k]===v)) break;
      if(Date.now()>=deadline) fail('wait_timeout');
      const remaining = Math.min(deadline-Date.now(), op.deadline === undefined ? Infinity : op.deadline-Date.now());
      if(remaining <= 0) fail('run_timeout');
      await new Promise(resolve=>setTimeout(resolve,Math.min(80,remaining)));
    }
    if(step.kind==='expect') {
      receipt.completedSteps++;
      receipt.phase='verifying';
      service.store.save(ws.owner,ws.id,op.digest,receipt);
      service.notify(ws);
      if(!pair) continue;
      check();
      step=params.actions[++index];
    }
    const {target,optionalNext,...action}=step;
    await perform(service,ws,tab,{documentId:view.documentId,controlGeneration:view.controlGeneration,
      actions:[{...action,ref:element.ref}]},op,{finalize:false,probe});
    if(['cancelled','failed','outcome_unknown'].includes(receipt.state)) return;
  }
  if(pages.length) {
    check();
    receipt.totalSteps=op.totalSteps=receipt.completedSteps;
    tab.actionObservation={operationId:receipt.operationId,generation:params.controlGeneration,
      documentId:sourceDocument,payload:{pages,stopReason:stopReason ?? (pages.length>1?'max_pages':'extracted')}};
  }
  receipt.state='completed';
  receipt.phase='completed';
}
