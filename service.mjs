import { locale } from './i18n.mjs';
import { readBodyText } from './request-body.mjs';
import { limits } from './api-contract.mjs';
import path from 'node:path';
import { TabRecovery, restoreApprovedTabs } from './tab-recovery.mjs';
import { AccessRegistry } from './access-registry.mjs';
import http from 'node:http';
import net from 'node:net';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { agentMethods } from './api-contract.mjs';
import { BrowserService } from './engine-service.mjs';
import { desktopWorkspaces, workspaceSyncView } from './workspace-state.mjs';
import { autoInstallSkillLinks } from './skill-links.mjs';
import { wakeExisting, socketPath, stateDir, tokenPath, adminTokenPath, pidPath, serviceEngineIdentity } from './paths.mjs';
import { errorEnvelope } from './error-envelope.mjs';
import { createNativeCdpAdapter } from './native-cdp-adapter.mjs';
import { createNativeBrowserSurface, launchNativeBrowser } from './native-browser-host.mjs';
import { persistentEngineExecutable, persistentExtensionArgs, persistentProfile, preparePersistentProfile } from './native-browser-config.mjs';

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
}

async function bind(server) {
  try { await listen(server); }
  catch (error) {
    if (error.code !== 'EADDRINUSE' || process.platform === 'win32') throw error;
    const active = await new Promise((resolve, reject) => {
      const probe = net.connect(socketPath);
      probe.once('connect', () => { probe.end(); resolve(true); });
      probe.once('error', err => err.code === 'ECONNREFUSED' ? resolve(false) : reject(err));
    });
    if (active || !(await lstat(socketPath)).isSocket()) throw error;
    await unlink(socketPath);
    await listen(server);
  }
  if (process.platform !== 'win32') await chmod(socketPath, 0o600);
}

function reply(res, status, body) {
  if (res.destroyed) return;
  const data = JSON.stringify(body);
  if (Buffer.byteLength(data) > limits.responseBytes)
    return reply(res, 413, {error:{code:'response_too_large',message:'Reduce page or history limit'}});
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(data);
}

function validToken(header, expected) {
  const actual = Buffer.from(header || '');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function errorCode(error) {
  return typeof error?.code === 'string' && /^[a-z_]{1,64}$/i.test(error.code)
    ? error.code : 'operation_failed';
}

// --no-startup-window also suppresses Chromium session restore. Preserve
// ordinary and managed tabs when the profile has a session to recover.
async function hasSavedWindows() {
  for (const name of ['Sessions','Sessions_Encrypted']) {
    try {
      const files = await readdir(path.join(persistentProfile,'Default',name));
      if (files.some(file => file.startsWith('Session_'))) return true;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return false;
}

export async function startApplication({ headless = false, mode = 'service', onShow, onBar,
  launchServiceBrowser, readOnlyObserver, chromiumNetLog } = {}) {
  if (!['web', 'native', 'service', 'chromium'].includes(mode)) throw new Error('invalid_mode');
  await autoInstallSkillLinks();
  await mkdir(stateDir, { mode: 0o700, recursive: true });
  if (process.platform !== 'win32') await chmod(stateDir, 0o700);
  const token = randomBytes(32).toString('hex');
  const authorization = Buffer.from('Bearer ' + token);
  const adminToken = randomBytes(32).toString('hex');
  let registry;
  let browser, engine, studio, uiContext, page, shell, sharedContext, nativeAdapter, nativeHost;
  let ready = false;
  let closing;
  let showing;
  let pidWritten = false;

  async function openControlWindow() {
    if (shell) {
      try { return await shell.show(); }
      catch (error) {
        console.error('[desktop.open]', errorCode(error));
        throw error;
      }
    }
    if (mode === 'native') { onShow?.(); return; }
    if (mode !== 'web') throw Object.assign(new Error('desktop_unavailable'), { code: 'desktop_unavailable' });
    if (showing) return showing;
    showing = (async () => {
      if (!page || page.isClosed()) {
        page = await uiContext.newPage();
        await page.goto(studio.issueUrl(), { waitUntil: 'domcontentloaded' });
      }
      await page.bringToFront();
      return page;
    })();
    try { return await showing; }
    finally { showing = undefined; }
  }

  const server = http.createServer({ requestTimeout: 20_000, headersTimeout: 10_000 }, async (req, res) => {
    const fail = (status, code, message) => reply(res, status, { error: { code, message } });
    const admin = req.url === '/v1/admin';
    if ((!admin && req.url !== '/v1/call') || req.method !== 'POST') return fail(404, 'not_found', 'Unknown endpoint');
    const header = req.headers.authorization;
    const identity = () => validToken(header, authorization) ? 'local' :
      (header?.startsWith('Bearer ') && registry?.principal(header.slice(7)));
    if (req.headers.origin || !(admin ? validToken(header, Buffer.from('Bearer ' + adminToken)) : identity()))
      return fail(403, 'forbidden', 'Local client authorization required');
    if (!ready) return fail(503, 'not_ready', 'Service is starting or stopping');
    let input;
    try { input = JSON.parse(await readBodyText(req, limits.requestBytes)); }
    catch { return fail(400, 'invalid_request', 'Invalid JSON request or size limit exceeded'); }
    if (!input || typeof input !== 'object' || Array.isArray(input))
      return fail(400, 'invalid_request', 'Expected request object');
    const { method, params = {} } = input;
    if (!params || typeof params !== 'object' || Array.isArray(params))
      return fail(400, 'invalid_request', 'Expected params object');
    try {
      if (admin) return reply(res, 200, {result: await registry.admin(engine, method, params)});
      const client = identity();
      if (!client) return fail(403,'forbidden','Client revoked');
      if (method === 'desktop.open' && client === 'local') { await openControlWindow(); return reply(res, 200, { result: true }); }
      if (!agentMethods.includes(method)) return fail(403, 'forbidden', 'Method unavailable to this client');
      const result = await registry.call(engine, client, method, params);
      reply(res, 200, { result: result ?? null });
    } catch (error) {
      const code = errorCode(error);
      const detail = errorEnvelope(error, code);
      reply(res, 400, { error: detail });
    }
  });

  await bind(server);
  let resolveClosed;
  const closed = new Promise(resolve => { resolveClosed = resolve; });
  function close() {
    if (closing) return closing;
    ready = false;
    closing = (async () => {
      shell?.stop();
      // Remove this instance's token before releasing the socket for the next instance.
      if ((await readFile(tokenPath, 'utf8').catch(() => '')).trim() === token)
        await unlink(tokenPath).catch(() => {});
      if ((await readFile(adminTokenPath, 'utf8').catch(() => '')).trim() === adminToken) await unlink(adminTokenPath).catch(() => {});
      if (pidWritten && (await readFile(pidPath, 'utf8').catch(() => '')).trim() === String(process.pid)) {
        await unlink(pidPath).catch(() => {});
        await unlink(pidPath+'.engine').catch(() => {});
      }
      const serverClosed = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      try {
        if (studio) await studio.close();
        if (engine) {
          if (engine.tabRecovery?.managed && !nativeHost?.closed)
            await Promise.allSettled([...engine.workspaces.values()].map(ws=>engine.tabRecovery.refresh(ws)));
          if (engine.tabRecovery) engine.tabRecovery.closed = true;
          await engine.shutdown();
        }
        if (nativeAdapter) await nativeAdapter.close().catch(() => {});
      } finally {
        await sharedContext?.close().catch(() => {});
        await browser?.close().catch(() => {});
        if (nativeHost && !nativeHost.closed) await nativeHost.close().catch(() => {});
        await serverClosed;
        registry?.db.close();
        resolveClosed();
      }
    })();
    return closing;
  }
  try {
    registry = new AccessRegistry(path.join(stateDir, 'open-browser-access.sqlite'));
    const { chromiumHost } = mode === 'chromium' ? await import('./chromium-host.mjs') : { chromiumHost: null };
    const resumeManaged = mode === 'chromium' && (process.env.OPEN_BROWSER_RESTORE_WORKSPACES === '1' ||
      (Boolean(onBar) && process.env.OPEN_BROWSER_RESTORE_WORKSPACES !== '0'));
    const restoreSession = mode === 'chromium' && (resumeManaged ||
      !!registry.db.prepare('SELECT 1 FROM resumable_tabs WHERE expires>? LIMIT 1').get(Date.now()));
    if (mode === 'chromium') await preparePersistentProfile(persistentProfile);
    const quiet = mode === 'chromium' && !headless && process.platform === 'darwin' &&
      process.env.OPEN_BROWSER_BACKGROUND_START === '1' && !(restoreSession && await hasSavedWindows());
    nativeHost = await launchNativeBrowser({
      executablePath: mode === 'chromium' ? await persistentEngineExecutable() : undefined,
      userDataDir: mode === 'chromium' ? persistentProfile : undefined,
      headless: mode === 'native' || headless,
      args: mode === 'chromium' ? [...persistentExtensionArgs, '--window-size=1240,860',
        ...(chromiumNetLog ? ['--log-net-log=' + chromiumNetLog, '--net-log-capture-mode=Default'] : []),
        ...(quiet ? ['--no-startup-window'] : restoreSession ? ['--restore-last-session'] : []),
        ...(process.platform === 'linux' ? ['--class=open-browser', '--name=open-browser'] : [])] : [],
    });
    const surface = await createNativeBrowserSurface(nativeHost);
    browser = surface.browser;
    // Only the persistent Chromium shell needs the default profile context
    // for ordinary signed-in tabs. Headless service/web workers allocate an
    // isolated browser context per workspace so tenant sessions cannot share
    // cookies or storage.
    sharedContext = mode === 'chromium' ? surface.context : undefined;
    if (chromiumHost) shell = await chromiumHost(sharedContext);
    if (process.env.OPEN_BROWSER_STARTUP_TRACE === '1')
      console.error('[startup]',process.arch,'shell',Math.round(process.uptime()*1000),'ms since service launch');
    nativeAdapter = await createNativeCdpAdapter(browser, {portFile: nativeHost.portFile});
    const effectiveObserver = readOnlyObserver || ((tab, origins, options) => nativeAdapter.observe(tab, origins, options));
    engine = new BrowserService(browser, { concurrency: 4, sharedContext, nativeAdapter, tabRecovery:sharedContext && new TabRecovery(registry, resumeManaged), readOnlyObserver: effectiveObserver, journalPath: path.join(stateDir, 'open-browser-receipts.sqlite'), releaseTab: shell?.releaseTab, setInputGuard: shell?.setInputGuard, withAgentInput: shell?.withAgentInput, inputGuardMode: shell?.inputGuardMode, groupTab: shell?.groupTab, selectTab: shell?.selectTab, onActivity: shell?.onActivity,
      onActionTarget: shell?.onActionTarget });
    if (sharedContext) await restoreApprovedTabs(engine, registry, shell?.humanGroupTargets);
    const call = async (method, params = {}) => {
      if (method === 'createWorkspace') return registry.call(engine, 'local', 'workspace', {method,params});
      if (method === 'getWorkspace' && params.workspaceId === undefined) return desktopWorkspaces(engine.workspaces);
      return engine.call(method === 'finishWorkspace' ? 'hostFinishWorkspace' : method, params, registry.owner(params.workspaceId) || 'local', 'desktop');
    };
    if (mode === 'web') {
      const { startStudio } = await import('./studio/index.mjs');
      studio = await startStudio({ call });
      uiContext = await browser.newContext({ viewport: null, acceptDownloads: false, serviceWorkers: 'block' });
      const uiOrigin = new URL(studio.url).origin;
      await uiContext.route('**/*', route => {
        return new URL(route.request().url()).origin === uiOrigin ? route.continue() : route.abort();
      });
      await openControlWindow();
    }
    async function hostCall(method, params = {}) {
      if (!ready) throw Object.assign(new Error('not_ready'), { code: 'not_ready' });
      switch (method) {
        case 'offerCurrentTab': {
          if (params.workspaceId === undefined && params.bindOnApproval === true && typeof params.name === 'string') {
            const {workspaceId} = await call('createWorkspace', {name:params.name.trim()});
            try {
              return await hostCall(method, {...params, workspaceId});
            } catch (error) {
              // Only remove the unused task created by this request.
              const ws = engine.workspaces.get(workspaceId);
              if (ws && !ws.everRegistered && !ws.pending && !ws.finishing) {
                await call('closeWorkspace', {workspaceId});
                await registry.admin(engine,'clearHistory',{workspaceId});
              }
              throw error;
            }
          }
          if (registry.hasDelegates(params.workspaceId)) throw Object.assign(new Error(), {code:'adoption_requires_private_workspace'});
          const offer = await call(method, params);
          if (params.bindOnApproval !== true) return offer;
          const owner = registry.owner(offer.workspaceId);
          if (!owner) throw Object.assign(new Error(), {code:'workspace_not_found'});
          return registry.call(engine, owner, 'workspace', {
            method:'adoptCurrentTab', params:{workspaceId:offer.workspaceId, adoptionToken:offer.adoptionToken}
          });
        }
        case 'listAgentHistory': return registry.listHistory(engine, 'local', params);
        default: return call(method, params);
      }
    }
    for (const [file,value] of [[tokenPath,token],[adminTokenPath,adminToken]]) {
      const temporary = file + '.' + process.pid;
      await writeFile(temporary, value + '\n', { mode: 0o600, flag: 'wx' });
      await rename(temporary, file);
    }
    const temporaryPid = pidPath + '.' + process.pid;
    await writeFile(temporaryPid, String(process.pid) + '\n', { mode: 0o600, flag: 'wx' });
    const temporaryEngine = temporaryPid+'.engine';
    await writeFile(temporaryEngine,await serviceEngineIdentity(process.pid),{mode:0o600,flag:'wx'});
    await rename(temporaryEngine,pidPath+'.engine');
    await rename(temporaryPid, pidPath);
    pidWritten = true;
    ready = true;
    shell?.start(hostCall, onBar, () => desktopWorkspaces(engine.workspaces, workspaceSyncView));
    let disconnected = false;
    nativeHost.process?.once('exit', (exitCode, signal) => {
      if (disconnected || !closing) console.error('[browser.exit]', JSON.stringify({exitCode,signal}));
    });
    browser.once('disconnected', () => {
      disconnected = !closing;
      if (disconnected) console.error('[browser.disconnected]');
      void close();
    });
    return { close, closed, openControlWindow, studio, page, hostCall, sharedContext,
      clickBar: frame => shell?.clickBar(frame, hostCall) };
  } catch (error) {
    await close();
    throw error;
  }
}

async function main() {
  let active;
  let pendingShow = false;
  process.on('SIGUSR2', () => {
    if (!active) pendingShow = true;
    else void active.openControlWindow().catch(error => console.error('[SIGUSR2]', errorCode(error)));
  });
  const native = process.argv.includes('--native-host');
  const desktopBar = !native && process.argv.includes('--chromium') && process.argv.includes('--desktop-bar');
  // A newly launched bundle may share the profile with a source owner.
  const foreground = desktopBar && !process.argv.includes('--headless') && process.env.OPEN_BROWSER_BACKGROUND_START !== '1';
  if (desktopBar && await wakeExisting(1000, {show:foreground})) return;
  const send = frame => process.stdout.write(JSON.stringify(frame) + '\n');
  let app;
  try {
    app = await startApplication({ headless: process.argv.includes('--headless'),
      mode: native ? 'native' : process.argv.includes('--chromium') ? 'chromium' : 'service',
      onBar: desktopBar ? bar => send({ event: 'desktop.bar', bar, locale }) : undefined,
      onShow: () => send({ event: 'desktop.open' }) });
  } catch (error) {
    // A concurrent desktop can bind the socket before publishing its PID.
    // Wait for that owner. Never replay an unacknowledged desktop.open.
    if (!desktopBar || process.platform !== 'darwin' || error.code !== 'EADDRINUSE') throw error;
    for (const ms of [100,200,400,800,1500,2000]) {
      await delay(ms);
      if (await wakeExisting(500, {show:foreground, requireCurrent:true})) return;
    }
    throw error;
  }
  active = app;
  if (pendingShow || (foreground && !app.sharedContext.pages().length)) {
    await app.openControlWindow().catch(error => {
      console.error('[desktop.start]', errorCode(error));
      if (desktopBar) send({event:'desktop.open.failed'});
    });
  }
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void app.close(); });
  if (native || desktopBar) {
    const channel = createInterface({ input: process.stdin, crlfDelay: Infinity });
    channel.on('line', async line => {
      if (desktopBar) {
        try {
          if (Buffer.byteLength(line) > 4096) return;
          const frame = JSON.parse(line);
          if (frame?.event === 'desktop.open')
            await app.openControlWindow().catch(() => send({event:'desktop.open.failed'}));
          if (frame?.event === 'desktop.bar.click') await app.clickBar(frame);
        } catch { /* An obsolete click has no effect on control ownership. */ }
        return;
      }
      let id = null;
      try {
        if (Buffer.byteLength(line) > 256 * 1024) throw new Error();
        const frame = JSON.parse(line);
        if (!frame || !(typeof frame.id === 'string' || Number.isSafeInteger(frame.id))
            || typeof frame.method !== 'string' || !frame.method ||
            (frame.params !== undefined && (!frame.params || typeof frame.params !== 'object' || Array.isArray(frame.params))))
          throw new Error();
        id = frame.id;
        const result = await app.hostCall(frame.method, frame.params);
        send({ id, result: result ?? null });
      } catch (error) { send({ id, error: id === null ? 'invalid_request' : errorCode(error) }); }
    });
    channel.once('close', () => { void app.close(); });
    app.closed.then(() => { channel.close(); process.stdin.unref?.(); });
    send({ ready: true });
  } else console.log('open-browser ready');
  await app.closed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.code === 'EADDRINUSE' ? 'open-browser is already running.' : error.message);
    process.exitCode = 1;
  });
}
