import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { agentMethods } from './api-contract.mjs';

test('MCP HTTP authenticates, isolates sessions, and serves queries and cancellations during waits', async () => {
  const state = await mkdtemp(path.join(tmpdir(), 'open-browser-mcp-http-'));
  const port = 19400 + Math.floor(Math.random() * 500);
  process.env.OPEN_BROWSER_STATE_DIR = state;
  process.env.OPEN_BROWSER_PROFILE = 'default';
  process.env.OPEN_BROWSER_BUILD_PROFILE = 'stable';
  const {socketPath, tokenPath} = await import('./paths.mjs');
  const env = { ...process.env, OPEN_BROWSER_MCP_HTTP_PORT: String(port), OPEN_BROWSER_MCP_HTTP_TOKEN:'test-token',
    OPEN_BROWSER_AGENT_NAME:'', OPEN_BROWSER_CLIENT_TOKEN_FILE:tokenPath };
  await writeFile(tokenPath, 'test-token\n', { mode: 0o600 });
  const pending = [];
  const sockets = [];
  let allWaiting;
  const waiting = new Promise(resolve => { allWaiting = resolve; });
  const backend = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const {method, params} = JSON.parse(body);
    if (method === 'getOperation') {
      pending.push(res);
      backend.emit('holding', params.operationId);
      if (pending.length === 4) allWaiting();
      return;
    }
    res.end(JSON.stringify({result:{agentName:params.agentName, socket:sockets.indexOf(req.socket),
      token: req.headers.authorization, waiting:pending.length}}));
  });
  backend.on('connection', socket => sockets.push(socket));
  backend.listen(socketPath);
  await once(backend, 'listening');
  const child = spawn(process.execPath, ['mcp-http.mjs'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const url = `http://127.0.0.1:${port}/mcp`;
  try {
    for (let i = 0; i < 100; i++) {
      try {
        const response = await fetch(url, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
        if (response.status === 401) break;
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const unauthorized = await fetch(url, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
    assert.equal(unauthorized.status, 401, stderr);
    const client = new Client({ name: 'open-browser-http-test', version: '0.1.0' });
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { authorization: 'Bearer test-token' } },
    });
    try {
      await client.connect(transport);
      const listing = await client.listTools();
      assert.deepEqual(listing.tools.map(tool => tool.name), agentMethods);
      const pkg = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));
      assert.equal(client.getServerVersion().version, pkg.version);
      const call = async (name, args = {}, caller = client) => {
        const result = await caller.callTool({name, arguments:args}, undefined, {timeout:3000});
        assert.ok(!result.isError, result.content[0].text);
        return JSON.parse(result.content[0].text);
      };
      const first = await call('createWorkspace', {name:'First'});
      assert.equal(first.agentName, 'open-browser-http-test');
      await writeFile(tokenPath, 'rotated\n');
      const next = await call('capabilities');
      assert.equal(next.socket, first.socket);
      assert.equal(next.token, 'Bearer rotated');

      const other = new Client({name:'second-agent', version:'1'});
      const otherTransport = new StreamableHTTPClientTransport(new URL(url), {
        requestInit:{headers:{authorization:'Bearer test-token'}},
      });
      try {
        await other.connect(otherTransport);
        const isolated = await call('createWorkspace', {name:'Second'}, other);
        assert.equal(isolated.agentName, 'second-agent');
        assert.notEqual(isolated.socket, first.socket);
        const closed = once(sockets[isolated.socket], 'close', {signal:AbortSignal.timeout(2000)});
        await otherTransport.terminateSession();
        await closed;
        assert.equal(sockets[first.socket].destroyed, false);
      } finally { await other.close(); }

      const held = Array.from({length:4}, (_, index) =>
        call('getOperation', {workspaceId:'work', operationId:'op-' + index, waitMs:10000}));
      const completed = Promise.allSettled(held);
      try {
        await Promise.race([waiting, completed.then(() => { throw new Error('Long polls ended before the control calls'); })]);
        assert.equal((await call('listWorkspaces')).waiting, 4);
        assert.equal((await call('cancelOperation', {workspaceId:'work', operationId:'op-0'})).waiting, 4);
      } finally {
        for (const response of pending.splice(0)) response.end(JSON.stringify({result:{}}));
      }
      assert.ok((await completed).every(result => result.status === 'fulfilled'));
      const sessionId = transport.sessionId;
      const active = once(backend, 'holding', {signal:AbortSignal.timeout(2000)});
      const finalWait = call('getOperation', {workspaceId:'work', operationId:'at-close', waitMs:10000})
        .then(() => 'completed', () => 'interrupted');
      await active;
      const closing = sockets.filter(socket => !socket.destroyed)
        .map(socket => once(socket, 'close', {signal:AbortSignal.timeout(2000)}));
      await transport.terminateSession();
      await Promise.all(closing);
      await client.close();
      assert.equal(await finalWait, 'interrupted');
      const deleted = await fetch(url, {method:'DELETE', headers:{authorization:'Bearer test-token', 'mcp-session-id':sessionId}});
      assert.equal(deleted.status, 404);
      const expired = await fetch(url, {method:'POST', headers:{authorization:'Bearer test-token',
        'content-type':'application/json', accept:'application/json, text/event-stream', 'mcp-session-id':sessionId},
        body:JSON.stringify({jsonrpc:'2.0', id:1, method:'initialize',
          params:{protocolVersion:'2025-03-26', capabilities:{}, clientInfo:{name:'closed',version:'1'}}})});
      assert.equal(expired.status, 404);

    } finally {
      await client.close().catch(() => {});
    }
  } finally {
    backend.closeAllConnections();
    await new Promise(resolve => backend.close(resolve));
    child.kill('SIGTERM');
    await once(child, 'close').catch(() => {});
    await rm(state, { recursive: true, force: true });
  }
});
