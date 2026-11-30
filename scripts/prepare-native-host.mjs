// Prepare a new isolated host through normal npm dependency installation only.
// The original CLI is installed unchanged; no profile or installed package is patched.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { hostPackages } from './host-packages.mjs';
import { nativePackages } from './prepare-native-prerequisites.mjs';

const exec = promisify(execFile);
const project = fileURLToPath(new URL('../', import.meta.url));
const hash = (bytes, algorithm = 'sha256') => createHash(algorithm).update(bytes).digest(algorithm === 'sha512' ? 'base64' : 'hex');
const json = async path => JSON.parse(await readFile(path, 'utf8'));

export async function readNativePrerequisites(manifestPath, version) {
  const path = await realpath(manifestPath);
  const manifest = await json(path);
  assert.equal(manifest.schemaVersion, 1); assert.equal(manifest.purpose, 'agentdeck-native-prerequisites');
  assert.match(manifest.buildId, /^[a-f0-9]{64}$/u);
  const matches = manifest.versions.filter(cell => cell.version === version);
  assert.equal(matches.length, 1, `Select exactly one prerequisite set for ${version}.`);
  const cell = matches[0];
  assert.equal(cell.nativeAdapted, true);
  assert.deepEqual(cell.packages.map(pkg => pkg.name).sort(), nativePackages.map(pkg => pkg.name).sort());
  const packages = [];
  for (const pkg of cell.packages) {
    assert.equal(pkg.version, version);
    assert.ok(!isAbsolute(pkg.archive));
    const archive = await realpath(resolve(dirname(path), pkg.archive));
    const rel = relative(dirname(path), archive);
    assert.ok(!rel.startsWith('..') && !isAbsolute(rel), 'Prerequisite archive escapes its artifact directory.');
    const bytes = await readFile(archive);
    assert.equal(hash(bytes), pkg.sha256, `Prerequisite bytes changed: ${pkg.name}`);
    assert.equal('sha512-' + hash(bytes, 'sha512'), pkg.integrity, `Prerequisite integrity changed: ${pkg.name}`);
    packages.push({ ...pkg, archive });
  }
  return { path, sha256: hash(await readFile(path)), manifest, cell: { ...cell, packages } };
}

/** A private install project keeps the CLI's own manifest and all implementation files untouched. */
export function nativeHostManifest(cli, delivery, prerequisites) {
  const version = prerequisites.cell.version;
  assert.equal(cli.name, '@deepseek-ai/dsh'); assert.equal(cli.version, version);
  assert.ok(delivery.engines.dsh.split(/\s*\|\|\s*/u).includes(version));
  const dependencies = { ...cli.dependencies, ...cli.devDependencies, '@deepseek-ai/dsh': version };
  for (const name of [...hostPackages(delivery), '@deepseek-ai/dsh-sdk-client', '@deepseek-ai/dsh-llm-replay']) {
    if (name.startsWith('@deepseek-ai/dsh-')) dependencies[name] = version;
  }
  const overrides = {};
  for (const pkg of prerequisites.cell.packages) {
    dependencies[pkg.name] = `file:${pkg.archive}`;
    overrides[pkg.name] = `$${pkg.name}`;
  }
  return { name: 'agentdeck-isolated-native-adapted-host', private: true, type: 'module',
    dependencies, overrides, agentdeckNativeHost: { schemaVersion: 1, baseHostVersion: version, buildId: prerequisites.manifest.buildId } };
}

export async function prepareNativeHost({ prerequisites: selected, version, output }) {
  assert.ok(isAbsolute(selected) && isAbsolute(output), 'Use absolute prerequisite and new host paths.');
  const prerequisites = await readNativePrerequisites(selected, version);
  const delivery = await json(join(project, 'package.json'));
  assert.ok(delivery.engines.dsh.split(/\s*\|\|\s*/u).includes(version));
  const root = resolve(output);
  await mkdir(root, { recursive: true });
  assert.deepEqual(await readdir(root), [], 'Refuse to modify an existing or unowned host installation.');
  const receiptPath = join(root, '.agentdeck-native-host.json');
  const receipt = { schemaVersion: 1, purpose: 'agentdeck-isolated-native-adapted-host', status: 'preparing',
    version, buildId: prerequisites.manifest.buildId, prerequisiteManifest: prerequisites.path,
    prerequisiteSha256: prerequisites.sha256, root, unmodifiedHost: false };
  await writeFile(receiptPath, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' });
  const env = { ...process.env, PATH: dirname(process.execPath) + delimiter + process.env.PATH };
  for (const key of Object.keys(env)) if (key.startsWith('DSH_') || ['NODE_PATH', 'NODE_OPTIONS', 'AGENTDECK_DSH_ROOT'].includes(key)) delete env[key];
  async function run(args, log) {
    try {
      const result = await exec('npm', args, { cwd: root, env, timeout: 10 * 60_000, maxBuffer: 16 * 1024 * 1024 });
      await writeFile(join(root, log), result.stdout + '\n' + result.stderr);
      return result.stdout;
    } catch (error) {
      await writeFile(join(root, log), String(error.stdout ?? '') + '\n' + String(error.stderr ?? '') + '\n' + error.message);
      throw new Error(`Isolated npm command failed (${error.code}); see ${join(root, log)}`, { cause: error });
    }
  }
  const cli = JSON.parse(await run(['view', `@deepseek-ai/dsh@${version}`, '--json', '--registry=https://registry.npmjs.org/', '--loglevel=error'], 'cli-metadata.log'));
  const manifest = nativeHostManifest(cli, delivery, prerequisites);
  const manifestPath = join(root, 'package.json');
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
  const modules = join(root, 'node_modules');
  let phase = 0;
  for (;;) {
    await run(['install', '--include=dev', '--legacy-peer-deps', '--ignore-scripts', '--no-audit', '--no-fund'], `install-${phase++}.log`);
    const required = new Map();
    for (const name of await readdir(join(modules, '@deepseek-ai'))) {
      const pkg = await json(join(modules, '@deepseek-ai', name, 'package.json'));
      if (name.startsWith('dsh-')) assert.equal(pkg.version, version, `Mixed native version: ${pkg.name}`);
      for (const dependency of Object.keys(pkg.dependencies ?? {})) if (dependency.startsWith('@deepseek-ai/dsh-')) required.set(dependency, version);
      for (const [dependency, range] of Object.entries(pkg.peerDependencies ?? {})) {
        if (!pkg.peerDependenciesMeta?.[dependency]?.optional) required.set(dependency, dependency.startsWith('@deepseek-ai/dsh-') ? version : range);
      }
    }
    const missing = [];
    for (const [name, range] of required) {
      try { await readFile(join(modules, name, 'package.json')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; missing.push([name, range]); }
    }
    if (!missing.length) break;
    assert.ok(missing.every(([name]) => !Object.hasOwn(manifest.dependencies, name)), 'Native SDK installation did not make progress.');
    for (const [name, range] of missing) manifest.dependencies[name] = range;
    // This is our newly created install-project manifest, not the CLI package.
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  }
  const host = await realpath(join(modules, '@deepseek-ai/dsh'));
  const hostManifest = await json(join(host, 'package.json'));
  assert.equal(hostManifest.name, cli.name); assert.equal(hostManifest.version, cli.version);
  const lock = await json(join(root, 'package-lock.json'));
  assert.equal(lock.packages['node_modules/@deepseek-ai/dsh'].integrity, cli.dist.integrity, 'The CLI must remain the original published artifact.');
  const native = createRequire(join(host, 'package.json'));
  const closure = await realpath(modules);
  const identities = [];
  for (const name of await readdir(join(modules, '@deepseek-ai'))) {
    const pkgRoot = join(modules, '@deepseek-ai', name);
    const pkg = await json(join(pkgRoot, 'package.json'));
    if (!name.startsWith('dsh-')) continue;
    const req = createRequire(join(pkgRoot, 'package.json'));
    for (const dependency of new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.peerDependencies ?? {})])) {
      if (!dependency.startsWith('@deepseek-ai/dsh-') && dependency !== '@deepseek-ai/cordis') continue;
      let expected;
      try { expected = await realpath(native.resolve(dependency + '/package.json')); }
      catch (error) { if (error.code === 'MODULE_NOT_FOUND' && pkg.peerDependenciesMeta?.[dependency]?.optional) continue; throw error; }
      const actual = await realpath(req.resolve(dependency + '/package.json'));
      assert.equal(actual, expected, `Duplicate native/registry instance: ${pkg.name} -> ${dependency}`);
      assert.ok(actual.startsWith(closure + sep), `Native dependency escaped the isolated closure: ${dependency}`);
      identities.push([pkg.name, dependency]);
    }
  }
  for (const pkg of prerequisites.cell.packages) {
    const installed = await json(native.resolve(pkg.name + '/package.json'));
    assert.equal(installed.name, pkg.name); assert.equal(installed.version, version);
    assert.equal(installed.agentdeckNative?.buildId, prerequisites.manifest.buildId);
    assert.equal(installed.agentdeckNative?.baseHostVersion, version);
    assert.equal(lock.packages[`node_modules/${pkg.name}`].integrity, pkg.integrity);
  }
  const cliPath = join(host, hostManifest.bin.dsh);
  const complete = { ...receipt, status: 'prepared', root: await realpath(root), host, modules: closure,
    cli: cliPath, cliSha256: hash(await readFile(cliPath)), originalCliIntegrity: cli.dist.integrity,
    nativeAdapted: true, registryIdentityEdges: identities.length, behavioralAcceptance: 'pending' };
  await writeFile(receiptPath, JSON.stringify(complete, null, 2) + '\n');
  console.log(JSON.stringify({ receipt: receiptPath, ...complete }));
  return complete;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const option = name => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
  const prerequisites = option('--prerequisites'), version = option('--version'), output = option('--output');
  if (!prerequisites || !version || !output) throw new Error('Usage: node scripts/prepare-native-host.mjs --prerequisites /absolute/native-prerequisites.json --version exact-version --output /absolute/new-host');
  await prepareNativeHost({ prerequisites, version, output });
}
