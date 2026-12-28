// Upstream source is pinned by commit in engine-patches.mjs.
export const chromiumVersion = '161.0.8217.0';
export const chromiumRevision = '1770805';

export function chromiumBuild(platform = process.platform, arch = process.arch) {
  const target = platform + '-' + arch;
  const executable = {
    'darwin-arm64':'Chromium.app/Contents/MacOS/Chromium',
    'darwin-x64':'Chromium.app/Contents/MacOS/Chromium',
    'linux-x64':'chrome',
    'win32-x64':'chrome.exe',
  }[target];
  if (!executable) throw new Error('Unsupported Chromium target: ' + target);
  const id = chromiumVersion + '-r' + chromiumRevision + '-' + target;
  return {executable,directory:'chromium-'+id,manifest:'engine-'+id+'.json'};
}
