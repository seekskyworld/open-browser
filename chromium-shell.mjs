import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { isDevelopmentBuild } from './build-profile.mjs';
import { persistentEngineExecutable, persistentExtensionDir, persistentProfile, preparePersistentProfile } from './native-browser-config.mjs';
import { launchNativeBrowser, createNativeBrowserSurface } from './native-browser-host.mjs';
import { stateDir } from './paths.mjs';

const extensionId = 'ehmdmliolflappfnmopemgojhbiilmpl';
const extensionDir = fileURLToPath(new URL('./browser-extension', import.meta.url));
const cockpitUrl = `chrome-extension://${extensionId}/newtab.html`;

/**
 * Compatibility name retained for embedders that used the desktop shell
 * helper. The implementation is the same native host used by the service.
 */
export async function launchChromiumShell({profileDir = persistentProfile, headless = false, netLogPath, restoreSession = false} = {}) {
  const customEngine = isDevelopmentBuild && process.env.OPEN_BROWSER_DEV_CHROMIUM;
  if (customEngine) profileDir = path.join(stateDir, 'open-browser-dev-profile');
  await preparePersistentProfile(profileDir);
  const host = await launchNativeBrowser({
    executablePath: customEngine || await persistentEngineExecutable(),
    userDataDir: profileDir,
    headless,
    args: ['--load-extension=' + (extensionDir || persistentExtensionDir), '--window-size=1240,860',
      ...(restoreSession ? ['--restore-last-session'] : []),
      ...(process.platform === 'linux' ? ['--class=open-browser', '--name=open-browser'] : []),
      ...(netLogPath ? ['--log-net-log=' + netLogPath, '--net-log-capture-mode=Default'] : [])],
  });
  const surface = await createNativeBrowserSurface(host);
  const context = surface.context;
  context.__openBrowserDevtoolsPortFile = host.portFile;
  context.__openBrowserNativeHost = host;
  context.__openBrowserExtensionId = extensionId;
  // Chromium can publish built-in extension workers before the packaged
  // Open Browser worker.  Wait for our worker before returning the shell so
  // callers that select serviceWorkers()[0] never bind to an unrelated
  // extension.  This also removes a startup race in the native headless
  // harness where the worker is created a few turns after the first page.
  const workerUrl = `chrome-extension://${extensionId}/worker.js`;
  const workerDeadline = Date.now() + 5000;
  while (!context.serviceWorkers().some(worker => worker.url() === workerUrl) && Date.now() < workerDeadline)
    await new Promise(resolve => setTimeout(resolve, 25));
  const route = async page => {
    if (!['chrome://newtab/', 'chrome://newtab', 'chrome://new-tab-page/'].includes(page.url())) return;
    await page.goto(cockpitUrl).catch(() => {});
  };
  context.on('page', page => { void route(page); });
  // The initial target is published before the extension route is installed.
  // Awaiting this first navigation prevents callers from observing Chromium's
  // native new-tab page while the cockpit is still being attached.
  await Promise.all(context.pages().map(route));
  const closeContext = context.close.bind(context);
  context.close = async () => { await closeContext(); await host.close(); };
  return context;
}

export {persistentProfile, persistentExtensionDir};
