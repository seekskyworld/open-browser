import { execFileSync } from 'node:child_process';
import {ensureEngine} from './ensure-engine.mjs';
import { fileURLToPath } from 'node:url';
import { wakeExisting } from '../paths.mjs';
import { locale } from '../i18n.mjs';

const bundle = await ensureEngine();
if (await wakeExisting(1000,true)) process.exit(0);

if (bundle) {
  const language = process.env.OPEN_BROWSER_LOCALE ? ['--env', 'OPEN_BROWSER_LOCALE=' + locale] : [];
  execFileSync('open', [...language, bundle], { stdio: 'inherit' });
} else {
  const service = fileURLToPath(new URL('../service.mjs', import.meta.url));
  process.env.OPEN_BROWSER_NATIVE_CDP ??= '1';
  process.env.OPEN_BROWSER_NATIVE_LIFECYCLE ??= '1';
  execFileSync(process.execPath, [service, '--chromium'], { stdio: 'inherit' });
}
