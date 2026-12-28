import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = path.dirname(fileURLToPath(import.meta.url));
const productionModules = [
  'action-execution.mjs',
  'api-contract.mjs',
  'chromium-host.mjs',
  'control.mjs',
  'desktop-page.mjs',
  'direct-cdp.mjs',
  'downloads.mjs',
  'engine-service.mjs',
  'managed-input.mjs',
  'native-browser-features.mjs',
  'native-browser-host.mjs',
  'native-cdp-adapter.mjs',
  'native-cdp-driver.mjs',
  'native-page-facade.mjs',
  'page-observation.mjs',
  'page-recording.mjs',
  'tab-adoption.mjs',
  'tab-recovery.mjs',
  'visual-page.mjs',
];

test('production browser control has no Playwright import or compatibility switch', async () => {
  const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  const dependencies = {...manifest.dependencies, ...manifest.optionalDependencies};
  assert.equal(Object.hasOwn(dependencies, 'playwright'), false);
  assert.equal(Object.hasOwn(dependencies, 'playwright-core'), false);

  const sources = await Promise.all(productionModules.map(async file => [
    file,
    await readFile(path.join(root, file), 'utf8'),
  ]));
  for (const [file, source] of sources) {
    assert.doesNotMatch(source, /(?:from\s+['"]playwright(?:-core)?['"]|import\s*\(\s*['"]playwright(?:-core)?['"])/i,
      `${file} must use the native CDP control plane`);
    assert.doesNotMatch(source, /nativeCdpEnabled/i,
      `${file} must not contain the removed compatibility switch`);
  }
});
