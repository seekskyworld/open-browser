// Test-only service. Chromium allocates its own disposable profile for every run.
import { pathToFileURL } from 'node:url';
import { startApplication } from '../service.mjs';

export async function startObserveExperiment() {
  return startApplication({headless: true});
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const app = await startObserveExperiment();
  process.once('SIGTERM', () => void app.close());
  process.once('SIGINT', () => void app.close());
  console.log('open-browser ready');
  await app.closed;
}
