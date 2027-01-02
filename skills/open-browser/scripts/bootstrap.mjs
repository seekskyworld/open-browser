#!/usr/bin/env node
import { realpath, stat } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const defaultWaitMs = 10_000;
const load = (root, file) => import(pathToFileURL(path.join(root, file)).href);

async function isFile(file) {
  return stat(file).then(entry => entry.isFile(), () => false);
}

async function detached(command, args, options = {}) {
  const child = spawn(command, args, { ...options, detached: true, stdio: 'ignore' });
  await once(child, 'spawn');
  child.unref();
}

async function startLocalBrowser(root) {
  const {wakeExisting} = await load(root, 'paths.mjs');
  // A background retry must not raise an already running desktop window.
  if (await wakeExisting(1000, {show:false, requireCurrent:true})) return;
  // Production Skill launches always use the direct CDP lifecycle.
  const browserEnv = {
    ...process.env,
    OPEN_BROWSER_NATIVE_CDP: process.env.OPEN_BROWSER_NATIVE_CDP ?? '1',
    OPEN_BROWSER_NATIVE_LIFECYCLE: process.env.OPEN_BROWSER_NATIVE_LIFECYCLE ?? '1',
  };
  const { locale } = await import('../../../i18n.mjs');
  const language = process.env.OPEN_BROWSER_LOCALE ? ['--env', 'OPEN_BROWSER_LOCALE=' + locale] : [];
  const appBundle = process.platform === 'darwin' && path.basename(root) === 'app'
    ? path.resolve(root, '../../../')
    : undefined;
  if (appBundle?.endsWith('.app')) {
    return detached('open', ['-g', ...language, appBundle]);
  }

  const portableRoot = path.resolve(root, '..');
  const portableLauncher = path.join(portableRoot, process.platform === 'win32' ? 'open-browser.cmd' : 'open-browser');
  if (await isFile(portableLauncher)) {
    if (process.platform === 'win32') {
      return detached(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${portableLauncher}"`], { cwd: portableRoot, env: browserEnv });
    }
    return detached(portableLauncher, [], { cwd: portableRoot, env: browserEnv });
  }

  if (process.platform === 'darwin' && process.env.OPEN_BROWSER_USE_SOURCE !== '1' &&
      process.env.OPEN_BROWSER_BUILD_PROFILE !== 'dev') {
    const {checkMacBundle} = await load(root,'runtime.mjs');
    const name = process.arch === 'x64' ? 'open-browser-x64.app' : 'open-browser.app';
    for (const app of [path.join(root,'dist',name), '/Applications/open-browser.app']) {
      if (!await isFile(path.join(app,'Contents/MacOS/open-browser'))) continue;
      try { await checkMacBundle(app); } catch { continue; }
      return detached('open', ['-g', ...language, app]);
    }
  }
  const service = path.join(root, 'service.mjs');
  if (await isFile(service)) return detached(process.execPath, [service, '--chromium'], { cwd: root, env: browserEnv });

  throw new Error('OPEN_BROWSER_APP_NOT_FOUND');
}

function waitLimit() {
  const value = Number(process.env.OPEN_BROWSER_AUTOSTART_TIMEOUT_MS ?? defaultWaitMs);
  return Number.isFinite(value) ? Math.max(1_000, Math.min(30_000, Math.trunc(value))) : defaultWaitMs;
}

// Only readiness is polled. One SDK client and one deadline cover every probe.
async function ensureService(root, start = startLocalBrowser, initialError) {
  const { OpenBrowserClient, OpenBrowserError } = await load(root, 'sdk.mjs');
  const api = new OpenBrowserClient();
  const signal = AbortSignal.timeout(waitLimit());
  // A lost read can recover immediately. Back off only if the readiness probe itself fails.
  let launched = initialError?.code === 'SERVICE_UNAVAILABLE';
  let pause = 20;
  try {
    if (launched) await start(root);
    for (;;) {
      try {
        await api.activity({method:'capabilities'}, {signal});
        return;
      } catch (error) {
        signal.throwIfAborted();
        if (process.env.OPEN_BROWSER_AUTOSTART === '0' ||
            !['SERVICE_UNAVAILABLE', 'not_ready', 'RESPONSE_LOST'].includes(error.code)) throw error;
        if (error.code === 'SERVICE_UNAVAILABLE' && !launched) {
          await start(root);
          launched = true;
        } else {
          await delay(pause, undefined, {signal});
          pause = Math.min(150, pause * 2);
        }
      }
    }
  } catch (cause) {
    if (signal.aborted) {
      const { t } = await import('../../../i18n.mjs');
      throw new OpenBrowserError('REQUEST_TIMEOUT', t("Timed out waiting for the local service to become ready."));
    }
    throw cause;
  } finally {
    api.close();
  }
}

export async function invoke({ root, args, input = process.stdin, start = startLocalBrowser }) {
  const { runCli, readParams } = await load(root, 'cli.mjs');
  let params;
  // Parse stdin once. A permitted retry receives the original parameters.
  const run = () => runCli(args, () => params ??= readParams(input));
  const first = await run();
  if (!first.code || process.env.OPEN_BROWSER_AUTOSTART === '0') return first;
  let errorCode;
  try { errorCode = JSON.parse(args[0] === '--json' ? first.stdout : first.stderr)?.error?.code; }
  catch { return first; }
  if (errorCode === 'RESPONSE_LOST') {
    const name = args[0] === '--json' ? args[1] : args[0];
    const {resolveTool, capabilityProfiles} = await load(root, 'api-contract.mjs');
    const method = name.startsWith('admin.') ? name : resolveTool(name, await params).method;
    // Capturing a frame issues a new one-time ticket. Retry only repeatable reads.
    if (method === 'captureVisual' || !(capabilityProfiles.read.includes(method) ||
        ['capabilities', 'listOrdinaryTabs', 'listUploads', 'canvasSnapshot', 'admin.list', 'admin.scheduler'].includes(method))) return first;
  } else if (!['SERVICE_UNAVAILABLE', 'not_ready'].includes(errorCode)) return first;
  try { await ensureService(root, start, { code: errorCode }); }
  catch { return first; }
  return run();
}

async function main() {
  const root = fileURLToPath(new URL('../../..', import.meta.url));
  const args = process.argv.slice(2);
  // Older desktop launchers provide their own package directory as argv[2].
  if (args[0] && path.isAbsolute(args[0]) && await realpath(args[0]).catch(() => null) === path.resolve(root)) args.shift();
  if (args[0] !== 'skill') {
    const { autoInstallSkillLinks } = await import('../../../skill-links.mjs');
    await autoInstallSkillLinks({ useCache: true });
    // Discover configured Skill roots from the caller, then use the packaged
    // CLI's historical working directory for the profile and credential paths.
    process.chdir(root);
    if (process.env.OPEN_BROWSER_STATE_DIR)
      process.env.OPEN_BROWSER_STATE_DIR = path.resolve(process.env.OPEN_BROWSER_STATE_DIR);
  }
  const { sessionMain, writeResponse } = await import('../../../cli.mjs');
  if (args.length === 1 && args[0] === 'session') return sessionMain(() => ensureService(root));
  writeResponse(await invoke({ root, args }));
}

if (import.meta.main ?? (process.argv[1] && await realpath(process.argv[1]).catch(() => null) === fileURLToPath(import.meta.url))) {
  main().catch(error => {
    process.stderr.write(JSON.stringify({ error: { code: error.code ?? 'CLI_BOOTSTRAP_FAILED', message: error.message, nextAction: error.nextAction } }) + '\n');
    process.exitCode = 1;
  });
}
