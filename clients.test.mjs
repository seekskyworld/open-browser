import { operations, toolRequest, resolveTool } from './api-contract.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { Agent, createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { agentMethods, OpenBrowserClient, OpenBrowserError, recoveryHints } from './sdk.mjs';

function decode(body) {
  const {method,params}=JSON.parse(body);
  assert.ok(agentMethods.includes(method));
  return resolveTool(method,params);
}

const projectDir = fileURLToPath(new URL('./', import.meta.url));

async function runCli(method, params, env) {
  const child = spawn(process.execPath, [path.join(projectDir, 'cli.mjs'), method], { env });
  const done = once(child, 'close');
  child.stdin.end(JSON.stringify(params));
  let output = '';
  let errors = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk; });
  return { status: (await done)[0], output, errors };
}

test('SDK, CLI and stdio MCP share the authenticated API and isolate host controls', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ob-client-'));
  // Stdio transports inherit only a limited environment. Resolve the same
  // isolated socket as the SDK and CLI, including when testing a Dev build.
  const mcpEnv = {
    OPEN_BROWSER_STATE_DIR: dir,
    OPEN_BROWSER_BUILD_PROFILE: process.env.OPEN_BROWSER_BUILD_PROFILE || 'stable',
    OPEN_BROWSER_PROFILE: process.env.OPEN_BROWSER_PROFILE || 'default',
  };
  const env = { ...process.env, ...mcpEnv };
  const locations = JSON.parse(execFileSync(process.execPath, [
    '--input-type=module', '-e',
    "import {socketPath,tokenPath} from './paths.mjs';console.log(JSON.stringify({socketPath,tokenPath}));",
  ], { cwd: projectDir, env, encoding: 'utf8' }));
  const calls = [];
  const eventWaits = new Map();
  const server = createServer(async (req, res) => {
    assert.equal(req.url, '/v1/call');
    assert.equal(req.method, 'POST');
    assert.equal(req.headers.authorization, 'Bearer test-agent');
    let body = '';
    for await (const chunk of req) body += chunk;
    const call = decode(body);
    calls.push(call);
    if (call.method === 'waitForEvent') {
      eventWaits.set(call.params.pageId, res);
      if (eventWaits.size === 8) {
        for (const [pageId, response] of eventWaits)
          response.end(JSON.stringify({result:{pageId}}));
      }
      return;
    }
    if (call.method==='observe' && call.params.expand?.includes('screenshot'))
      return res.end(JSON.stringify({result:{text:'Report',screenshot:{frameId:'mock',data:'YWJj',mimeType:'image/png'}}}));
    const reply = call.method === 'getOperation'
      ? { error: { code: 'NOT_FOUND', message: '找不到此操作。', details: { path: '$.operationId', reason: 'must identify an existing operation', example: { operationId: 'example' } } } }
      : { result: { echo: call } };
    res.writeHead(reply.error ? 404 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply));
  });
  const mcp = new Client({ name: 'open-browser-test', title: '核验助手', version: '0.1.0' });
  try {
    await mkdir(path.dirname(locations.tokenPath), { recursive: true });
    await writeFile(locations.tokenPath, 'test-agent\n', { mode: 0o600 });
    server.listen(locations.socketPath);
    await once(server, 'listening');
    const sdk = new OpenBrowserClient(locations);
    const handle = { workspaceId: 'workspace', pageId: 'page' };
    const sdkResult = await sdk.observe(handle);
    const cliResult = await runCli('observe', handle, env);
    assert.equal(cliResult.status, 0, cliResult.errors);
    assert.deepEqual(JSON.parse(cliResult.output), sdkResult);

    await mcp.connect(new StdioClientTransport({
      command: process.execPath, args: [path.join(projectDir, 'mcp.mjs')],
      env: mcpEnv,
    }));
    const pkg = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));
    assert.equal(mcp.getServerVersion().version, pkg.version);
    const listing = await mcp.listTools();
    assert.deepEqual(listing.tools.map(tool=>tool.name),['open','observe','act','workspace','page','files','activity']);
    const {tools}=await import('./api-contract.mjs');
    for (const describe of ['all','workflow','wait','spatial']) {
      const expected = await sdk.act({describe});
      const result = await mcp.callTool({name:'act',arguments:{describe}});
      assert.deepEqual(JSON.parse(result.content[0].text),expected);
      const cli = await runCli('act',{describe},env);
      assert.deepEqual(JSON.parse(cli.output),expected);
    }
    await assert.rejects(mcp.callTool({name:'act',arguments:{describe:'wait',actions:[]}}));
    const exposed=[];
    for(const tool of listing.tools) {
      const names=tool.inputSchema.properties.method?.enum;
      if(!names) {
        exposed.push(tool.name);
        assert.deepEqual(tool,tools.find(t=>t.name===tool.name));
        continue;
      }
      for(const method of names) {
        exposed.push(method);
        const reply=await mcp.callTool({name:tool.name,arguments:{method,describe:true}});
        assert.deepEqual(JSON.parse(reply.content[0].text),operations.find(t=>t.name===method));
      }
    }
    assert.deepEqual(exposed.sort(),operations.map(op=>op.name).sort());
    for(const args of [{method:'takeControl'},{method:'listDownloads'},{method:'closeWorkspace',params:[]},
        {method:'getWorkspace',describe:'true'},{method:'getWorkspace',params:{profileId:'missing-task'}},{method:'closeWorkspace',extra:true}])
      await assert.rejects(mcp.callTool({name:'workspace',arguments:args}));
    const observed = await mcp.callTool({ name: 'observe', arguments: handle });
    assert.deepEqual(JSON.parse(observed.content[0].text), sdkResult);
    assert.equal(calls.length, 3);

    for (const name of ['getWorkspace', 'createWorkspace', 'setCredential', 'takeControl', 'returnToAgent', 'keepDownload']) {
      assert.ok(!agentMethods.includes(name));
      await assert.rejects(sdk.call(name), { code: 'UNKNOWN_METHOD' });
      await assert.rejects(mcp.callTool({ name, arguments: {} }));
      assert.equal((await runCli(name, {}, env)).status, 1);
    }
    await assert.rejects(mcp.callTool({ name: 'observe', arguments: { workspaceId: 'missingPage' } }));
    assert.equal(calls.length, 3, 'forbidden clients and invalid tools must not reach the local API');

    for(const [name,method,params] of [
      ['workspace','getWorkspace',{}],['files','listDownloads',{workspaceId:handle.workspaceId}],
      ['activity','listConsole',handle],['page','canvasSnapshot',handle]
    ]) {
      const grouped=await mcp.callTool({name,arguments:{method,params}});
      assert.deepEqual(JSON.parse(grouped.content[0].text).echo,{method,params});
    }
    const expanded = await mcp.callTool({name:'observe',arguments:{...handle,brief:true,expand:['geometry','screenshot']}});
    assert.deepEqual(JSON.parse(expanded.content[0].text),{text:'Report',screenshot:{frameId:'mock'}});
    assert.deepEqual(expanded.content[1],{type:'image',mimeType:'image/png',data:'YWJj'});
    const filtered = {...handle, name:'Export', limit:20, frameControls:true,
      region:{x:0,y:0,width:400,height:300}};
    for (const [method, args] of [
      ['capabilities', {probeBrowser:true}],
      ['listOrdinaryTabs', {}],
      ['moveTabToWorkspace', {workspaceId:handle.workspaceId, tabId:'ordinary'}],
      ['observe', {...handle,brief:true,expand:['geometry','background']}],
      ['observe', {...handle,brief:true,area:'Billing'}],
      ['act', {observeBefore:true,...handle,brief:true,area:'Billing',operationId:'export-1',observeAfter:'delta',
        actions:[{kind:'click',ref:'export'},{kind:'wait',download:{state:'kept',filename:'report.csv'}}]}],
      ['observe', filtered], ['observe', {...handle, cursor:'next'}],
      ['listDownloads', {workspaceId:handle.workspaceId}],
      ['cancelDownload', {workspaceId:handle.workspaceId, downloadId:'file'}],
    ]) {
      const wire = toolRequest(method, args);
      const expected = await sdk.call(wire.method, wire.params);
      assert.deepEqual(JSON.parse((await runCli(wire.method, wire.params, env)).output), expected);
      const result = await mcp.callTool({name:wire.method, arguments:wire.params});
      assert.deepEqual(JSON.parse(result.content[0].text), expected);
    }

    const cliEnv = { ...env };
    for (const key of ['CODEX_SESSION_ID', 'CODEX_THREAD_ID', 'OPEN_BROWSER_AGENT_NAME']) delete cliEnv[key];
    const origins = ['https://example.org'];
    for (const [params, settings, expected] of [
      [{ name: 'CLI 任务' }, {}, 'CLI'],
      [{ name: 'Codex 任务' }, { CODEX_THREAD_ID: 'thread' }, 'Codex'],
      [{ name: '会话任务' }, { CODEX_SESSION_ID: 'session', OPEN_BROWSER_AGENT_NAME: '配置助手' }, '配置助手'],
      [{ name: '检查', allowedOrigins: origins, agentName: '子代理' }, { OPEN_BROWSER_AGENT_NAME: '配置助手' }, '子代理'],
    ]) {
      const created = await runCli('workspace', {method:'createWorkspace',params}, { ...cliEnv, ...settings });
      assert.equal(created.status, 0, created.errors);
      assert.deepEqual(JSON.parse(created.output).echo.params, { ...params, agentName: expected });
    }
    const namedSdk = new OpenBrowserClient({ ...locations, agentName: 'SDK 调用方' });
    await assert.rejects(namedSdk.workspace({method:'createWorkspace'}), { code: 'TASK_NAME_REQUIRED' });
    assert.equal((await namedSdk.workspace({method:'createWorkspace', params:{name:'SDK 任务'}})).echo.params.agentName, 'SDK 调用方');
    assert.equal((await namedSdk.workspace({method:'createWorkspace', params:{ name: '测试任务', agentName: 'SDK 子代理' }})).echo.params.agentName, 'SDK 子代理');
    const inferred = await mcp.callTool({name:'workspace', arguments:{method:'createWorkspace',params:{ name: 'MCP 任务' }}});
    assert.equal(JSON.parse(inferred.content[0].text).echo.params.agentName, '核验助手');
    const options = { agentName: 'MCP 子代理', name: '测试', allowedOrigins: origins };
    const selected = await mcp.callTool({name:'workspace', arguments:{method:'createWorkspace',params:options}});
    assert.deepEqual(JSON.parse(selected.content[0].text).echo.params, options);
    await assert.rejects(mcp.callTool({name:'workspace', arguments:{method:'createWorkspace',params:{ agentName: 34 }}}), error =>
      error.data?.details?.path === '$.name' && error.data.details.example.name === 'example');

    const fallbackMcp = new Client({ name: 'integration-client', version: '1.0.0' });
    try {
      await fallbackMcp.connect(new StdioClientTransport({
        command: process.execPath, args: [path.join(projectDir, 'mcp.mjs')], env: mcpEnv,
      }));
      const result = await fallbackMcp.callTool({name:'workspace', arguments:{method:'createWorkspace',params:{ name: '回退任务' }}});
      assert.equal(JSON.parse(result.content[0].text).echo.params.agentName, 'integration-client');
    } finally { await fallbackMcp.close(); }

    const params = {
      ...handle, documentId: 'doc', controlGeneration: 'lease', operationId: 'op',
      actions: [{ kind: 'fillCredential', ref: 'r1', credentialRef: 'account' }],
    };
    const submitted = await mcp.callTool({ name: 'act', arguments: params });
    assert.deepEqual(JSON.parse(submitted.content[0].text).echo, { method: 'act', params });
    const failed = await mcp.callTool({name:'activity', arguments:{method:'getOperation',params:{ workspaceId: 'workspace', operationId: 'missing' }}});
    assert.equal(failed.isError, true);
    assert.equal(JSON.parse(failed.content[0].text).code, 'NOT_FOUND');
    assert.equal(JSON.parse(failed.content[0].text).details.path, '$.operationId');
    const cliFailure = await runCli('activity', {method:'getOperation',params:{ workspaceId: 'workspace', operationId: 'missing' }}, env);
    assert.equal(cliFailure.status, 1);
    assert.equal(JSON.parse(cliFailure.errors).error.code, 'NOT_FOUND');
    assert.equal(JSON.parse(cliFailure.errors).error.details.path, '$.operationId');
    const pages = Array.from({length:8}, (_, index) => 'page-' + index);
    const notifications = await Promise.all(pages.map(pageId => mcp.callTool({name:'activity',
      arguments:{method:'waitForEvent',params:{workspaceId:'work', pageId, kind:'dialog', after:0}}}, undefined, {timeout:3000})));
    assert.deepEqual(notifications.map(result => JSON.parse(result.content[0].text).pageId), pages);
  } finally {
    await mcp.close();
    if (server.listening) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('SDK methods match the wire contract and discovery does not need a service', async () => {
  const sdk = new OpenBrowserClient({socketPath:'unused',tokenPath:'unused'});
  assert.deepEqual(Object.getOwnPropertyNames(OpenBrowserClient.prototype).sort(),
    ['constructor','call','close',...agentMethods].sort());
  for (const operation of operations) {
    const {method,params} = toolRequest(operation.name);
    assert.deepEqual(resolveTool(method, params), {method:operation.name, params:{}});
    if (method === operation.name) continue;
    assert.deepEqual(await sdk[method]({...params,describe:true}),operation);
    await assert.rejects(sdk.call(operation.name), {code:'UNKNOWN_METHOD'});
  }
  await assert.rejects(sdk.workspace({method:'getOperation'}),{code:'INVALID_PARAMS'});
  await assert.rejects(sdk.activity({method:'capabilities'}),{code:'SERVICE_UNAVAILABLE'});
  sdk.close();
});

test('act with observeBefore submits one bounded request and getOperation can wait for its receipt', async () => {
  const calls = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = decode(body);
    calls.push(request);
    const result = request.method === 'act'
      ? { observation: { documentId: 'doc', controlGeneration: 'gen', elements: [] },
          receipt: { operationId: request.params.operationId, state: 'completed', completedSteps: 1 } }
      : { operationId: request.params.operationId, state: 'completed', completedSteps: 1 };
    res.writeHead(200, {'content-type':'application/json'});
    res.end(JSON.stringify({result}));
  });
  const dir = await mkdtemp(path.join(tmpdir(), 'ob-roundtrip-'));
  const env = {...process.env, OPEN_BROWSER_STATE_DIR:dir};
  const locations = JSON.parse(execFileSync(process.execPath, ['--input-type=module','-e',
    "import {socketPath,tokenPath} from './paths.mjs';console.log(JSON.stringify({socketPath,tokenPath}));"],
    {cwd:projectDir, env, encoding:'utf8'}));
  try {
    await mkdir(path.dirname(locations.tokenPath), {recursive:true});
    await writeFile(locations.tokenPath, 'test-agent\n', {mode:0o600});
    server.listen(locations.socketPath);
    await once(server, 'listening');
    const sdk = new OpenBrowserClient(locations);
    const page = {workspaceId:'workspace',pageId:'page'};
    const result = await sdk.act({observeBefore:true, ...page, operationId:'one-request', waitMs:3000, observeAfter:'delta',
      actions:[{kind:'click',ref:'button'}]});
    assert.equal(result.receipt.state, 'completed');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'act');
    const receipt = await sdk.activity({method:'getOperation', params:{workspaceId:'workspace', operationId:'one-request', waitMs:3000}});
    assert.equal(receipt.state, 'completed');
    assert.equal(calls.length, 2);
    assert.equal(calls[1].params.waitMs, 3000);
    sdk.close();
  } finally {
    if (server.listening) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    await rm(dir, {recursive:true,force:true});
  }
});


test('SDK queries and cancellations reach the service while four receipt waits are outstanding', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ob-pool-'));
  const { socketPath, tokenPath } = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e',
    "import {socketPath,tokenPath} from './paths.mjs';console.log(JSON.stringify({socketPath,tokenPath}));"],
    {cwd:projectDir, env:{...process.env, OPEN_BROWSER_STATE_DIR:dir}, encoding:'utf8'}));
  const held = new Map();
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const {method, params} = decode(body);
    if (method === 'getOperation' && params.waitMs) {
      held.set(params.operationId, res);
      server.emit('held', params.operationId);
    } else {
      res.end(JSON.stringify({result:{method, waiting:held.size}}));
    }
  });
  const api = new OpenBrowserClient({socketPath, tokenPath});
  const injected = new Agent({keepAlive:true, maxSockets:1});
  const custom = new OpenBrowserClient({socketPath, tokenPath, agent:injected});
  const signal = AbortSignal.timeout(5000);
  try {
    await mkdir(path.dirname(tokenPath), {recursive:true});
    await writeFile(tokenPath, 'agent\n', {mode:0o600});
    server.listen(socketPath);
    await once(server, 'listening');

    const polls = [];
    for (let i = 0; i < 4; i++) {
      const active = once(server, 'held', {signal});
      polls.push(api.activity({method:'getOperation', params:{workspaceId:'w', operationId:String(i), waitMs:10000}}));
      await active;
    }
    const drained = Promise.allSettled(polls);
    for (const method of ['getWorkspace', 'cancelOperation', 'getOperation']) {
      const params = method === 'getWorkspace' ? {} : {workspaceId:'w', operationId:'0'};
      const wire = toolRequest(method,params);
      assert.deepEqual(await api.call(wire.method, wire.params, {signal}), {method, waiting:4});
    }

    const excess = api.activity({method:'getOperation', params:{workspaceId:'w', operationId:'queued', waitMs:10000}});
    const rejected = assert.rejects(excess, {code:'RESPONSE_LOST'});
    api.close();
    await rejected;
    assert.ok((await drained).every(outcome => outcome.status === 'rejected'));
    assert.equal(held.has('queued'), false);

    // A caller-supplied pool serves both kinds of requests and controls its own concurrency.
    const active = once(server, 'held', {signal});
    const poll = custom.activity({method:'getOperation', params:{workspaceId:'w', operationId:'custom', waitMs:10000}});
    const pollClosed = assert.rejects(poll, {code:'RESPONSE_LOST'});
    await active;
    const read = custom.workspace({method:'getWorkspace'});
    const readClosed = assert.rejects(read, {code:'RESPONSE_LOST'});
    while (!Object.keys(injected.requests).length) await setImmediate(undefined, {signal});
    custom.close();
    await Promise.all([pollClosed, readClosed]);
    assert.equal((await custom.workspace({method:'getWorkspace'})).method, 'getWorkspace');
  } finally {
    api.close();
    custom.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(dir, {recursive:true, force:true});
  }
});

test('33 operations use exclusive open, action, event and workspace forms', async () => {
  const {checkAgentRequest}=await import('./contract-validation.mjs');
  assert.equal(operations.length,33);
  for (const method of ['openPage','listWorkspaces','runWorkflow','observeAndAct','eventCursor','diagnoseOperation']) {
    assert.throws(()=>toolRequest(method),{code:'UNKNOWN_METHOD'});
    assert.throws(()=>checkAgentRequest(method,{}),{code:'unknown_method'});
  }
  const ws={workspaceId:'w'}, url='https://example.org';
  const task={...ws,pageId:'p',operationId:'op'};
  const ids={documentId:'doc',controlGeneration:'g'};
  const actions=[{kind:'click',ref:'button'}];
  const step={kind:'click',target:{role:'button',name:'Save'}};
  const workflow={version:1,origin:url,steps:[step]};
  const invalid=(method,params)=>assert.throws(()=>checkAgentRequest(method,params),{code:'invalid_params'});
  for (const input of [{name:'new',url},{...ws,url}]) checkAgentRequest('open',input);
  for (const input of [{url},{...ws,name:'new',url},{...ws,url,allowedOrigins:[url]}]) invalid('open',input);
  checkAgentRequest('getWorkspace',{});
  checkAgentRequest('getWorkspace',{...ws,profileId:'default'});
  invalid('getWorkspace',{profileId:'default'});
  checkAgentRequest('listEvents',{...ws,cursorOnly:true});
  invalid('listEvents',{...ws,cursorOnly:true,after:1});
  for(const variant of [{...ids,actions},{...ids,workflow},{actions,observeBefore:true,brief:true,waitMs:100}])
    checkAgentRequest('act',{...task,...variant});
  for(const variant of [{actions},{...ids,actions,observeBefore:true},{...ids,actions,workflow},
      {actions,observeBefore:true,bindings:{}},{...ids,workflow:{...workflow,steps:[{...step,key:'Enter'}]}},
      {...ids,actions:[{kind:'wait',text:'Saved',url}]}]) invalid('act',{...task,...variant});
});

test('act discovery is compact, offline and never executes a mixed request', async () => {
  const {tools} = await import('./api-contract.mjs');
  const {validator,checkAgentRequest} = await import('./contract-validation.mjs');
  const catalog = tools.find(t => t.name==='act');
  const accepts = validator.getValidator(catalog.inputSchema);
  const sdk = new OpenBrowserClient({socketPath:'unused',tokenPath:'unused'});
  const full = await sdk.act({describe:'all'});
  assert.deepEqual(full, operations.find(op => op.name==='act'));
  assert.ok(JSON.stringify(catalog).length < JSON.stringify(full).length * 0.6);
  const ids = {workspaceId:'w',pageId:'p',operationId:'op',documentId:'d',controlGeneration:'g',waitMs:3000};
  const workflow = {version:1,origin:'https://example.org',steps:[{kind:'click',target:{role:'button',name:'Save'}}]};
  const requests = [{...ids,workflow}];
  for (const action of [{kind:'spatial',frameId:'frame',action:{type:'click',x:1,y:2}},
    {kind:'wait',text:'Saved'}, {kind:'click',ref:'save'}]) {
    const request = {...ids,actions:[action]};
    requests.push(request);
    if (action.kind==='click') continue;
    const detail = await sdk.act({describe:action.kind});
    assert.equal(detail.name,'actions[]');
    assert.ok(validator.getValidator(detail.inputSchema)(action).valid);
    assert.throws(()=>checkAgentRequest('act',{...ids,actions:[{kind:action.kind}]}),{code:'invalid_params'});
  }
  const flow = await sdk.act({describe:'workflow'});
  assert.ok(validator.getValidator(flow.inputSchema)(requests[0]).valid);
  for (const request of requests) {
    assert.ok(accepts(request).valid);
    checkAgentRequest('act',request);
  }
  for (const describe of ['all','wait','workflow','spatial']) {
    assert.ok(accepts({describe}).valid);
    const mixed = {describe,...requests[0]};
    assert.equal(accepts(mixed).valid,false);
    await assert.rejects(sdk.act(mixed),{code:'INVALID_PARAMS'});
  }
  for(const describe of ['constructor','__proto__',true,null,['wait']])
    await assert.rejects(sdk.act({describe}),{code:'INVALID_PARAMS'});
  for(const waitMs of [0,10001,0.5])
    assert.throws(()=>checkAgentRequest('act',{...requests[0],waitMs}),{code:'invalid_params'});
  sdk.close();
});

test('act errors identify the failed step without suggesting unrelated writes or echoing inputs', async () => {
  const {checkAgentRequest} = await import('./contract-validation.mjs');
  const ids = {workspaceId:'w',pageId:'p',documentId:'d',controlGeneration:'g',operationId:'test'};
  const click = {kind:'click',ref:'valid'};
  for(const [extra,path,hint] of [
    [{actions:[click,{kind:'press',ref:'private-value'}]},'$.actions[1]',/key/],
    [{actions:[{kind:'wait',text:'private-value',url:'https://example.org'}]},'$.actions[0]',/describe.*wait/],
    [{actions:[{kind:'spatial',action:{type:'private-value'},frameId:'f'}]},'$.actions[0]',/describe.*spatial/],
    [{actions:[{kind:'private-value'}]},'$.actions[0]',/kind/],
    [{workflow:{steps:[]}},'$.workflow',/describe.*workflow/],
    [{actions:[click],waitMs:10001},'$.waitMs',/10000/],
    [{actions:[click],documentId:undefined},'$.documentId',/Required/],
    [{actions:[]},'$.actions',/1 to 32/],
    [{actions:[click],observeBefore:true},'$.documentId',/Omit/],
  ]) assert.throws(()=>checkAgentRequest('act',{...ids,...extra}),error=>{
    assert.equal(error.code,'invalid_params');
    assert.equal(error.details.path,path);
    assert.match(error.details.reason,hint);
    assert.doesNotMatch(JSON.stringify(error.details),/upload|private-value/);
    return true;
  });
});
