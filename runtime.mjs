import { t } from "./i18n.mjs";
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, realpath, readdir, rename, writeFile, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromiumVersion, cftArchiveUrl, cftPlatform } from './chromium-metadata.mjs';

const engineDir = fileURLToPath(new URL('./.open-browser/engine/', import.meta.url));
function targetArch() {
  return process.env.OPEN_BROWSER_TARGET_ARCH?.trim() || process.arch;
}

export async function engineExecutable() {
  const arch = targetArch();
  if (process.platform === 'darwin' && !['arm64', 'x64'].includes(arch))
    throw new Error(t("macOS engine builds require arm64 or x64."));
  try {
    const suffix = `-${process.platform}-${arch}.json`;
    const names = (await readdir(engineDir)).filter(name => name.startsWith('engine-') && name.endsWith(suffix));
    if (names.length !== 1) throw new Error('Engine manifest is missing or ambiguous');
    const entry = JSON.parse(await readFile(path.join(engineDir, names[0]), 'utf8'));
    const executable = await realpath(path.join(engineDir, entry.executable));
    const relative = path.relative(await realpath(engineDir), executable);
    if (!relative || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
      throw new Error('Invalid engine path');
    return executable;
  } catch {
    throw new Error(t('open-browser engine unavailable. Run npm run browser:install.'));
  }
}

async function install() {
  if (process.platform === 'darwin' && targetArch() !== process.arch)
    throw new Error(t("This Node process is {0}. Install the {1} engine on matching macOS hardware or with x64 Node under Rosetta.", process.arch, targetArch()));
  const target = cftPlatform(process.platform, targetArch());
  const temporary = path.join(engineDir, '.download-' + randomUUID());
  const archive = path.join(temporary, `chrome-${target}.zip`);
  await mkdir(temporary, { recursive: true });
  try {
    execFileSync('curl', ['--fail', '--location', '--retry', '2', '--output', archive, cftArchiveUrl(process.platform, targetArch())], { stdio: 'inherit' });
    execFileSync('unzip', ['-q', archive, '-d', temporary], { stdio: 'inherit' });
    const root = path.join(temporary, `chrome-${target}`);
    const candidate = process.platform === 'darwin'
      ? path.join(root, 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing')
      : path.join(root, process.platform === 'win32' ? 'chrome.exe' : 'chrome');
    const binary = await realpath(candidate);
    const destination = path.join(engineDir, `chromium-${chromiumVersion}-${target}`);
    await rm(destination, { recursive: true, force: true });
    await mkdir(path.dirname(destination), { recursive: true });
    // Preserve the archive's bundle and resources because Chromium loads
    // locale and component files relative to its executable.
    execFileSync('cp', ['-R', root, destination], { stdio: 'inherit' });
    const copied = path.join(destination, path.relative(root, binary));
    const executable = path.relative(engineDir, copied);
    const manifest = path.join(engineDir, `engine-${chromiumVersion}-${process.platform}-${targetArch()}.json`);
    const temp = manifest + '.' + randomUUID();
    await writeFile(temp, JSON.stringify({ executable, profileVersion: 2 }) + '\n', { flag: 'wx' });
    await rename(temp, manifest);
    if (process.platform === 'win32') {
      const { installWindowsIcons } = await import('./desktop/brand-windows-icons.mjs');
      await installWindowsIcons(copied);
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await install();
}
