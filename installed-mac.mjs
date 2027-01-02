import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { chromiumBuild } from './chromium-metadata.mjs';

export function stableMacBundle(root, arch = process.arch) {
  return path.join(root, 'dist', arch === 'x64' ? 'open-browser-x64.app' : 'open-browser.app');
}

// Source builds can use either a standalone app or an architecture-specific
// app inside the universal installer. The engine signature is checked on use.
export function findInstalledMacApp({arch = process.arch, home = homedir(), exists = existsSync,
  marker, read = readFileSync} = {}) {
  const {manifest} = chromiumBuild('darwin', arch);
  const name = 'open-browser-' + arch + '.app';
  for (const dir of ['/Applications', path.join(home, 'Applications')]) {
    const outer = path.join(dir, 'open-browser.app');
    for (const app of [outer, path.join(outer, 'Contents/Resources', name), path.join(dir, name)]) {
      const code = path.join(app, 'Contents/Resources/app');
      const engine = path.join(code, '.open-browser/engine');
      const consoleDir = path.join(code, 'browser-extension/console');
      const file = path.join(engine, manifest);
      if (!exists(file) || !exists(path.join(consoleDir, 'manifest.json'))) continue;
      if (marker) {
        // This only selects a candidate. checkMacBundle verifies the actual
        // binary, architecture and digests before the launcher may use it.
        try {
          const saved = JSON.parse(read(file,'utf8'));
          if (saved.profile !== 'stable' || saved.marker !== marker) continue;
        } catch { continue; }
      }
      return {app, engine, consoleDir};
    }
  }
}
