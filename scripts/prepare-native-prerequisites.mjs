// Local, private native prerequisite archives; never publishes or changes an installed host.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const project = fileURLToPath(new URL('../', import.meta.url));
const registry = 'https://registry.npmjs.org/';
export const nativePackages = Object.freeze([
  ['@deepseek-ai/dsh-agent', 'packages/core/agent'],
  ['@deepseek-ai/dsh-agent-loop', 'packages/core/agent-loop'],
  ['@deepseek-ai/dsh-subagent', 'packages/subagent/subagent'],
  ['@deepseek-ai/dsh-tool-subagent', 'packages/subagent/tool-subagent'],
  ['@deepseek-ai/dsh-fs', 'packages/fs/fs'],
  ['@deepseek-ai/dsh-tool-fs', 'packages/fs/tool-fs'],
].map(([name, directory]) => Object.freeze({ name, directory })));
const rcFamily = new Set(['0.2.2-rc.2', '0.2.2-rc.3', '0.2.2-rc.4', '0.2.2-rc.5']);
const supported = new Set(['0.2.2-rc.1', ...rcFamily, '0.2.3-alpha.2']);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

/** Exact versions only; shared implementation still needs a source-equivalence proof. */
export function validateNativeVersions(sourceVersion, versions) {
  assert.ok(supported.has(sourceVersion), `Unsupported native source: ${sourceVersion}`);
  assert.ok(versions.length && new Set(versions).size === versions.length, 'Select distinct fixed host versions.');
  for (const version of versions) {
    assert.ok(supported.has(version), `Unsupported prerequisite host: ${version}`);
    assert.ok(version === sourceVersion || rcFamily.has(version) && rcFamily.has(sourceVersion),
      `A ${sourceVersion} build needs a separate backport before targeting ${version}.`);
  }
}

/** Preserve the selected published host's dependencies and exports, but label our archive as private and adapted. */
export function adaptedManifest(upstream, expected, evidence) {
  assert.equal(upstream.name, expected.name, 'Registry package identity changed.');
  assert.equal(upstream.version, expected.version, 'Registry package version changed.');
  assert.match(upstream.dist?.integrity ?? '', /^sha512-/u, 'Published integrity metadata is required.');
  assert.ok(upstream.dist?.tarball?.startsWith(registry), 'Use the original official registry package metadata.');
  const fields = ['name', 'version', 'description', 'type', 'license', 'main', 'types', 'exports',
    'dependencies', 'peerDependencies', 'peerDependenciesMeta', 'engines', 'repository', 'sideEffects'];
  const manifest = Object.fromEntries(fields.filter(key => Object.hasOwn(upstream, key)).map(key => [key, structuredClone(upstream[key])]));
  manifest.private = true;
  manifest.files = ['lib', 'src', 'locale', 'assets', 'AGENTDECK-NATIVE.md'];
  manifest.agentdeckNative = { schemaVersion: 1, protocolVersion: 1, baseHostVersion: expected.version,
    ...evidence, unmodifiedUpstream: false, upstream: { tarball: upstream.dist.tarball, integrity: upstream.dist.integrity } };
  return manifest;
}

/** Keep a per-host descriptor self-contained when it is written inside that host's directory. */
export function nativeCellManifest(manifest, version) {
  const cell = manifest.versions.find(value => value.version === version);
  assert.ok(cell, `Missing prerequisite cell: ${version}`);
  return { ...manifest, versions: [{ ...cell, packages: cell.packages.map(pkg => ({ ...pkg,
    archive: relative(version, pkg.archive).replaceAll('\\', '/'),
  })) }] };
}

async function command(bin, args, cwd) {
  const result = await exec(bin, args, { cwd, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 });
  return result.stdout;
}
async function json(path) { return JSON.parse(await readFile(path, 'utf8')); }
async function digestTree(root) {
  const files = [];
  async function visit(directory) {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const path = join(directory, entry.name);
      assert.ok(!entry.isSymbolicLink(), `Do not package an aliased build input: ${path}`);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) files.push({ path: relative(root, path).replaceAll('\\', '/'), sha256: sha256(await readFile(path)) });
    }
  }
  await visit(root);
  assert.ok(files.length, `Empty build input: ${root}`);
  return { sha256: sha256(JSON.stringify(files)), files: files.length };
}
function exportedFiles(value) {
  if (typeof value === 'string') return value.startsWith('./') && !value.includes('*') ? [value.slice(2)] : [];
  if (Array.isArray(value)) return value.flatMap(exportedFiles);
  return value && typeof value === 'object' ? Object.values(value).flatMap(exportedFiles) : [];
}

/** Package an existing native build into a new task-owned directory; no dependency installation occurs here. */
export async function prepareNativePrerequisites({ source, versions, output }) {
  assert.ok(isAbsolute(source), 'Select an absolute task-owned native source checkout.');
  assert.ok(isAbsolute(output), 'Select an absolute new prerequisite output directory.');
  const root = await realpath(source);
  const sourceManifest = await json(join(root, 'package.json'));
  assert.equal(sourceManifest.name, '@deepseek-ai/dsh-root', 'Not a native source checkout.');
  validateNativeVersions(sourceManifest.version, versions);
  const delivery = await json(join(project, 'package.json'));
  for (const version of versions) assert.ok(delivery.engines.dsh.split(/\s*\|\|\s*/u).includes(version));
  const revision = (await command('git', ['rev-parse', 'HEAD'], root)).trim();
  assert.equal(revision, (await command('git', ['rev-parse', `dsh-v${sourceManifest.version}`], root)).trim(), 'Native build is not based on its exact official tag.');
  for (const version of versions) if (version !== sourceManifest.version) {
    // A common implementation is admitted only when every bundled package source is identical at the two original tags.
    await command('git', ['diff', '--exit-code', `dsh-v${sourceManifest.version}`, `dsh-v${version}`, '--',
      ...nativePackages.map(pkg => `${pkg.directory}/src`)], root);
  }
  const { default: Subagents } = await import(pathToFileURL(join(root, 'packages/subagent/subagent/lib/index.js')).href);
  const { FileSystem } = await import(pathToFileURL(join(root, 'packages/fs/fs/lib/index.js')).href);
  assert.equal(Subagents.prototype.settlementContinuationVersion, 1, 'Build the native continuation implementation first.');
  for (const name of ['bindSettlementStart', 'registerSettlementCoordinator', 'reattachSettlement', 'reconcileFinalDelivery']) assert.equal(typeof Subagents.prototype[name], 'function');
  assert.equal(FileSystem.prototype.textMutationEventsVersion, 1, 'Build the authoritative mutation facts first.');
  const inputs = [];
  for (const pkg of nativePackages) {
    assert.equal((await json(join(root, pkg.directory, 'package.json'))).name, pkg.name);
    inputs.push({ ...pkg, source: await digestTree(join(root, pkg.directory, 'src')), artifacts: await digestTree(join(root, pkg.directory, 'lib')) });
  }
  const buildId = sha256(JSON.stringify({ revision, inputs }));
  const destination = resolve(output);
  const rel = relative(root, destination);
  assert.ok(rel.startsWith('..') || isAbsolute(rel), 'Keep output outside the native source checkout.');
  await mkdir(destination, { recursive: true });
  assert.deepEqual(await readdir(destination), [], 'Refuse to overwrite an existing prerequisite output.');
  await writeFile(join(destination, '.agentdeck-native-prerequisites.json'), JSON.stringify({ purpose: 'agentdeck-native-prerequisites', buildId }, null, 2) + '\n', { flag: 'wx' });
  const result = { schemaVersion: 1, purpose: 'agentdeck-native-prerequisites', buildId,
    implementationBaseVersion: sourceManifest.version, sourceRevision: revision, inputs,
    behavioralAcceptance: 'separate-required', versions: [] };
  for (const version of versions) {
    const cell = join(destination, version);
    await mkdir(cell);
    const packages = [];
    for (const pkg of nativePackages) {
      const upstream = JSON.parse(await command('npm', ['view', `${pkg.name}@${version}`, '--json', '--registry', registry, '--loglevel=error'], destination));
      const manifest = adaptedManifest(upstream, { name: pkg.name, version }, { buildId,
        implementationBaseVersion: sourceManifest.version, sourceRevision: revision });
      const stage = join(cell, pkg.name.split('/')[1]);
      await mkdir(stage);
      for (const name of ['lib', 'src', 'locale', 'assets', 'README.md', 'README.zh.md']) {
        const from = join(root, pkg.directory, name);
        try { await stat(from); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        await cp(from, join(stage, name), { recursive: true, errorOnExist: true, force: false });
      }
      await cp(join(root, 'LICENSE'), join(stage, 'LICENSE'), { errorOnExist: true, force: false });
      await writeFile(join(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
      await writeFile(join(stage, 'AGENTDECK-NATIVE.md'), `# AgentDeck native prerequisite\n\nThis private local archive adapts the official ${version} public native package for finite same-child recovery. It is not the original registry artifact or a published upstream release.\n\nAll six prerequisite packages in this host cell must share build identifier \`${buildId}\`. The original native service names, dependency versions, exports and configuration entry names remain unchanged. Install the complete local set only into an explicitly selected isolated host closure; this packaging command does not install it.\n\nThe implementation provides pre-notification settlement ownership, durable identified-input admission, same-child continuation, final-delivery reconciliation and authoritative completed-text-mutation facts. Packaging and interface checks do not establish behavioral compatibility; use the real CLI/SDK and ordinary native regressions separately.\n`, { flag: 'wx' });
      const packed = JSON.parse(await command('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', cell, '--loglevel=error'], stage));
      assert.equal(packed.length, 1);
      const archive = packed[0];
      assert.equal(archive.name, pkg.name); assert.equal(archive.version, version);
      assert.equal(archive.filename, archive.filename.split(/[\\/]/u).at(-1));
      const names = new Set(archive.files.map(file => file.path));
      for (const name of ['package.json', 'LICENSE', 'AGENTDECK-NATIVE.md', 'lib/index.js', ...exportedFiles(manifest.exports)]) assert.ok(names.has(name), `Missing packed public file ${pkg.name}: ${name}`);
      const archivePath = join(cell, archive.filename);
      packages.push({ name: pkg.name, version, archive: relative(destination, archivePath).replaceAll('\\', '/'),
        sha256: sha256(await readFile(archivePath)), integrity: archive.integrity, bytes: (await stat(archivePath)).size,
        upstreamIntegrity: upstream.dist.integrity, upstreamTarball: upstream.dist.tarball });
      console.log(JSON.stringify({ packagedNative: pkg.name, host: version, buildId }));
    }
    result.versions.push({ version, nativeAdapted: true, behavioralAcceptance: 'pending', packages });
    await writeFile(join(cell, 'native-prerequisites.json'), JSON.stringify(nativeCellManifest(result, version), null, 2) + '\n', { flag: 'wx' });
  }
  await writeFile(join(destination, 'native-prerequisites.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ nativePrerequisites: join(destination, 'native-prerequisites.json'), versions, buildId, behavioralAcceptance: 'pending' }));
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const option = name => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
  const source = option('--source');
  const output = option('--output');
  const versions = option('--versions')?.split(',');
  if (!source || !output || !versions) throw new Error('Usage: node scripts/prepare-native-prerequisites.mjs --source /absolute/native-source --versions exact,versions --output /absolute/new-output');
  await prepareNativePrerequisites({ source, versions, output });
}
