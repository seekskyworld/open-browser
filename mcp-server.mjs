import { t } from "./i18n.mjs";
import { Agent } from 'node:http';
import { readFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js';
import { checkAgentRequest } from './contract-validation.mjs';
import { OpenBrowserClient, OpenBrowserError } from './sdk.mjs';
import { tools } from './api-contract.mjs';
import { errorEnvelope, parameterDetails } from './error-envelope.mjs';

const {version} = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

export function createMcpServer() {
  const server = new Server({ name: 'open-browser', version }, { capabilities: { tools: {} } });
  let api;
  server.onclose = () => {
    api?.close();
    api = undefined;
  };
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    let args;
    try {
      const arguments_ = params.arguments ?? {};
      if (['createWorkspace', 'open'].includes(params.name) &&
          (typeof arguments_.name !== 'string' || !arguments_.name.trim()))
        throw new McpError(ErrorCode.InvalidParams, t("Supply a non-empty task name when creating an agent workspace."), {
          code: 'TASK_NAME_REQUIRED',
          details: parameterDetails('$.name', 'must be a non-empty string', {
            type: 'object', required: ['name'], properties: { name: { type: 'string' } },
          }),
        });
      args = checkAgentRequest(params.name, arguments_);
    } catch (error) {
      if (error instanceof McpError) throw error;
      const detail = errorEnvelope(error, 'invalid_params');
      throw new McpError(ErrorCode.InvalidParams, detail.message, {
        code: detail.code, ...(detail.details && { details: detail.details }),
      });
    }
    try {
      if (!api) {
        const client = server.getClientVersion();
        const clientName = client?.title?.trim() || client?.name?.trim() || 'MCP';
        // Bound idle sockets only. A query or cancellation must be able to
        // reach the service while long-running calls hold their connections.
        api = new OpenBrowserClient({
          agent: new Agent({ keepAlive:true, maxFreeSockets:4 }),
          agentName: process.env.OPEN_BROWSER_AGENT_NAME?.trim() || Array.from(clientName).slice(0, 80).join(''),
        });
      }
      const result = params.name === 'capabilities'
        ? await api.capabilities({signal}) : await api.call(params.name, args, {signal});
      if (params.name === 'captureVisual') {
        const { data, mimeType, ...geometry } = result;
        return { content: [{ type: 'image', mimeType, data }, { type: 'text', text: JSON.stringify(geometry) }] };
      }
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (error) {
      const detail = error instanceof OpenBrowserError
        ? errorEnvelope(error)
        : { code: 'CLIENT_ERROR', message: t("The local service call failed.") };
      return { isError: true, content: [{ type: 'text', text: JSON.stringify(detail) }] };
    }
  });
  return server;
}
