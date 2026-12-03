#!/usr/bin/env node
// Build/test a task-owned source copy against one prepared official SDK closure.
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../', import.meta.url));
const root = join(project, '.agentdeck-dev/alpha3-migration');
const host = JSON.parse(await readFile(join(root, 'host/.agentdeck-stock-host.json'), 'utf8'));
assert.equal(host.status, 'prepared');
assert.equal(host.version, '0.2.3-alpha.3');
assert.equal(host.unmodifiedHost, true);
assert.equal(host.nativeAdapted, false);
assert.equal(await realpath(root), resolve(root));
assert.equal(await realpath(host.modules), join(root, 'host', 'node_modules'));
const target = await mkdtemp(join(root, 'work-'));
await writeFile(join(target, '.agentdeck-stage.json'), JSON.stringify({
  purpose: 'agentdeck-alpha3-source-stage', source: await realpath(project),
}) + '\n', { flag: 'wx' });
for (const name of ['src', 'scripts', 'test', 'assets', 'locale', 'docs', '.github', 'package.json', 'package-lock.json', 'tsconfig.json',
  'cordis.patch.yml', 'icon.svg', 'README.md', 'README.zh-CN.md', 'CHANGELOG.md', 'CONTRIBUTING.md', 'SECURITY.md', 'THIRD_PARTY_NOTICES.md', 'LICENSE']) {
  await cp(join(project, name), join(target, name), { recursive: true });
}
await symlink(host.modules, join(target, 'node_modules'), 'dir');
console.log(JSON.stringify({ stage: target, version: host.version, modules: host.modules }));
