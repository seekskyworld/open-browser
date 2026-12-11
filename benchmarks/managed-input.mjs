// Run against a compiled Chromium in an unlocked desktop session.
// node benchmarks/managed-input.mjs <chromium-executable>
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createInterface } from 'node:readline/promises';
import { launchNativeBrowser, createNativeBrowserSurface } from '../native-browser-host.mjs';
import { managedInput } from '../managed-input.mjs';
import { chromiumPrivacyArgs } from '../privacy-config.mjs';

const executablePath = process.argv[2];
if (!executablePath || !process.stdin.isTTY) throw Error('Use an interactive terminal: node benchmarks/managed-input.mjs <chromium-executable>');
const terminal = createInterface({input: process.stdin, output: process.stdout});
const site = createServer((_req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end('<title>open-browser 输入验收</title><button style="padding:40px" onclick="this.textContent=Number(this.textContent)+1">0</button>');
});
let host;
let browser;
try {
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  host = await launchNativeBrowser({executablePath, headless: false,
    args: [...chromiumPrivacyArgs(), '--window-size=1240,860']});
  ({browser} = await createNativeBrowserSurface(host));
  const context = browser.defaultContext;
  const page = await context.newPage();
  const url = 'http://127.0.0.1:' + site.address().port;
  await page.goto(url);
  const button = page.getByRole('button');
  let hints = 0;
  const guard = managedInput(context, () => { hints++; });
  const count = async locator => Number(await locator.textContent());
  const human = async (message, expected) => {
    await page.bringToFront();
    await terminal.question(message + '，然后回到终端按回车。');
    assert.equal(await count(button), expected);
  };
  await human('请点击大按钮一次', 1);

  const timings = [];
  for (const enabled of [false, true]) {
    await guard(page, enabled);
    const startCount = await count(button);
    const latency = [];
    for (let i = 0; i < 100; i++) {
      const start = performance.now();
      await button.click();
      latency.push(performance.now() - start);
    }
    assert.equal(await count(button), startCount + 100);
    latency.sort((a, b) => a - b);
    timings.push({guard: enabled, completed: 100, p50Ms: latency[49], p95Ms: latency[94]});
  }
  await human('保护已开启，请再次点击大按钮一次', 201);
  assert.ok(hints >= 1, 'expected a native blocked press notification');
  console.table(timings);
} finally {
  terminal.close();
  await browser?.close().catch(() => {});
  await host?.close().catch(() => {});
  site.closeAllConnections();
  if (site.listening) await new Promise(resolve => site.close(resolve));
}
