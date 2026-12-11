#!/usr/bin/env node
import { locale, t } from "./i18n.mjs";
import { realpath, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { readBodyText } from './request-body.mjs';
import { socketPath, adminTokenPath } from './paths.mjs';
import { localRequest, agentMethods, OpenBrowserClient, OpenBrowserError } from './sdk.mjs';
import { errorEnvelope, parameterDetails } from './error-envelope.mjs';

function usage() {
  const commands = agentMethods.join(locale === 'zh-CN' ? '、' : ', ');
  const task = t("Page check");
  return `open-browser <method> [< params.json]

${t("Read a JSON object from stdin and write the result to stdout.")}
${t("Available methods: {0}", commands)}

${t("Quick start")}
  echo '{"url":"https://example.org","name":"${task}"}' | open-browser open
  echo '{"workspaceId":"WORKSPACE_ID","pageId":"PAGE_ID"}' | open-browser observe
  echo '{"workspaceId":"WORKSPACE_ID","operationId":"finish-UNIQUE-ID","keepPageIds":[]}' | open-browser finishWorkspace

  open-browser --json <method>   # ${t("Print {result} or {error} to stdout and exit nonzero on failure.")}
  open-browser session           # ${t("Read one JSON request per line until stdin closes.")}
  open-browser --schema          # ${t("Show method names and parameter schemas.")}
  open-browser skill             # ${t("Show the skill guide for this package.")}

  echo '{"name":"${task}","agentName":"${t("Research assistant")}"}' | node cli.mjs createWorkspace
  node cli.mjs listWorkspaces
  echo '{"workspaceId":"WORKSPACE_ID","url":"https://example.org"}' | node cli.mjs openPage

${t("Errors include code, message, optional details and nextAction. Parameter details contain a safe path, reason and minimal example. After a timeout, query getOperation with the original operationId.")}
${t("Local admin commands: {0}", 'admin.pair, admin.list, admin.grant, admin.revoke, admin.revokeClient, admin.clearHistory, admin.scheduler, admin.setPixelPermission')}
${t("Bind credentials in the local console. Use fillCredential and credentialRef for sign-in fields.")}
`;
}

export async function readParams(input = process.stdin) {
  if (input.isTTY) return {};
  const chunks = typeof input === 'string' || Buffer.isBuffer(input) ? [Buffer.from(input)] : input;
  let text;
  try { text = await readBodyText(chunks, 1024 * 1024); }
  catch (error) {
    if (error.code !== 'request_too_large') throw error;
    throw new OpenBrowserError('REQUEST_TOO_LARGE', t("Standard input exceeds 1 MiB."),
      parameterDetails('$', 'request body exceeds the 1 MiB limit'));
  }
  if (!text.trim()) return {};
  try { return JSON.parse(text); }
  catch { throw new OpenBrowserError('INVALID_JSON', t("Standard input must contain a JSON object."),
    parameterDetails('$', 'must contain one JSON object')); }
}

async function sessionMain() {
  const api = new OpenBrowserClient({ fallbackName: 'CLI session' });
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    for await (const line of input) {
      let id = null;
      let response;
      try {
        let frame;
        try { frame = JSON.parse(line); }
        catch { throw new OpenBrowserError('INVALID_JSON', t("Each line must be a JSON request."),
          parameterDetails('$', 'must contain one JSON request object')); }
        id = frame?.id ?? null;
        if (!(typeof id === 'string' || Number.isSafeInteger(id)) || typeof frame?.method !== 'string' || !frame.method ||
            (frame.params !== undefined && (!frame.params || typeof frame.params !== 'object' || Array.isArray(frame.params)))) {
          throw new OpenBrowserError('INVALID_PARAMS', t("A session request needs an id, a method and a params object."),
            parameterDetails('$', 'requires id, method and params fields'));
        }
        const result = await api.call(frame.method, frame.params ?? {});
        response = { id, result: result ?? null };
      } catch (error) {
        response = {id, error: errorDetail(error)};
      }
      if (!process.stdout.write(JSON.stringify(response) + '\n')) await once(process.stdout, 'drain');
    }
  } finally {
    input.close();
    api.close();
  }
}

function errorDetail(error) {
  return errorEnvelope(error, 'CLI_ERROR');
}

async function execute(args, paramsForRequest) {
  const jsonMode = args[0] === '--json';
  const [method, ...extra] = args.slice(jsonMode ? 1 : 0);
  const json = result => JSON.stringify(jsonMode ? {result: result ?? null} : result) + '\n';
  if (jsonMode && !agentMethods.includes(method) && !method?.startsWith('admin.'))
    throw new OpenBrowserError('UNKNOWN_METHOD',t("--json requires an API method name."),
      parameterDetails('$.method', 'must name a supported API method'));
  if (method === 'session') {
    if (extra.length) throw new OpenBrowserError('INVALID_PARAMS', t("session takes no additional arguments."),
      parameterDetails('$.args', 'must be empty'));
    await sessionMain();
    return '';
  }
  if (method === '--schema') {
    const { tools } = await import('./api-contract.mjs');
    return JSON.stringify(tools, null, 2) + '\n';
  }
  if (method === 'skill') {
    if (extra.length) throw new OpenBrowserError('INVALID_PARAMS', t("skill takes no additional arguments."),
      parameterDetails('$.args', 'must be empty'));
    const { readSkillGuide } = await import('./skills/open-browser/scripts/guide.mjs');
    return readSkillGuide();
  }
  if (!method || method === '--help' || method === '-h') {
    return usage();
  }
  if (extra.length) throw new OpenBrowserError('INVALID_PARAMS', t("Provide JSON parameters on standard input."),
    parameterDetails('$.args', 'must be empty'));
  if (method.startsWith('admin.')) {
    if (process.env.OPEN_BROWSER_CLIENT_TOKEN_FILE) throw new OpenBrowserError('forbidden', t("Run this command from a local administrator session."));
    const params = await paramsForRequest();
    const {tokenFile, ...args} = params;
    const admin = (name, values) => localRequest(socketPath,adminTokenPath,'/v1/admin',name,values);
    if (method === 'admin.pair' && (typeof tokenFile !== 'string' || !tokenFile))
      throw new OpenBrowserError('INVALID_PARAMS',t("Provide tokenFile as the path for the new token file."),
        parameterDetails('$.tokenFile', 'must be a non-empty path string'));
    const result = await admin(method.slice(6),args);
    if (method === 'admin.pair') {
      try { await writeFile(tokenFile,result.token + '\n',{flag:'wx',mode:0o600}); }
      catch (error) {
        try { await admin('revokeClient', {principalId:result.principalId}); }
        catch {
          throw new OpenBrowserError('PAIR_CLEANUP_FAILED', t("Could not write the token file. Check and revoke {0} with admin.revokeClient.", result.principalId));
        }
        throw error;
      }
      delete result.token;
    }
    return json(result);
  }
  if (!agentMethods.includes(method)) throw new OpenBrowserError('UNKNOWN_METHOD', t("Unknown method. Use --help to list commands."),
    parameterDetails('$.method', 'must name a supported API method'));
  const params = await paramsForRequest();
  const api = new OpenBrowserClient({ fallbackName: 'CLI' });
  try { return json(method === 'capabilities' ? await api.capabilities() : await api.call(method, params)); }
  finally { api.close(); }
}

export async function runCli(args, paramsForRequest = readParams) {
  try { return {code: 0, stdout: await execute(args, paramsForRequest), stderr: ''}; }
  catch (error) {
    const body = JSON.stringify({error: errorDetail(error)}) + '\n';
    return args[0] === '--json' ? {code: 1, stdout: body, stderr: ''} : {code: 1, stdout: '', stderr: body};
  }
}

export function writeResponse({ code, stdout, stderr }) {
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
  process.exitCode = code;
}

if (import.meta.main ?? (process.argv[1] && await realpath(process.argv[1]).catch(() => null) === fileURLToPath(import.meta.url))) {
  writeResponse(await runCli(process.argv.slice(2)));
}
