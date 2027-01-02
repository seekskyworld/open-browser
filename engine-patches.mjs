import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';

export const revision = '9e1c716984a430f19d25b9f7ba02dc99d01f1a30';

export function patches(platform, profile) {
  if (!['darwin','win32','linux'].includes(platform)) throw new Error('Unsupported Chromium platform');
  if (!['dev','stable'].includes(profile)) throw new Error('Expected stable or dev');
  const read = name => readFileSync(new URL('./desktop/patches/chromium-' + name + '.patch',import.meta.url),'utf8').replaceAll('\r\n','\n');
  const mac = platform === 'darwin';
  const stable = mac ? read('macos-keychain-service') : '';
  const dev = stable.replace('open-browser Keychain','open-browser Dev Safe');
  const capture = read(mac ? 'macos-capture-clock' : 'aura-capture');
  const keychain = profile === 'dev' ? dev : stable;
  const layout = read('profile-layout');
  const id = createHash('sha256').update(JSON.stringify([revision,platform,profile,capture,keychain,layout])).digest('hex');
  const marker = 'open-browser-capture-' + id;
  return {marker, alternate:profile === 'dev' ? stable : dev,
    patch:capture.replace('OPEN_BROWSER_CAPTURE_BUILD',marker) + '\n' + layout + '\n' + keychain};
}
