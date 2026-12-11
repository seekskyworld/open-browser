#!/usr/bin/env node
import { t } from "./i18n.mjs";
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { createMcpServer } from './mcp-server.mjs';
import { readBodyText } from './request-body.mjs';
import { tokenPath } from './paths.mjs';

const host = process.env.OPEN_BROWSER_MCP_HTTP_HOST || '127.0.0.1';
const port = Number(process.env.OPEN_BROWSER_MCP_HTTP_PORT || 9239);
if (!['127.0.0.1', '::1'].includes(host)) throw new Error(t("The MCP HTTP server must bind to a loopback address."));
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(t("Invalid OPEN_BROWSER_MCP_HTTP_PORT."));

async function readToken() {
  const configured = process.env.OPEN_BROWSER_MCP_HTTP_TOKEN?.trim();
  if (configured) return configured;
  try { return (await readFile(tokenPath, 'utf8')).trim(); } catch { return ''; }
}

const sessions = new Map();
const server = createServer(async (req, res) => {
  if (req.url !== '/mcp') { res.writeHead(404).end(); return; }
  const token = await readToken();
  const authorization = req.headers.authorization || '';
  if (!token || authorization !== `Bearer ${token}`) {
    res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'unauthorized' }));
    return;
  }
  const sessionId = req.headers['mcp-session-id'];
  let session = sessions.get(sessionId);
  if ((sessionId !== undefined || req.method === 'DELETE') && !session) {
    res.writeHead(404).end();
    return;
  }
  if (req.method === 'DELETE') {
    sessions.delete(sessionId);
    await session.mcp.close().catch(() => {});
    res.writeHead(204).end();
    return;
  }
  if (!['POST', 'GET'].includes(req.method)) { res.writeHead(405, { allow: 'GET, POST, DELETE' }).end(); return; }
  let body;
  try {
    if (req.method === 'POST') {
      const text = await readBodyText(req, 1024 * 1024);
      if (text) body = JSON.parse(text);
    }
  } catch {
    res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'invalid_json' }));
    return;
  }
  if (!session) {
    if (req.method !== 'POST' || !isInitializeRequest(body)) {
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'initialize_required' }));
      return;
    }
    const mcp = createMcpServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: id => { sessions.set(id, session); },
    });
    session = { mcp, transport };
    transport.onclose = () => { if (transport.sessionId) sessions.delete(transport.sessionId); };
    await mcp.connect(transport);
  }
  try {
    await session.transport.handleRequest(req, res, body);
  } catch (error) {
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'mcp_server_error' }));
  }
});

server.listen(port, host, () => console.error(`open-browser MCP HTTP listening on http://${host}:${port}/mcp`));
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
  server.close();
  void Promise.allSettled([...sessions.values()].map(session => session.mcp.close()))
    .finally(() => { server.closeAllConnections(); });
});
