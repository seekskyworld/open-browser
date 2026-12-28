import { extensionId, workerUrl, persistentEngineExecutable, persistentExtensionDir, persistentExtensions, persistentProfile, preparePersistentProfile } from './native-browser-config.mjs';
import { launchNativeBrowser, createNativeBrowserSurface } from './native-browser-host.mjs';

/**
 * Compatibility name retained for embedders that used the desktop shell
 * helper. The implementation is the same native host used by the service.
 */
export async function launchChromiumShell({profileDir = persistentProfile, headless = false, netLogPath, restoreSession = false} = {}) {
  await preparePersistentProfile(profileDir);
  const host = await launchNativeBrowser({
    executablePath: await persistentEngineExecutable(),
    userDataDir: profileDir,
    headless,
    args: ['--load-extension=' + persistentExtensions, '--window-size=1240,860',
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
  const workerDeadline = Date.now() + 5000;
  while (!context.serviceWorkers().some(worker => worker.url() === workerUrl) && Date.now() < workerDeadline)
    await new Promise(resolve => setTimeout(resolve, 25));
  const closeContext = context.close.bind(context);
  context.close = async () => { await closeContext(); await host.close(); };
  return context;
}

export {persistentProfile, persistentExtensionDir};
