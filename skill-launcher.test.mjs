import { resolveTool, toolRequest } from './api-contract.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { invoke } from './skills/open-browser/scripts/bootstrap.mjs';

test('Skill retries an undelivered request once and exposes lost replies after submission', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ob-skill-'));
  process.env.OPEN_BROWSER_STATE_DIR = dir;
  process.env.OPEN_BROWSER_PROFILE = 'default';
  process.env.OPEN_BROWSER_BUILD_PROFILE = 'stable';
  delete process.env.OPEN_BROWSER_CLIENT_TOKEN_FILE;
  // This fixture supplies its own start callback and tests opt-out separately.
  delete process.env.OPEN_BROWSER_AUTOSTART;
  const { socketPath, tokenPath, pidPath, wakeExisting, serviceEngineIdentity } = await import('./paths.mjs');
  const calls = [];
  let behavior = 'ready';
  let warming = 0;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const wire = JSON.parse(body);
    if (wire.method === 'desktop.open') {
      assert.equal(req.headers.authorization, 'Bearer fixture');
      calls.push(wire.method);
      return res.end(JSON.stringify({result:behavior === 'ready'}));
    }
    const {method} = resolveTool(wire.method,wire.params);
    calls.push(method);
    if (method === 'capabilities' && behavior === 'hang') return;
    if (method === 'capabilities' && warming > 0) {
      warming--;
      res.writeHead(503).end(JSON.stringify({ error: { code: 'not_ready' } }));
      return;
    }
    if (method === 'getWorkspace' && behavior === 'disconnect') {
      behavior = 'ready';
      return res.destroy();
    }
    if (method !== 'capabilities' && behavior === 'disconnect') return res.destroy();
    if (method !== 'capabilities' && behavior === 'truncate') {
      res.writeHead(200, { 'content-length': 512 });
      res.write('{"result":', () => res.destroy());
      return;
    }
    res.end(JSON.stringify({ result: { method } }));
  });
  t.after(async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  let starts = 0;
  const start = async () => {
    starts++;
    await writeFile(tokenPath, 'fixture');
    server.listen(socketPath);
    await once(server, 'listening');
  };
  const call = (args, params) => {
    const wire = toolRequest(args.at(-1),params);
    return invoke({root:process.cwd(), args:[...args.slice(0,-1),wire.method], input:JSON.stringify(wire.params), start});
  };

  const first = await call(['createWorkspace'], { name: 'First' });
  assert.equal(first.code, 0, first.stderr);
  assert.equal(starts, 1);
  assert.equal(calls.filter(method => method === 'createWorkspace').length, 1);

  await writeFile(pidPath, String(process.pid));
  const signals = t.mock.method(process, 'kill', () => true);
  assert.equal(await wakeExisting(1000, {show:false}), true);
  assert.deepEqual(signals.mock.calls.map(c => c.arguments[1]), [0]);
  const probe = () => wakeExisting(1000, {show:false, requireCurrent:true});
  await assert.rejects(probe(), {code:'engine_restart_required'});
  await writeFile(pidPath+'.engine', await serviceEngineIdentity(process.pid));
  assert.equal(await probe(), true);
  assert.ok(!calls.includes('desktop.open'));
  assert.equal(await wakeExisting(), true);
  behavior = 'failed';
  await assert.rejects(wakeExisting(), {code:'desktop_open_failed'});
  assert.equal(calls.filter(method => method === 'desktop.open').length, 2);
  assert.ok(signals.mock.calls.every(c => c.arguments[1] === 0));
  signals.mock.restore();

  for (const [mode, args] of [['disconnect', ['createWorkspace']], ['truncate', ['--json', 'open']]]) {
    behavior = mode;
    calls.length = 0;
    const result = await call(args, { name: 'Only once', url: 'https://example.org' });
    assert.equal(result.code, 1);
    assert.equal(JSON.parse(args[0] === '--json' ? result.stdout : result.stderr).error.code, 'RESPONSE_LOST');
    assert.deepEqual(calls, [args.at(-1)]);
    assert.equal(starts, 1);
  }

  for (const method of ['captureVisual','recordVisual','prepareUpload','act','finishWorkspace']) {
    behavior = 'disconnect';
    calls.length = 0;
    const reply = await call([method], {workspaceId:'w',pageId:'p'});
    assert.equal(JSON.parse(reply.stderr).error.code, 'RESPONSE_LOST');
    assert.deepEqual(calls, [method]);
  }

  behavior = 'disconnect';
  calls.length = 0;
  assert.equal((await call(['--json', 'getWorkspace'], {})).code, 0);
  assert.deepEqual(calls, ['getWorkspace', 'capabilities', 'getWorkspace']);
  assert.equal(starts, 1);

  // Record each actual Node child, including any CLI used as a readiness probe.
  const log = path.join(dir, 'processes');
  const preload = path.join(dir, 'record.cjs');
  await writeFile(preload, "require('node:fs').appendFileSync(process.env.PROCESS_LOG,JSON.stringify(process.argv.slice(1))+'\\n')");
  const options = {env:{...process.env, PROCESS_LOG:log, NODE_OPTIONS:`--import=${pathToFileURL(preload).href}`,
    OPEN_BROWSER_AUTOSTART_TIMEOUT_MS:'1000'}};
  const args = ['skills/open-browser/scripts/bootstrap.mjs', process.cwd(), 'session'];
  const session = (describe = false) => {
    const child = promisify(execFile)(process.execPath, args, options);
    child.child.stdin.end(JSON.stringify({id:1,method:'workspace',params:{method:'getWorkspace',describe}})+'\n');
    return child;
  };
  warming = 2;
  calls.length = 0;
  assert.deepEqual(JSON.parse((await session()).stdout), {id:1, result:{method:'getWorkspace'}});
  assert.deepEqual(calls, ['capabilities','capabilities','capabilities','getWorkspace']);
  const commands = (await readFile(log,'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(commands.map(cmd => cmd.at(-1)), ['session']);

  behavior = 'hang';
  calls.length = 0;
  assert.equal(JSON.parse((await session(true)).stdout).result.name,'getWorkspace');
  assert.deepEqual(calls, [], 'local schema lookup must not start or probe the service');
  await assert.rejects(session(), error => JSON.parse(error.stderr).error.code === 'REQUEST_TIMEOUT');
  behavior = 'ready';
  warming = 1;
  options.env.OPEN_BROWSER_AUTOSTART = '0';
  await assert.rejects(session(), error => JSON.parse(error.stderr).error.code === 'not_ready');
});

test('launching a Skill in another directory preserves profile, token and Skill link paths', async t => {
  const fixture = await mkdtemp(path.join(tmpdir(), 'ob-cli-paths-'));
  t.after(() => rm(fixture, {recursive:true, force:true, maxRetries:5}));
  const app = path.join(fixture, 'package'), caller = path.join(fixture, 'caller');
  const root = path.resolve('.');
  await cp(root, app, {recursive:true, filter: file => {
    const [first, ...rest] = path.relative(root, file).split(path.sep);
    return !first || ['browser-extension','skills'].includes(first) ||
      (!rest.length && (first === 'package.json' || (first.endsWith('.mjs') && !first.endsWith('.test.mjs'))));
  }});
  await mkdir(caller);
  const env = {...process.env, HOME:fixture, USERPROFILE:fixture, OPEN_BROWSER_BUILD_PROFILE:'stable',
    OPEN_BROWSER_PROFILE:'default', OPEN_BROWSER_STATE_DIR:'state', OPEN_BROWSER_AGENT_SKILL_DIRS:'custom',
    OPEN_BROWSER_AUTO_INSTALL_SKILLS:'1', OPEN_BROWSER_AUTOSTART:'0', OPEN_BROWSER_LOCALE:'en'};
  delete env.NODE_TEST_CONTEXT;
  delete env.OPEN_BROWSER_CLIENT_TOKEN_FILE;
  const exec = promisify(execFile);
  const {stdout:socket} = await exec(process.execPath, ['--input-type=module','-e',
    "import {socketPath} from './paths.mjs';process.stdout.write(socketPath)"], {cwd:app,env});
  await mkdir(path.join(app, 'state'));
  await writeFile(path.join(app, 'state', 'open-browser-admin.token'), 'admin');
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    const wire = JSON.parse(body);
    const {method} = req.url === '/v1/admin' ? wire : resolveTool(wire.method,wire.params);
    const authorized = (method === 'pair' && req.headers.authorization === 'Bearer admin') ||
      (method === 'getWorkspace' && req.headers.authorization === 'Bearer delegated');
    if (!authorized) return res.writeHead(403).end(JSON.stringify({error:{code:'forbidden'}}));
    res.end(JSON.stringify({result: method === 'pair' ? {principalId:'fixture',token:'delegated'} : ['fixture']}));
  });
  server.listen(socket);
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const launch = (args, params, config = {}) => {
    const child = exec(process.execPath, args, {cwd:caller, env:{...env, ...config}});
    child.child.stdin.end(JSON.stringify(params));
    return child;
  };
  const skill = [path.join(app, 'skills/open-browser/scripts/bootstrap.mjs'), app];
  await launch([...skill, 'admin.pair'], {name:'fixture', tokenFile:'paired.token'});
  assert.equal(await readFile(path.join(app, 'paired.token'), 'utf8'), 'delegated\n');
  const read = await launch([...skill, 'workspace'], {method:'getWorkspace'}, {OPEN_BROWSER_CLIENT_TOKEN_FILE:'paired.token'});
  assert.deepEqual(JSON.parse(read.stdout), ['fixture']);
  assert.equal(await realpath(path.join(caller, 'custom/open-browser')), await realpath(path.join(app, 'skills/open-browser')));
  assert.ok(await readFile(path.join(caller, 'state/skill-links.json'), 'utf8'));
  const direct = await launch([path.join(app, 'cli.mjs'),'workspace'], {method:'getWorkspace'}, {
    OPEN_BROWSER_STATE_DIR:path.relative(caller, path.join(app, 'state')),
    OPEN_BROWSER_CLIENT_TOKEN_FILE:path.relative(caller, path.join(app, 'paired.token')),
  });
  assert.deepEqual(JSON.parse(direct.stdout), ['fixture']);
});
