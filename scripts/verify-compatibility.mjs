#!/usr/bin/env node
// Verify one immutable archive in isolated stock host and upgrade cells.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { prepareStockHost } from './prepare-stock-host.mjs';
import { completeMatrix, upgradeMatrix } from './upgrade-matrix.mjs';

const exec = promisify(execFile);
const source = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const option = name => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
assert.ok(!args.includes('--native-prerequisites'), 'The compatibility gate accepts only unmodified stock hosts.');
const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
const declared = manifest.engines.dsh.split(/\s*\|\|\s*/);
assert.ok(declared.length && declared.every(v => /^0\.(3\.0-rc|4\.0-alpha)\.\d+$/.test(v)));
const requested = option('--versions')?.split(',') ?? declared;
assert.ok(requested.length && new Set(requested).size === requested.length && requested.every(version => declared.includes(version)), 'Request distinct supported versions.');
const versions = declared.filter(version => requested.includes(version));
const fullDeclaredHostSet = versions.length === declared.length;
const strict = args.includes('--require-full-support');
if (strict) assert.ok(fullDeclaredHostSet, 'Release acceptance needs every declared host.');
const requestedRoot = resolve(option('--root') ?? join(source, '.agentdeck-dev', 'compatibility'));
await mkdir(requestedRoot, { recursive: true });
const root = await realpath(requestedRoot);
const marker = join(root, '.agentdeck-compatibility.json');
try { assert.equal(JSON.parse(await readFile(marker, 'utf8')).purpose, 'agentdeck-isolated-compatibility'); }
catch (error) {
  if (error.code !== 'ENOENT') throw error;
  assert.deepEqual(await readdir(root), [], 'Refuse an unowned nonempty root');
  await writeFile(marker, JSON.stringify({ purpose: 'agentdeck-isolated-compatibility' }), { flag: 'wx' });
}
const lockPath = join(root, '.compatibility-running');
try { await mkdir(lockPath); }
catch (error) {
  if (error.code !== 'EEXIST') throw error;
  throw new Error(`Compatibility check already holds this root: ${root}. Use a fresh --root for a separate run.`);
}
await using rootLock = { async [Symbol.asyncDispose]() { await rmdir(lockPath); } };
const reportPath = join(root, 'results.json');
// A failed attempt must not leave an earlier report at the current report path.
try { await unlink(reportPath); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
const env = { ...process.env, npm_config_cache: join(root, 'npm-cache') };
for (const key of Object.keys(env)) if (key.startsWith('DSH_') || key.startsWith('AGENTDECK_') || ['NODE_PATH', 'NODE_OPTIONS'].includes(key)) delete env[key];
async function run(command, argv, cwd, log, extra = {}) {
  try {
    const out = await exec(command, argv, { cwd, env: { ...env, ...extra }, timeout: 10 * 60_000, maxBuffer: 16 * 1024 * 1024 });
    await writeFile(log, out.stdout + '\n' + out.stderr); return out.stdout;
  } catch (error) {
    await writeFile(log, String(error.stdout ?? '') + '\n' + String(error.stderr ?? '') + '\n' + error.message);
    throw new Error(`Command failed (${error.code}); see ${log}\n${String(error.stdout ?? error.stderr ?? '').slice(-2500)}`);
  }
}
const archive = await realpath(resolve(option('--archive') ?? join(source, 'artifacts', `dsh-agentdeck-${manifest.version}.tgz`)));
const bytes = await readFile(archive);
const sha256 = createHash('sha256').update(bytes).digest('hex');
const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
async function verifyHost(targetVersion) {
const cell = await mkdtemp(join(root, `${targetVersion}-`));
const prefix = join(cell, 'host');
// Reuse downloaded tarballs across retries, never installed modules or receipts.
await prepareStockHost(prefix, targetVersion, env.npm_config_cache);
const host = join(prefix, 'node_modules', '@deepseek-ai', 'dsh');
const cellEnv = { AGENTDECK_DSH_ROOT: host, AGENTDECK_DSH_MODULE_ROOT: join(prefix, 'node_modules'),
  AGENTDECK_DSH_CLOSURE_ROOT: prefix, AGENTDECK_EXPECT_DSH_VERSION: targetVersion };
const isolation = join(cell, 'profile'); await mkdir(isolation);
const patch = join(isolation, 'presets.patch.yml');
await writeFile(patch, '- insert:\n    - id: fixture-preset-registry\n      name: "@deepseek-ai/dsh-agent-preset-registry"\n      config:\n        default: fixture-standard\n');
const bootEnv = { ...cellEnv, DSH_HOME: join(isolation, 'home'), DSH_AGENTS_HOME: join(isolation, 'agents'),
  pnpm_config_store_dir: join(root, 'native-pnpm-store'), PATH: dirname(process.execPath) + delimiter + env.PATH };
const hostManifest = JSON.parse(await readFile(join(host, 'package.json'), 'utf8'));
assert.equal(hostManifest.version, targetVersion);
await run(process.execPath, [join(host, hostManifest.bin.dsh), 'plugin', '--profile', 'compat', 'add', archive], isolation, join(cell, 'native-install.log'), bootEnv);
const project = join(cell, 'project'); await mkdir(project);
await writeFile(join(project, 'package.json'), JSON.stringify({ name: 'agentdeck-isolated-fixture', private: true, type: 'module' }));
await run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--legacy-peer-deps', archive, '@wxg-prc-cpg/browser-skill-dsh-plugin@0.5.0'], project, join(cell, 'candidate-install.log'));
const lock = JSON.parse(await readFile(join(project, 'package-lock.json'), 'utf8'));
assert.equal(lock.packages['node_modules/dsh-agentdeck'].integrity, integrity);
const candidate = join(project, 'node_modules', 'dsh-agentdeck');
const installedManifest = JSON.parse(await readFile(join(candidate, 'package.json'), 'utf8'));
await writeFile(join(project, 'package.json'), JSON.stringify(installedManifest, null, 2) + '\n');
for (const item of await readdir(candidate)) {
  if (item !== 'package.json' && item !== 'node_modules') await symlink(join(candidate, item), join(project, item));
}
for (const item of ['scripts', 'test', 'src', '.github', 'tsconfig.json']) await cp(join(source, item), join(project, item), { recursive: true });
await run(process.execPath, ['scripts/link-host.mjs'], project, join(cell, 'link.log'), cellEnv);
await run(process.execPath, [join(source, 'node_modules/typescript/bin/tsc'), '--noEmit', '-p', 'tsconfig.json', '--typeRoots', join(source, 'node_modules/@types')], project, join(cell, 'typecheck.log'), cellEnv);
const installedProof = JSON.parse(await run(process.execPath, [join(source, 'scripts/probe-profile.mjs'), host, 'compat', patch, archive, sha256, targetVersion, join(project, 'scripts/probe-native.mjs')], isolation, join(cell, 'native-boot.log'), bootEnv));
assert.equal(installedProof.version, targetVersion);
assert.equal(installedProof.sha256, sha256);
assert.equal(installedProof.active, true);
assert.equal(installedProof.sdkIdentity, 'shared');
assert.equal(installedProof.acceptedChildren, 1);
assert.equal(installedProof.completionNotices, 1);
const check = "import assert from 'node:assert/strict'; import {createRequire} from 'node:module'; import {realpath} from 'node:fs/promises'; import {join,sep} from 'node:path'; const closure=await realpath(process.env.AGENTDECK_DSH_CLOSURE_ROOT); for(const base of ['package.json','node_modules/dsh-agentdeck/package.json','node_modules/@wxg-prc-cpg/browser-skill-dsh-plugin/package.json']) {const req=createRequire(join(process.cwd(),base)); for(const name of ['@deepseek-ai/cordis','@deepseek-ai/dsh-tools','@deepseek-ai/dsh-agent','@deepseek-ai/dsh-subagent']) assert.ok((await realpath(req.resolve(name))).startsWith(closure+sep));} await import('dsh-agentdeck'); await import('dsh-agentdeck/role'); await import('dsh-agentdeck/migration'); console.log('isolated public entries loaded');";
await run(process.execPath, ['--input-type=module', '-e', check], project, join(cell, 'entry-proof.log'), cellEnv);
const continuationContract = JSON.parse(await run(process.execPath, ['scripts/probe-continuation-contract.mjs', '--report'], project, join(cell, 'continuation-contract.log'), cellEnv));
assert.equal(continuationContract.required, true);
assert.ok(['supported', 'unsupported'].includes(continuationContract.status));
if (continuationContract.status === 'unsupported') assert.equal(continuationContract.code, 'AGENTDECK_CONTINUATION_DEPENDENCY');
else {
  assert.equal(continuationContract.nativeContinuationContract, 1);
  assert.equal(continuationContract.textMutationEventsVersion, 1);
}
const tests = (await readdir(join(project, 'test'))).filter(name => name.endsWith('.test.mjs')).sort().map(name => 'test/' + name);
const output = await run(process.execPath, ['--test', '--test-reporter=tap', ...tests], project, join(cell, 'tests.log'), { ...cellEnv, AGENTDECK_BROWSER_MODULE_BASE: project });
const lines = output.trimEnd().split(/\r?\n/);
const counts = lines.filter(line => /^# (?:tests|pass|fail|skipped|cancelled|todo) \d+$/.test(line));
assert.ok(counts.some(line => /^# pass [1-9]\d*$/.test(line)) && ['# fail 0', '# skipped 0', '# cancelled 0', '# todo 0'].every(line => counts.includes(line)), 'Every fixture must execute and pass');
assert.equal(createHash('sha256').update(await readFile(archive)).digest('hex'), sha256, 'Archive changed during verification');
// These diagnostics are emitted only after the two native success paths finish.
const behavior = name => lines.includes(`# agentdeck behavior: ${name} passed`) ? 'passed' : 'unverified';
const behavioralAcceptance = { nativeRequestRetry: behavior('native-request-retry'), parentPtc: behavior('parent-ptc') };
const status = Object.values(behavioralAcceptance).every(value => value === 'passed') ? 'passed' : 'unverified';
return { project, cellEnv, result: { version: targetVersion, sha256, cell, status, typecheck: 'passed', installedProof,
  ordinaryRegression: 'passed', legacyContinuationContract: continuationContract, behavioralAcceptance, counts, entryProof: 'isolated', nativeAdapted: false, unmodifiedHost: true } };
}

const cells = [];
for (const version of versions) cells.push(await verifyHost(version));
const upgrades = [];
if (fullDeclaredHostSet) {
  const byVersion = new Map(cells.map(cell => [cell.result.version, cell]));
  for (const { from, to, persistence } of upgradeMatrix(declared)) {
    const before = byVersion.get(from), after = byVersion.get(to);
    const cell = await mkdtemp(join(root, `upgrade-${from}-${to}-${persistence}-`));
    const original = join(cell, 'original'), copy = join(cell, 'copy'), workspace = join(cell, 'workspace');
    await mkdir(original);
    await mkdir(workspace);
    const probe = async (host, phase, directory) => {
      const result = JSON.parse(await run(process.execPath, ['scripts/probe-upgrade.mjs', phase, directory, persistence, workspace], host.project, join(cell, `${phase}.log`), host.cellEnv));
      assert.equal(result.host, host.result.version);
      assert.equal(result.phase, phase);
      assert.equal(result.persistence, persistence);
      assert.equal(result.verified, true);
      assert.ok(result.parentId && result.childId);
      return result;
    };
    const saved = await probe(before, 'create', original);
    // SQLite records the absolute database path in each Session marker. Close
    // the source process, preserve its files, then open a copy at that path.
    assert.equal(await realpath(original), original);
    assert.equal(await realpath(cell), cell);
    await rename(original, copy);
    await cp(copy, original, { recursive: true, errorOnExist: true, force: false });
    const reopened = await probe(after, 'resume', original);
    assert.equal(reopened.parentId, saved.parentId);
    assert.equal(reopened.childId, saved.childId);
    upgrades.push({ persistence, cell, from: saved.host, to: reopened.host, parentId: saved.parentId, childId: saved.childId, sha256, status: 'passed' });
  }
}
assert.equal(createHash('sha256').update(await readFile(archive)).digest('hex'), sha256, 'Archive changed during verification');
const results = cells.map(({ result }) => result);
const fullySupported = fullDeclaredHostSet && completeMatrix(declared, results, upgrades, sha256);
const summary = { archive, sha256, hostKind: 'unmodified-installed-hosts', fullDeclaredHostSet, fullySupported, results, upgrades };
await writeFile(reportPath, JSON.stringify(summary, null, 2) + '\n');
console.log(JSON.stringify(summary, null, 2));
if (strict) {
  assert.ok(fullySupported, `Release acceptance requires successful native behavior: ${JSON.stringify(results.map(({ version, behavioralAcceptance }) => ({ version, behavioralAcceptance })))}`);
}
