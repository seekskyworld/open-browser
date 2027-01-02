import { createHash } from 'node:crypto';
import path from 'node:path';
import { buildProfile, profileStateDirectory } from './build-profile.mjs';

export const profileId = process.env.OPEN_BROWSER_PROFILE || 'default';

export function pathsForProfile(id) {
  const stateDir = profileStateDirectory(id);
  const instance = createHash('sha256').update(stateDir).digest('hex').slice(0, 16);
  const socketFile = path.join(stateDir, 'open-browser.sock');
  const socketPath = process.platform === 'win32'
    ? '\\\\.\\pipe\\open-browser-' + instance
    : Buffer.byteLength(socketFile) < 100 ? socketFile : path.join('/tmp', 'open-browser-' + process.getuid() + '-' + instance + '.sock');
  return {stateDir, socketPath, tokenPath:path.join(stateDir, 'open-browser.token'), pidPath:path.join(stateDir, 'open-browser.pid')};
}

export { buildProfile };
export const {stateDir, socketPath, tokenPath, pidPath} = pathsForProfile(profileId);
export const adminTokenPath = path.join(stateDir, 'open-browser-admin.token');

export async function serviceEngineIdentity(pid) {
  const {patches} = await import('./engine-patches.mjs');
  return [pid,process.arch,patches(process.platform,buildProfile).marker].join(' ');
}

export async function wakeExisting(timeoutMs = 1000, requireCurrent = false) {
  try {
    const {readFile} = await import('node:fs/promises');
    const {connect} = await import('node:net');
    const pid = Number((await readFile(pidPath, 'utf8')).trim());
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    process.kill(pid, 0);
    const active = await new Promise(resolve => {
      const probe = connect(socketPath);
      probe.setTimeout(timeoutMs, () => { probe.destroy(); resolve(false); });
      probe.once('connect', () => { probe.destroy(); resolve(true); });
      probe.once('error', () => resolve(false));
    });
    if (!active) return false;
    if (requireCurrent) {
      const saved = await readFile(pidPath+'.engine','utf8').catch(()=>null);
      if (saved !== await serviceEngineIdentity(pid))
        throw Object.assign(new Error('Quit the previous Open Browser before switching engines.'),{code:'engine_restart_required'});
    }
    if (process.platform !== 'win32') process.kill(pid, 'SIGUSR2');
    return true;
  } catch (error) {
    if (error.code === 'engine_restart_required') throw error;
    return false;
  }
}
