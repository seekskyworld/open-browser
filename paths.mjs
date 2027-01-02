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
  const {engineIdentityMarker} = await import('./runtime.mjs');
  return [pid,process.arch,await engineIdentityMarker()].join(' ');
}

export async function wakeExisting(timeoutMs = 1000, options = {}) {
  const {show = true, requireCurrent = false} = typeof options === 'boolean' ? {requireCurrent:options} : options;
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
  } catch (error) {
    if (error.code === 'engine_restart_required') throw error;
    return false;
  }
  if (!show) return true;

  // Once a live owner was found, a failed acknowledgement must never
  // launch another service or replay a potentially delivered request.
  const {request} = await import('node:http');
  const {readFile} = await import('node:fs/promises');
  const token = (await readFile(tokenPath, 'utf8')).trim();
  return new Promise((resolve, reject) => {
    const failure = () => reject(Object.assign(new Error('desktop_open_failed'), {code:'desktop_open_failed'}));
    const req = request({socketPath, path:'/v1/call', method:'POST', agent:false,
      signal:AbortSignal.timeout(10000), headers:{authorization:'Bearer ' + token}}, async res => {
      try {
        let body = '';
        for await (const chunk of res) body += chunk;
        if (res.statusCode === 200 && JSON.parse(body).result === true) resolve(true);
        else failure();
      } catch { failure(); }
    });
    req.on('error', failure);
    req.end(JSON.stringify({method:'desktop.open'}));
  });
}
