/**
 * Project-owned Chrome for Testing metadata.
 *
 * Keeping this small manifest in the repository removes the browser installer
 * and packaging scripts' dependency on an automation package's private
 * browser registry.
 */
export const chromiumVersion = '159.0.8154.6';
export const chromiumRevision = '1255';

export function cftPlatform(platform = process.platform, arch = process.arch) {
  if (platform === 'darwin' && arch === 'arm64') return 'mac-arm64';
  if (platform === 'darwin' && arch === 'x64') return 'mac-x64';
  if (platform === 'linux' && arch === 'x64') return 'linux64';
  if (platform === 'win32' && arch === 'x64') return 'win64';
  throw new Error(`Chrome for Testing is unavailable for ${platform}-${arch}`);
}

export function cftArchiveUrl(platform = process.platform, arch = process.arch) {
  const target = cftPlatform(platform, arch);
  return `https://storage.googleapis.com/chrome-for-testing-public/${chromiumVersion}/${target}/chrome-${target}.zip`;
}
