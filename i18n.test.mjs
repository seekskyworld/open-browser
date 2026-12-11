import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import nodeMessages from './messages.zh-CN.mjs';
import './i18n.mjs';
import { checkSource, checkSkillTranslation, sourceHash } from './.github/scripts/check-i18n.mjs';

const run = promisify(execFile);
const root = fileURLToPath(new URL('.', import.meta.url));

test('language fallback, interpolation and localization resources retain all parameters', async () => {
  const { resolveLocale, translate } = globalThis.openBrowserI18n;
  assert.equal(resolveLocale('zh_Hans_CN.UTF-8'), 'zh-CN');
  assert.equal(resolveLocale('en-GB', 'zh'), 'en');
  assert.equal(resolveLocale(['fr-CA', 'zh-CN']), 'zh-CN');
  assert.equal(resolveLocale('fr-FR'), 'en');
  assert.equal(resolveLocale('C.UTF-8'), 'en');
  assert.equal(translate('zh-CN', 'Opened “{0}”', '$& {0}'), '已打开「$& {0}」');
  for (const catalogue of [globalThis.openBrowserChinese, nodeMessages]) {
    const fields = value => value.match(/\{\d+\}/g)?.sort() || [];
    for (const [english, chinese] of Object.entries(catalogue))
      assert.deepEqual(fields(chinese), fields(english), english);
  }
  for (const file of ['SKILL.md', 'SKILL.zh-CN.md', 'references/operations.en.md', 'references/operations.md']) {
    const base = new URL('skills/open-browser/' + file, import.meta.url);
    const contents = await readFile(base, 'utf8');
    for (const [, relative] of contents.matchAll(/\]\(([^)]+)\)/g)) await readFile(new URL(relative, base));
  }
});

test('CLI and stdio MCP expose both languages with identical tool schemas and error codes', async () => {
  const contracts = new Map();
  for (const [language, description, skillHeading] of [
    ['en', 'List the workspaces available to this agent.', 'Continue an existing page'],
    ['zh-CN', '列出当前 Agent 可访问的工作区。', '继续已有页面'],
  ]) {
    const env = { ...process.env, OPEN_BROWSER_LOCALE: language };
    const cli = (...args) => run(process.execPath, [path.join(root, 'cli.mjs'), ...args], { env });
    const { stdout } = await cli('--schema');
    const schema = JSON.parse(stdout);
    assert.equal(schema.find(tool => tool.name === 'listWorkspaces').description, description);
    assert.ok((await cli('skill')).stdout.includes(skillHeading));
    await assert.rejects(cli('--json', 'notAMethod'), error => {
      const detail = JSON.parse(error.stdout).error;
      return error.code === 1 && detail.code === 'UNKNOWN_METHOD' && detail.details.path === '$.method' &&
        detail.details.reason.includes('supported API method');
    });
    const client = new Client({ name: 'locale-test', version: '1' });
    try {
      await client.connect(new StdioClientTransport({ command: process.execPath,
        args: [path.join(root, 'mcp.mjs')], env: { OPEN_BROWSER_LOCALE: language } }));
      assert.deepEqual((await client.listTools()).tools, schema);
    } finally { await client.close(); }
    contracts.set(language, schema);
  }
  const english = contracts.get('en'), chinese = contracts.get('zh-CN');
  assert.equal(english.length, chinese.length);
  for (const [index, tool] of english.entries()) {
    assert.equal(chinese[index].name, tool.name);
    assert.deepEqual(chinese[index].inputSchema, tool.inputSchema);
    assert.match(chinese[index].description, /\p{Script=Han}/u, tool.name);
    assert.doesNotMatch(tool.description, /\p{Script=Han}/u, tool.name);
  }
});

test('translation checks reject missing copy and stale guides on either line ending', () => {
  const catalogue = { 'Save': '保存' };
  assert.deepEqual(checkSource('browser-extension/example.js', "t('Save')", catalogue), []);
  assert.equal(checkSource('browser-extension/example.js', "t('Archive')", catalogue).length, 1);
  assert.equal(checkSource('browser-extension/example.js', "button.textContent = 'Archive'", catalogue).length, 1);
  assert.equal(checkSource('ui.html', '<button>Archive</button>', catalogue).length, 1);
  assert.equal(checkSource('ui.html', '<button title="Archive" data-i18n-attrs="title"></button>', catalogue).length, 1);
  const english = 'Step one.\nStep two.\n';
  const chinese = '<!-- source-sha256: ' + sourceHash(english) + ' -->';
  assert.deepEqual(checkSkillTranslation(english.replaceAll('\n','\r\n'), chinese, 'guide'), []);
  assert.equal(checkSkillTranslation(english + 'New step.', chinese, 'guide').length, 1);
});
