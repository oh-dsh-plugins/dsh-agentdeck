import assert from 'node:assert/strict';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

async function fixture(operation) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agentdeck-link-preflight-')));
  const checkout = join(root, 'checkout');
  const host = join(root, 'host');
  const version = '0.2.3-alpha.2';
  const peers = ['@deepseek-ai/cordis', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-app-boot'];
  const json = (path, value) => writeFile(path, JSON.stringify(value));
  await mkdir(join(checkout, 'scripts'), { recursive: true });
  await mkdir(host);
  await json(join(checkout, 'package.json'), { type: 'module', engines: { dsh: version }, peerDependencies: Object.fromEntries(peers.map(name => [name, '*'])) });
  await json(join(host, 'package.json'), { name: '@deepseek-ai/dsh', version });
  for (const script of ['link-host.mjs', 'host-packages.mjs']) await copyFile(new URL('../scripts/' + script, import.meta.url), join(checkout, 'scripts', script));
  const add = async (name, dependencyVersion = name.includes('/dsh-') ? version : '4.2.0-alpha.1', entry = true) => {
    const directory = join(host, 'node_modules', name);
    await mkdir(directory, { recursive: true });
    await json(join(directory, 'package.json'), { name, version: dependencyVersion, main: 'index.js' });
    if (entry) await writeFile(join(directory, 'index.js'), 'module.exports = {};');
  };
  const execute = (extra = {}) => spawnSync(process.execPath, [join(checkout, 'scripts/link-host.mjs')], { cwd: checkout, encoding: 'utf8', env: { ...process.env, AGENTDECK_DSH_ROOT: host, AGENTDECK_EXPECT_DSH_VERSION: '', AGENTDECK_DSH_MODULE_ROOT: '', ...extra } });
  try { await operation({ root, checkout, host, version, peers, add, execute, json }); }
  finally {
    assert.ok(basename(root).startsWith('agentdeck-link-preflight-'));
    assert.equal(await realpath(root), root);
    await rm(root, { recursive: true, force: true });
  }
}

test('host link preflight reports a missing required peer before creating any links', () => fixture(async f => {
  await f.add(f.peers[0]); await f.add(f.peers[1]);
  const result = f.execute();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Missing required native peer @deepseek-ai\/dsh-app-boot/);
  assert.match(result.stderr, /AGENTDECK_DSH_ROOT/);
  assert.match(result.stderr, /do not install a second SDK closure/);
  await assert.rejects(lstat(join(f.checkout, 'node_modules', f.peers[0])), { code: 'ENOENT' });
}));

test('host link preflight rejects mixed versions and unresolvable peer entries', () => fixture(async f => {
  for (const name of f.peers) await f.add(name, name.includes('/dsh-') ? '0.2.3-alpha.1' : undefined);
  assert.match(f.execute().stderr, /Mixed native versions/);
  await f.add(f.peers[1]);
  await f.json(join(f.host, 'node_modules', f.peers[2], 'package.json'), { name: f.peers[2], version: f.version, exports: { '.': './missing.js' } });
  assert.match(f.execute().stderr, /Unresolvable required native peer/);
  await assert.rejects(lstat(join(f.checkout, 'node_modules', f.peers[0])), { code: 'ENOENT' });
}));

test('host link preflight preserves existing dependencies and avoids partial writes', () => fixture(async f => {
  for (const name of f.peers) await f.add(name);
  const conflict = join(f.checkout, 'node_modules', f.peers[2]);
  await mkdir(conflict, { recursive: true });
  await writeFile(join(conflict, 'user-content'), 'preserve');
  assert.match(f.execute().stderr, /Refusing to replace existing dependency/);
  assert.equal(await readFile(join(conflict, 'user-content'), 'utf8'), 'preserve');
  await assert.rejects(lstat(join(f.checkout, 'node_modules', f.peers[0])), { code: 'ENOENT' });
}));

test('host link preflight is idempotent for one supported closure and rejects Alpha.1', () => fixture(async f => {
  for (const name of f.peers) await f.add(name);
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = f.execute();
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).linked, f.peers);
    assert.equal(await readlink(join(f.checkout, 'node_modules', f.peers[2])), join(f.host, 'node_modules', f.peers[2]));
  }
  await f.json(join(f.host, 'package.json'), { name: '@deepseek-ai/dsh', version: '0.2.3-alpha.1' });
  assert.match(f.execute().stderr, /Unsupported DSH 0\.2\.3-alpha\.1/);
}));

test('an explicit hoisted module root remains resolved by the selected native CLI', () => fixture(async f => {
  const modules = join(f.root, 'node_modules');
  for (const name of f.peers) {
    const directory = join(modules, name);
    await mkdir(directory, { recursive: true });
    await f.json(join(directory, 'package.json'), { name, version: name.includes('/dsh-') ? f.version : '4.2.0-alpha.1', main: 'index.js' });
    await writeFile(join(directory, 'index.js'), 'module.exports = {};');
  }
  const result = f.execute({ AGENTDECK_DSH_MODULE_ROOT: modules });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).moduleRoot, modules);
  for (const name of f.peers) assert.equal(await readlink(join(f.checkout, 'node_modules', name)), join(modules, name));
}));

test('a module hint cannot select peers the native CLI actually resolves from another closure', () => fixture(async f => {
  const other = join(f.root, 'other-modules');
  for (const name of f.peers) {
    await f.add(name);
    const directory = join(other, name);
    await mkdir(directory, { recursive: true });
    await f.json(join(directory, 'package.json'), { name, version: name.includes('/dsh-') ? f.version : '4.2.0-alpha.1', main: 'index.js' });
    await writeFile(join(directory, 'index.js'), 'module.exports = {};');
  }
  const result = f.execute({ AGENTDECK_DSH_MODULE_ROOT: other });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Selected DSH resolved a different native peer/);
  await assert.rejects(lstat(join(f.checkout, 'node_modules', f.peers[0])), { code: 'ENOENT' });
}));
