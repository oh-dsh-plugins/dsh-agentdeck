// Same immutable AgentDeck archive, normal private prerequisite installs, real dsh profiles.
// This is the CLI boundary gate, not a replacement for ordinary regressions, replay or GUI acceptance.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { prepareNativeHost, readNativePrerequisites } from './prepare-native-host.mjs';

const exec = promisify(execFile);
const project = fileURLToPath(new URL('../', import.meta.url));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const args = process.argv.slice(2);
const option = name => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
const archiveArg = option('--archive'), output = option('--root'), repository = option('--native-repository');
const prerequisitePaths = option('--prerequisites')?.split(',');
assert.ok(archiveArg && isAbsolute(archiveArg) && output && isAbsolute(output) && repository && isAbsolute(repository));
assert.ok(prerequisitePaths?.length && prerequisitePaths.every(isAbsolute), 'Select explicit native artifact manifests.');
const manifest = JSON.parse(await readFile(join(project, 'package.json'), 'utf8'));
const declared = manifest.engines.dsh.split(/\s*\|\|\s*/u);
const requested = option('--versions')?.split(',') ?? declared;
assert.ok(requested.length && new Set(requested).size === requested.length);
for (const version of requested) assert.ok(declared.includes(version), `Unsupported native CLI target: ${version}`);
const versions = declared.filter(version => requested.includes(version));
const prerequisites = new Map();
for (const path of prerequisitePaths) {
  const data = JSON.parse(await readFile(path, 'utf8'));
  for (const cell of data.versions) if (versions.includes(cell.version)) {
    assert.ok(!prerequisites.has(cell.version), `Duplicate native prerequisite set: ${cell.version}`);
    await readNativePrerequisites(path, cell.version);
    prerequisites.set(cell.version, path);
  }
}
for (const version of versions) assert.ok(prerequisites.has(version), `Missing prepared native prerequisite set: ${version}`);
const archive = await realpath(archiveArg), source = await realpath(repository);
const sha256 = hash(await readFile(archive));
await mkdir(output, { recursive: true });
const root = await realpath(output);
assert.deepEqual(await readdir(root), [], 'Refuse to overwrite existing matrix evidence.');
await writeFile(join(root, '.agentdeck-native-cli.json'), JSON.stringify({ purpose: 'agentdeck-native-cli-matrix', archive, sha256 }, null, 2) + '\n', { flag: 'wx' });
const results = [];
for (const version of versions) {
  const cell = join(root, version);
  await mkdir(cell);
  const host = await prepareNativeHost({ prerequisites: prerequisites.get(version), version, output: join(cell, 'host') });
  const reference = join(cell, 'python-reference');
  await mkdir(reference);
  const tag = `dsh-v${version}`;
  const revision = execFileSync('git', ['rev-parse', tag], { cwd: source, encoding: 'utf8' }).trim();
  // Export the actual matching official SDK sources; this is not a substitute runtime.
  const sdkArchive = execFileSync('git', ['archive', '--format=tar', tag, 'package.json', 'LICENSE', 'python/sdk'], { cwd: source, maxBuffer: 32 * 1024 * 1024 });
  execFileSync('tar', ['-xf', '-', '-C', reference], { input: sdkArchive, maxBuffer: 1024 * 1024 });
  const sdkManifest = JSON.parse(await readFile(join(reference, 'package.json'), 'utf8'));
  assert.equal(sdkManifest.version, version);
  const pythonReference = { purpose: 'official-python-sdk-test-reference', version, tag, revision, archiveSha256: hash(sdkArchive) };
  await writeFile(join(reference, '.agentdeck-python-sdk.json'), JSON.stringify(pythonReference, null, 2) + '\n', { flag: 'wx' });
  const env = { ...process.env, PATH: dirname(process.execPath) + delimiter + process.env.PATH };
  for (const key of Object.keys(env)) if (key.startsWith('DSH_') || key.startsWith('AGENTDECK_') || ['NODE_PATH', 'NODE_OPTIONS'].includes(key)) delete env[key];
  Object.assign(env, { AGENTDECK_NATIVE_HOST_ROOT: host.host,
    AGENTDECK_NATIVE_HOST_RECEIPT: join(host.root, '.agentdeck-native-host.json'), AGENTDECK_PYTHON_SOURCE_ROOT: reference,
    AGENTDECK_ARCHIVE: archive, AGENTDECK_ARCHIVE_SHA256: sha256, FORCE_COLOR: '0' });
  const log = join(cell, 'cli-boundaries.log');
  let stdout;
  try {
    const result = await exec(process.execPath, ['--test', '--test-reporter=spec',
      'test/child-continuation-built-process.e2e.mjs', 'test/child-continuation-budget.e2e.mjs',
      'test/child-continuation-manual.e2e.mjs', 'test/child-continuation-owner-exit.e2e.mjs'],
    { cwd: project, env, timeout: 5 * 60_000, maxBuffer: 16 * 1024 * 1024 });
    stdout = result.stdout;
    await writeFile(log, result.stdout + '\n' + result.stderr, { flag: 'wx' });
  } catch (error) {
    await writeFile(log, String(error.stdout ?? '') + '\n' + String(error.stderr ?? '') + '\n' + error.message, { flag: 'wx' });
    throw new Error(`Native-adapted ${version} CLI boundary check failed (${error.code}); see ${log}`, { cause: error });
  }
  const counts = {};
  for (const name of ['tests', 'pass', 'fail', 'cancelled', 'skipped']) {
    const match = new RegExp(`\\b${name} (\\d+)$`, 'mu').exec(stdout);
    assert.ok(match, `Missing ${name} count in ${log}`);
    counts[name] = Number(match[1]);
  }
  assert.deepEqual(counts, { tests: 22, pass: 22, fail: 0, cancelled: 0, skipped: 0 });
  assert.equal(hash(await readFile(archive)), sha256, 'AgentDeck archive changed during compatibility verification.');
  results.push({ version, nativeAdapted: true, unmodifiedHost: false, sha256, counts, host, pythonReference });
  await writeFile(join(root, 'results.json'), JSON.stringify({ schemaVersion: 1, gate: 'real-cli-recovery-boundaries',
    archive, sha256, declaredVersions: declared, selectedVersions: versions, results,
    fullSixHostCliAcceptance: results.length === declared.length, ordinaryReplayAndGuiAcceptance: 'separate-required' }, null, 2) + '\n');
  console.log(`Passed native-adapted DSH ${version}: ${counts.pass}/${counts.tests} real CLI checks; archive ${sha256}`);
  if (!args.includes('--keep-hosts')) {
    const target = await realpath(host.root);
    assert.equal(target, join(cell, 'host')); assert.equal(dirname(target), cell);
    const marker = JSON.parse(await readFile(join(target, '.agentdeck-native-host.json'), 'utf8'));
    assert.equal(marker.purpose, 'agentdeck-isolated-native-adapted-host'); assert.equal(marker.buildId, host.buildId);
    await rm(target, { recursive: true });
  }
}
console.log(JSON.stringify({ gate: 'real-cli-recovery-boundaries', archive, sha256, versions: results.map(result => result.version),
  fullSixHostCliAcceptance: results.length === declared.length, ordinaryReplayAndGuiAcceptance: 'separate-required' }));
