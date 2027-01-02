import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {OutputStore} from './output-store.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { BrowserService } from './engine-service.mjs';
import { launchBrowser } from './control.mjs';
import {checkAgentRequest} from './contract-validation.mjs';
import {workflowRequest} from './site-workflow.mjs';

test('extract visible data, batch forms and stop at the last page',async t=>{
  const server=createServer((req,res)=>res.writeHead(200,{'content-type':'text/html'}).end(`
    <label>Query<input></label><label>Active<input type=checkbox></label>
    <label>Type<select><option>A</option><option>B</option></select></label>
    <table><tr><th>Order</th></tr><tr><td><span id="order">ABC</span>
    <span data-open-browser-private>secret</span><input type="password" value="password"></td></tr></table>
    <button onclick="setTimeout(()=>{order.textContent='DEF';this.disabled=true},180)">Next</button>
    <article>Welcome <b hidden>private</b></article><ul><li>One</li><li>Two</li></ul>
    <button onclick="this.title='done'">Save</button>`));
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close()});
  const origin='http://127.0.0.1:'+server.address().port;
  const browser=await launchBrowser();
  const service=new BrowserService(browser);
  const root=await mkdtemp(path.join(tmpdir(),'ob-extract-'));
  service.outputs=new OutputStore(root);
  t.after(()=>rm(root,{recursive:true,force:true}));
  t.after(async()=>{await service.shutdown();await browser.close()});
  const call=(method,args)=>service.call(method,args,'local');
  const {workspaceId}=await call('createWorkspace',{name:'Extract',allowedOrigins:[origin]});
  const {pageId}=await call('open',{workspaceId,url:origin+'/'});
  const page={workspaceId,pageId};
  const observe=params=>{
    checkAgentRequest('observe',{...page,...params});
    return call('observe',{...page,...params});
  };
  const before=await observe({});
  const batch={...page,documentId:before.documentId,controlGeneration:before.controlGeneration,waitMs:5000};
  const extract={mode:'table'};
  await assert.rejects(call('observeReadOnly',{...page,extract}),{code:'forbidden'});
  const data=await observe({extract});
  assert.deepEqual(data.data.rows,[['Order'],['ABC']]);
  assert.deepEqual((await observe({extract:{mode:'article'}})).data.rows,[['Welcome']]);
  assert.equal((await observe({extract:{mode:'list',limit:1}})).data.truncated,true);
  const act=async args=>{
    const input={...batch,operationId:randomUUID(),...args};
    checkAgentRequest('act',input);
    const result=await call('act',input);
    assert.equal(result.state,'completed',JSON.stringify(result));
    return result;
  };
  const save=before.elements.find(el=>el.name==='Save');
  const args={actions:[{kind:'click',ref:save.ref}]};
  assert.throws(()=>checkAgentRequest('act',{...batch,...args,operationId:randomUUID(),observeAfter:'auto'}));
  assert.ok((await act({...args,observeAfter:'full'})).observation);
  const first=await observe({extract:{mode:'list',limit:1}});
  assert.deepEqual((await observe({extract:{mode:'list',...first.data.next}})).data.rows,[['Two']]);
  const steps=[
    {kind:'fill',target:{role:'textbox',name:'Query'},value:'hello'},
    {kind:'select',target:{role:'combobox',name:'Type'},value:'B'},
    {kind:'setChecked',target:{role:'checkbox',name:'Active'},checked:true},
    {kind:'paginate',extract,next:{role:'button',name:'Next'},maxPages:3}
  ];
  const result=await act({workflow:{version:2,origin,steps}});
  assert.deepEqual(result.pages.map(p=>p.rows[1][0]),['ABC','DEF']);
  assert.equal(result.stopReason,'no_next');
  const tab=service.workspaces.get(workspaceId).pages.get(pageId);
  assert.deepEqual(await tab.page.evaluate(()=>[document.querySelector('input').value,document.querySelector('select').value,document.querySelector('input[type=checkbox]').checked]),['hello','B',true]);
  assert.ok(!JSON.stringify(service.store.get('local',workspaceId,result.operationId)).includes('ABC'));
  for(const format of ['json','csv']) {
    const input={...page,operationId:result.operationId,format};
    checkAgentRequest('exportDataset',input);
    const {output,rowCount}=await call('exportDataset',input);
    assert.equal(rowCount,4);
    const chunk=await call('readOutput',{workspaceId,outputId:output.id});
    const text=Buffer.from(chunk.data,'base64').toString();
    if(format==='json') assert.deepEqual(JSON.parse(text),result.pages);
    else assert.match(text,/"2","DEF"/);
  }
  // A different URL can legitimately show the same rows.
  await tab.page.evaluate(()=>{
    const next=document.querySelector('button');
    next.disabled=false;
    next.onclick=()=>{history.pushState({},'','?page=3'); next.disabled=true;};
  });
  const same=await act({workflow:{version:2,origin,steps:[steps.at(-1)]}});
  assert.deepEqual(same.pages.map(p=>p.rows[1][0]),['DEF','DEF']);
  await assert.rejects(call('exportDataset',{...page,operationId:result.operationId,format:'json'}),{code:'stale_observation'});
  await tab.page.evaluate(()=>{
    const next=document.querySelector('button');
    next.disabled=false;
    next.onclick=()=>{};
  });
  const partial=await act({timeoutMs:9000,waitMs:9500,workflow:{version:2,origin,steps:[steps.at(-1)]}});
  assert.equal(partial.stopReason,'unconfirmed');
  assert.equal(partial.pages.length,1);
  const ws=service.workspaces.get(workspaceId);
  service.setCredential(ws,{origin,credentialRef:'fixture',value:'LongPrivateValue'});
  await tab.page.evaluate(()=>{
    document.querySelector('article').textContent='x'.repeat(23996)+'LongPrivateValue';
  });
  const clipped=await observe({extract:{mode:'article'}});
  assert.ok(clipped.data.truncated && !JSON.stringify(clipped).includes('Long'));
  await tab.page.evaluate(()=>{
    document.body.insertAdjacentHTML('beforeend','<dialog><table><tr><td>Modal</td></tr></table></dialog>');
    document.querySelector('dialog').showModal();
  });
  const bg=await observe({extract:{mode:'table',scope:'background'}});
  assert.deepEqual(bg.data.rows,[['Order'],['DEF']]);
  const rest=await observe({extract:{mode:'article',scope:'background',...clipped.data.next}});
  assert.ok(!JSON.stringify(rest).includes('PrivateValue'));
  await tab.page.evaluate(()=>{
    document.querySelector('article').innerHTML='<input value="code: ABC"><select><option>Selected</option></select><span contenteditable>https://example.org/#/orders</span>';
  });
  const fields=await observe({extract:{mode:'article',scope:'all'}});
  assert.deepEqual(fields.data.rows,[['code: ABC Selected https://example.org/#/orders']]);
  await tab.page.evaluate(()=>{
    document.querySelector('article').textContent='https://example.org/?code=hidden1#access_token=hidden2 Bearer hidden3456 password=hidden4';
  });
  const masked=await observe({extract:{mode:'article',scope:'all'}});
  assert.match(masked.data.rows[0][0],/redacted/);
  assert.doesNotMatch(masked.data.rows[0][0],/hidden/);
  await tab.page.evaluate(()=>{
    const table=document.querySelector('table');
    table.innerHTML=Array.from({length:101},(_,i)=>'<tr><td>'+i+'</td></tr>').join('');
    document.body.insertAdjacentHTML('beforeend','<form>Order <textarea>value</textarea><input type=password value=secret></form>');
  });
  const background={mode:'table',scope:'background'};
  const large=await observe({extract:background});
  assert.deepEqual(large.data.next,{row:100});
  assert.deepEqual((await observe({extract:{...background,...large.data.next}})).data.rows,[['100']]);
  assert.deepEqual((await observe({extract:{mode:'form',scope:'background'}})).data.rows,[['Order value']]);
  await tab.page.evaluate(()=>{
    document.querySelector('table').innerHTML='<tr><td>'+('a'.repeat(24004))+'</td><td>last</td></tr>';
  });
  const long=await observe({extract:background});
  assert.deepEqual((await observe({extract:{...background,...long.data.next}})).data.rows,[['aaaa','last']]);
  const modal=await observe({extract});
  assert.equal(modal.data.layer,'dialog');
  assert.deepEqual(modal.data.rows,[['Modal']]);
  assert.throws(()=>checkAgentRequest('observe',{...page,extract,brief:true}));
  assert.throws(()=>workflowRequest({workflow:{version:2,origin,steps:[{...steps.at(-1),maxPages:11}]}}));
});

test('CSV exports quote text and neutralize spreadsheet formulas',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'ob-csv-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const store=new OutputStore(root), workspace=randomUUID();
  const rows=[[1,'=1+2',' \u200b@SUM(A1)','"a",b','ordinary']];
  const output=await store.publishDataset(workspace,'csv',[],rows);
  const chunk=await store.read(workspace,output.id);
  assert.equal(Buffer.from(chunk.data,'base64').toString(),
    '\uFEFF"1","\'=1+2","\' \u200b@SUM(A1)","""a"",b","ordinary"\r\n');
});
