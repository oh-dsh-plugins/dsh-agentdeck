#!/usr/bin/env node
// Prepare one task-owned stock SDK closure for the selected DSH release.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { hostPackages } from './host-packages.mjs';

const exec = promisify(execFile);
const project = fileURLToPath(new URL('../', import.meta.url));
const json = async path => JSON.parse(await readFile(path, 'utf8'));

export async function prepareStockHost(output, targetVersion, cache) {
  const delivery = await json(join(project, 'package.json'));
  assert.ok(delivery.engines.dsh.split(/\s*\|\|\s*/).includes(targetVersion), `Unsupported stock host: ${targetVersion}`);
  assert.ok(isAbsolute(output), 'Use an absolute task-owned host directory.');
  const root = resolve(output);
  await mkdir(root, { recursive: true });
  assert.equal(await realpath(root), root, 'Refuse a symlinked host directory.');
  const receiptPath = join(root, '.agentdeck-stock-host.json');
  let receipt;
  try {
    receipt = await json(receiptPath);
    assert.equal(receipt.purpose, 'agentdeck-isolated-stock-host');
    assert.equal(receipt.version, targetVersion);
    assert.equal(receipt.root, root);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    assert.deepEqual(await readdir(root), [], 'Refuse an unowned nonempty directory.');
    receipt = { purpose: 'agentdeck-isolated-stock-host', version: targetVersion, root, status: 'preparing' };
    await writeFile(receiptPath, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' });
  }
  const response = await fetch(`https://registry.npmjs.org/@deepseek-ai%2fdsh/${targetVersion}`);
  assert.equal(response.status, 200, 'Exact published CLI metadata must be available.');
  const cli = await response.json();
  assert.equal(cli.name, '@deepseek-ai/dsh');
  assert.equal(cli.version, targetVersion);
  const dependencies = { ...cli.dependencies, ...cli.devDependencies, '@deepseek-ai/dsh': targetVersion };
  for (const original of hostPackages(delivery, targetVersion)) {
    const name = original === '@deepseek-ai/dsh-tool-executor-native' ? '@deepseek-ai/dsh-tool-registry-native' : original;
    if (name.startsWith('@deepseek-ai/dsh-')) dependencies[name] = targetVersion;
  }
  dependencies['@deepseek-ai/dsh-tool-registry-ptc'] = targetVersion;
  const manifestPath = join(root, 'package.json');
  const manifest = { name: 'agentdeck-isolated-stock-host', private: true, type: 'module', dependencies };
  const env = { ...process.env, PATH: dirname(process.execPath) + delimiter + process.env.PATH,
    npm_config_cache: cache ?? join(root, '.npm-cache') };
  for (const key of Object.keys(env)) {
    if (key.startsWith('DSH_') || key.startsWith('AGENTDECK_') || ['NODE_PATH', 'NODE_OPTIONS'].includes(key)) delete env[key];
  }
  const modules = join(root, 'node_modules');
  let complete = false;
  for (let phase = 0; phase < 8; phase++) {
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    const log = join(root, `install-${phase}.log`);
    try {
      const result = await exec('npm', ['install', '--include=dev', '--legacy-peer-deps', '--ignore-scripts', '--no-audit', '--no-fund', '--registry=https://registry.npmjs.org/'],
        { cwd: root, env, timeout: 10 * 60_000, maxBuffer: 16 * 1024 * 1024 });
      await writeFile(log, result.stdout + '\n' + result.stderr);
    } catch (error) {
      await writeFile(log, String(error.stdout ?? '') + '\n' + String(error.stderr ?? '') + '\n' + error.message);
      throw new Error(`Stock SDK installation failed (${error.code}); see ${log}`, { cause: error });
    }
    const required = new Map();
    for (const name of await readdir(join(modules, '@deepseek-ai'))) {
      const pkg = await json(join(modules, '@deepseek-ai', name, 'package.json'));
      if (name.startsWith('dsh-')) assert.equal(pkg.version, targetVersion, `Mixed SDK version: ${pkg.name}`);
      for (const [dependency, range] of Object.entries({ ...pkg.dependencies,
        ...Object.fromEntries(Object.entries(pkg.peerDependencies ?? {}).filter(([key]) => !pkg.peerDependenciesMeta?.[key]?.optional)) })) {
        required.set(dependency, dependency.startsWith('@deepseek-ai/dsh-') ? targetVersion : range);
      }
    }
    const missing = [];
    for (const [name, range] of required) {
      try { await readFile(join(modules, name, 'package.json')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; missing.push([name, range]); }
    }
    if (!missing.length) { complete = true; break; }
    assert.ok(missing.every(([name]) => !Object.hasOwn(manifest.dependencies, name)), 'SDK dependency closure stopped making progress.');
    for (const [name, range] of missing) manifest.dependencies[name] = range;
  }
  assert.ok(complete, 'SDK closure exceeded the bounded install phases.');
  const host = join(modules, '@deepseek-ai/dsh');
  const lock = await json(join(root, 'package-lock.json'));
  assert.equal(lock.packages['node_modules/@deepseek-ai/dsh'].integrity, cli.dist.integrity);
  const hostRequire = createRequire(join(host, 'package.json'));
  let identityEdges = 0;
  for (const name of await readdir(join(modules, '@deepseek-ai'))) {
    if (!name.startsWith('dsh-')) continue;
    const pkgRoot = join(modules, '@deepseek-ai', name);
    const pkg = await json(join(pkgRoot, 'package.json'));
    const from = createRequire(join(pkgRoot, 'package.json'));
    for (const dependency of new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.peerDependencies ?? {})])) {
      if (!dependency.startsWith('@deepseek-ai/dsh-') && dependency !== '@deepseek-ai/cordis') continue;
      let expected;
      try { expected = await realpath(hostRequire.resolve(dependency + '/package.json')); }
      catch (error) { if (error.code === 'MODULE_NOT_FOUND' && pkg.peerDependenciesMeta?.[dependency]?.optional) continue; throw error; }
      const actual = await realpath(from.resolve(dependency + '/package.json'));
      assert.equal(actual, expected, `Duplicate native instance: ${pkg.name} -> ${dependency}`);
      assert.ok(actual.startsWith(modules + sep), 'SDK dependency escaped the isolated closure.');
      identityEdges++;
    }
  }
  receipt = { ...receipt, status: 'prepared', host, modules, unmodifiedHost: true, nativeAdapted: false,
    originalCliIntegrity: cli.dist.integrity, registryIdentityEdges: identityEdges, behavioralAcceptance: 'pending' };
  await writeFile(receiptPath, JSON.stringify(receipt, null, 2) + '\n');
  console.log(JSON.stringify(receipt));
  return receipt;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert.ok(process.argv[2] && process.argv[3], 'Usage: node scripts/prepare-stock-host.mjs /absolute/new-host version');
  await prepareStockHost(process.argv[2], process.argv[3]);
}
