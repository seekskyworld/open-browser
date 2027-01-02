import {fileURLToPath} from 'node:url';
import {buildProfile} from '../build-profile.mjs';
import {checkMacBundle} from '../runtime.mjs';
import {prepareEngine} from './build-engine.mjs';

export async function ensureEngine() {
  if (process.platform !== 'darwin') {
    await prepareEngine();
    return;
  }
  const name = buildProfile === 'dev' ? 'open-browser-dev.app' :
    process.arch === 'x64' ? 'open-browser-x64.app' : 'open-browser.app';
  const bundle = fileURLToPath(new URL('../dist/'+name,import.meta.url));
  try {
    await checkMacBundle(bundle);
  } catch {
    await import('./build-macos.mjs');
    await checkMacBundle(bundle);
  }
  return bundle;
}
