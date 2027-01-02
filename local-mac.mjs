import {execFile} from 'node:child_process';
import {lstat, readFile, realpath} from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';

const run = promisify(execFile);
export const localMacId = 'local.open-browser.desktop-local';

// The local target and its build receipt are separate from all release paths.
export function localMacPaths(root, arch = process.arch) {
  return {
    app: path.resolve(root, 'dist', arch === 'x64' ? 'open-browser-local-x64.app' : 'open-browser-local.app'),
    receipt: path.resolve(root, '.open-browser', 'local-stable-' + arch + '.sha256'),
  };
}

export async function localMacReceipt(file) {
  const info = await lstat(file);
  if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o022))
    throw new Error('Invalid local Stable receipt permissions');
  const digest = (await readFile(file, 'utf8')).trim();
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('Invalid local Stable receipt');
  return digest;
}

export async function localMacDigest(app) {
  const {stderr} = await run('/usr/bin/codesign', ['-d', '--verbose=4', app]);
  const digest = /^CandidateCDHashFull sha256=([a-f0-9]{64})$/m.exec(stderr)?.[1];
  if (!digest || !/^Signature=adhoc$/m.test(stderr) || !stderr.split('\n').includes('Identifier=' + localMacId))
    throw new Error('Expected the locally built Stable app');
  return digest;
}

export async function verifyLocalMac({app, receipt}, executable) {
  if (await realpath(app) !== app || !executable.startsWith(app + path.sep))
    throw new Error('Unexpected local Stable engine path');
  const expected = await localMacReceipt(receipt);
  if (await localMacDigest(app) !== expected) throw new Error('Local Stable build differs from its receipt');
  await run('/usr/bin/codesign', ['--verify', '--strict', '--deep', app]);
  await run('/usr/bin/codesign', ['--verify', '--strict', '--deep',
    '-R=identifier "local.open-browser.chromium"', path.resolve(executable, '../../..')]);
}
