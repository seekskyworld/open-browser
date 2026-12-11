import { lstat, mkdir, readFile, realpath, rename, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { profileStateDirectory } from './build-profile.mjs';

const sourceRoot = path.dirname(fileURLToPath(import.meta.url));
const defaultSkillSource = path.join(sourceRoot, 'skills', 'open-browser');

const agentRoots = [
  ['codex', '.codex'],
  ['claude-code', '.claude'],
  ['cursor', '.cursor'],
  ['windsurf', path.join('.codeium', 'windsurf')],
  ['windsurf-legacy', '.windsurf'],
  ['gemini-cli', '.gemini'],
  ['cline', '.cline'],
  ['roo-code', '.roo'],
  ['opencode', path.join('.config', 'opencode')],
].map(([name, relative]) => ({
  name,
  detect: path.join(os.homedir(), relative),
  root: path.join(os.homedir(), relative, 'skills'),
}));

function configuredRoots() {
  const extra = (process.env.OPEN_BROWSER_AGENT_SKILL_DIRS || '')
    .split(path.delimiter)
    .map(value => value.trim())
    .filter(Boolean)
    .map(value => path.resolve(value));
  return [...agentRoots, ...extra.map(root => ({ name: 'configured', root, configured: true }))];
}

async function isDirectory(pathname) {
  try {
    return (await stat(pathname)).isDirectory();
  } catch {
    return false;
  }
}

async function createDirectoryLink(source, relativeSource, link) {
  try {
    await symlink(relativeSource, link, 'dir');
  } catch (error) {
    if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
    await symlink(source, link, 'junction');
  }
}

async function linkSkill(root, source) {
  const link = path.join(root, 'open-browser');
  await mkdir(root, { recursive: true });
  const relativeSource = path.relative(await realpath(root), source) || '.';
  try {
    await createDirectoryLink(source, relativeSource, link);
    return { status: 'linked', path: link };
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  if (!(await lstat(link)).isSymbolicLink()) return { status: 'skipped_conflict', path: link };
  const current = await realpath(link).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (current === source) return { status: 'existing', path: link };
  if (current) {
    const manifest = await readFile(path.resolve(current, '../../package.json'), 'utf8').then(JSON.parse).catch(() => null);
    if (path.basename(current) !== 'open-browser' || path.basename(path.dirname(current)) !== 'skills' ||
        manifest?.name !== '@seekskyworld/open-browser') return { status: 'skipped_conflict', path: link };
  }
  const temporary = link + '.' + randomUUID();
  await createDirectoryLink(source, relativeSource, temporary);
  try {
    // Windows cannot replace a directory symlink with a rename. Prepare the
    // replacement first and accept a concurrent scan that installed it.
    if (process.platform === 'win32') await unlink(link).catch(error => { if (error.code !== 'ENOENT') throw error; });
    try { await rename(temporary, link); }
    catch (error) {
      if (await realpath(link).catch(() => null) !== source) throw error;
    }
  } finally {
    await rm(temporary, { force: true });
  }
  return { status: 'linked', path: link };
}

export async function installAgentSkillLinks({ source = defaultSkillSource } = {}) {
  if (process.env.NODE_TEST_CONTEXT || process.env.OPEN_BROWSER_AUTO_INSTALL_SKILLS === '0') return { disabled: true, links: [] };
  if (!(await isDirectory(source))) return { disabled: false, links: [], sourceMissing: true };
  source = await realpath(source);
  const links = [];
  const seen = new Set();
  for (const agent of configuredRoots()) {
    if (!agent.configured && !(await isDirectory(agent.detect))) continue;
    const root = path.resolve(agent.root);
    if (seen.has(root)) continue;
    seen.add(root);
    const result = await linkSkill(root, source).catch(error => ({
      status: 'skipped_error', path: path.join(root, 'open-browser'), code: error.code || 'unknown',
    }));
    links.push({ agent: agent.name, ...result });
  }
  return { disabled: false, links, source: path.resolve(source) };
}

// Desktop starts always discover new agents. Short-lived Skill commands
// share a recent successful scan across processes using this profile.
export async function autoInstallSkillLinks({ useCache = false } = {}) {
  if (process.env.NODE_TEST_CONTEXT || process.env.OPEN_BROWSER_AUTO_INSTALL_SKILLS === '0') return;
  const verbose = process.env.OPEN_BROWSER_SKILLS_VERBOSE === '1';
  try {
    const stateDir = profileStateDirectory();
    const marker = path.join(stateDir, 'skill-links.json');
    const key = JSON.stringify([defaultSkillSource, ...configuredRoots().map(agent => agent.root)]);
    if (useCache) {
      const saved = await readFile(marker, 'utf8').then(JSON.parse).catch(() => null);
      const age = Date.now() - saved?.checkedAt;
      if (saved?.key === key && age >= 0 && age < 10 * 60_000) return;
    }
    const result = await installAgentSkillLinks();
    if (verbose) console.error(JSON.stringify({ skillLinks: result }));
    if (result.sourceMissing || result.links.some(link => link.status === 'skipped_error')) return;
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    const temporary = marker + '.' + randomUUID();
    try {
      await writeFile(temporary, JSON.stringify({ key, checkedAt: Date.now() }), { mode: 0o600, flag: 'wx' });
      await rename(temporary, marker);
    } finally {
      await rm(temporary, { force: true });
    }
  } catch (error) {
    if (verbose) console.error(JSON.stringify({ skillLinksError: error.message }));
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  installAgentSkillLinks().then(result => {
    process.stdout.write(JSON.stringify(result) + '\n');
  }).catch(error => {
    process.stderr.write(JSON.stringify({ error: error.message }) + '\n');
    process.exitCode = 1;
  });
}
