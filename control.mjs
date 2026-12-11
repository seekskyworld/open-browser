import { t } from './i18n.mjs';
import { pathToFileURL } from 'node:url';
import { createNativeBrowserSurface, launchNativeBrowser } from './native-browser-host.mjs';

/** Batch control API backed directly by Chromium's CDP endpoint. */
export async function launchBrowser({ headless = true } = {}) {
  const host = await launchNativeBrowser({headless, args: headless ? ['--enable-automation'] : ['--window-size=1140,820']});
  const surface = await createNativeBrowserSurface(host);
  return surface.browser;
}

function validate({tasks, concurrency = 4}) {
  if (!Array.isArray(tasks) || !tasks.length) throw new Error(t('tasks must be a nonempty array'));
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16)
    throw new Error(t('concurrency must be an integer between 1 and 16'));
  const ids = new Set();
  for (const task of tasks) {
    if (!task || typeof task.id !== 'string' || !task.id || ids.has(task.id)) throw new Error(t('each task needs a unique string id'));
    ids.add(task.id);
    if (!URL.canParse(task.url) || !['http:', 'https:'].includes(new URL(task.url).protocol)) throw new Error(t('each task needs an HTTP(S) URL'));
    if (!Array.isArray(task.steps)) throw new Error(t('steps must be an array'));
    for (const step of task.steps) {
      if (!step || !['fill', 'click', 'read'].includes(step.op) || typeof step.selector !== 'string' || !step.selector.trim())
        throw new Error(t('each step needs a fill, click or read operation and a selector'));
      if (step.op === 'fill' && typeof step.value !== 'string') throw new Error(t('fill needs a string value'));
    }
  }
}

async function runTask(browser, task) {
  let context;
  let stage = 'open';
  let stepIndex = null;
  const reads = [];
  try {
    context = await browser.newContext();
    context.setDefaultTimeout(10_000);
    const page = await context.newPage();
    await page.goto(task.url);
    for (const [index, step] of task.steps.entries()) {
      stepIndex = index;
      stage = step.op;
      const target = page.locator(step.selector);
      if (step.op === 'fill') await target.fill(step.value);
      else if (step.op === 'click') await target.click();
      else reads.push(await target.innerText());
    }
    return {id: task.id, ok: true, reads};
  } catch (error) {
    return {id: task.id, ok: false, stage, stepIndex, reads, error: error.code === 'timeout' ? 'timeout' : 'browser_action_failed'};
  } finally { if (context) await context.close().catch(() => {}); }
}

export async function runBatch(browser, batch) {
  validate(batch);
  const {tasks, concurrency = 4} = batch;
  const results = new Array(tasks.length);
  let next = 0;
  async function worker() {
    while (next < tasks.length) {
      const index = next++;
      results[index] = await runTask(browser, tasks[index]);
    }
  }
  await Promise.all(Array.from({length: Math.min(concurrency, tasks.length)}, worker));
  return results;
}

async function main() {
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) input += chunk;
  let batch;
  try { batch = JSON.parse(input); } catch { throw new Error(t('stdin must contain a JSON batch')); }
  validate(batch);
  const browser = await launchBrowser();
  try {
    const results = await runBatch(browser, batch);
    console.log(JSON.stringify(results));
    if (results.some(result => !result.ok)) process.exitCode = 1;
  } finally { await browser.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
