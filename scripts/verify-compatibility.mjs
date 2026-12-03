#!/usr/bin/env node
// One exact stock host and one candidate archive. Never installs into a live profile.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { prepareAlpha3Host, targetVersion } from './prepare-alpha3-host.mjs';

const exec = promisify(execFile);
const source = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const option = name => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
assert.ok(!args.includes('--native-prerequisites'), 'The current compatibility gate accepts only unmodified Alpha3.');
if (option('--versions')) assert.equal(option('--versions'), targetVersion);
const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
assert.equal(manifest.engines.dsh, targetVersion);
const root = resolve(option('--root') ?? join(source, '.agentdeck-dev', 'compatibility'));
await mkdir(root, { recursive: true });
const marker = join(root, '.agentdeck-compatibility.json');
try { assert.equal(JSON.parse(await readFile(marker, 'utf8')).purpose, 'agentdeck-isolated-compatibility'); }
catch (error) {
  if (error.code !== 'ENOENT') throw error;
  assert.deepEqual(await readdir(root), [], 'Refuse an unowned nonempty root');
  await writeFile(marker, JSON.stringify({ purpose: 'agentdeck-isolated-compatibility' }));
}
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
// A fresh cell preserves prior evidence and never resets another run's artifacts.
const cell = await mkdtemp(join(root, 'alpha3-'));
const prefix = join(cell, 'host');
await prepareAlpha3Host(prefix);
const host = join(prefix, 'node_modules', '@deepseek-ai', 'dsh');
const cellEnv = { AGENTDECK_DSH_ROOT: host, AGENTDECK_DSH_MODULE_ROOT: join(prefix, 'node_modules'),
  AGENTDECK_DSH_CLOSURE_ROOT: prefix, AGENTDECK_EXPECT_DSH_VERSION: targetVersion };
const isolation = join(cell, 'profile'); await mkdir(isolation);
const patch = join(isolation, 'presets.patch.yml');
await writeFile(patch, '- insert:\n    - id: fixture-preset-registry\n      name: "@deepseek-ai/dsh-agent-preset-registry"\n      config:\n        default: fixture-standard\n');
const bootEnv = { ...cellEnv, DSH_HOME: join(isolation, 'home'), DSH_AGENTS_HOME: join(isolation, 'agents'),
  pnpm_config_store_dir: join(root, 'native-pnpm-store'), PATH: dirname(process.execPath) + delimiter + env.PATH };
const hostManifest = JSON.parse(await readFile(join(host, 'package.json'), 'utf8'));
await run(process.execPath, [join(host, hostManifest.bin.dsh), 'plugin', '--profile', 'compat', 'add', archive], isolation, join(cell, 'native-install.log'), bootEnv);
await run(process.execPath, [join(source, 'scripts/probe-profile.mjs'), host, 'compat', patch, archive, sha256, targetVersion], isolation, join(cell, 'native-boot.log'), bootEnv);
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
for (const item of ['scripts', 'test', 'src', '.github']) await cp(join(source, item), join(project, item), { recursive: true });
await run(process.execPath, ['scripts/link-host.mjs'], project, join(cell, 'link.log'), cellEnv);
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
const counts = lines.filter(line => /^# (?:tests|pass|fail|skipped|cancelled) \d+$/.test(line));
assert.ok(counts.some(line => /^# pass [1-9]\d*$/.test(line)) && ['# fail 0', '# skipped 0', '# cancelled 0'].every(line => counts.includes(line)), 'Every fixture must execute and pass');
assert.equal(createHash('sha256').update(await readFile(archive)).digest('hex'), sha256, 'Archive changed during verification');
// These diagnostics are emitted only after the two native success paths finish.
const behavior = name => lines.includes(`# agentdeck behavior: ${name} passed`) ? 'passed' : 'unverified';
const behavioralAcceptance = { nativeRequestRetry: behavior('native-request-retry'), parentPtc: behavior('parent-ptc') };
const fullySupported = Object.values(behavioralAcceptance).every(status => status === 'passed');
const status = fullySupported ? 'passed' : 'unverified';
const summary = { archive, sha256, cell, hostKind: 'unmodified-installed-hosts', fullDeclaredHostSet: true, fullySupported,
  results: [{ version: targetVersion, sha256, status, ordinaryRegression: 'passed', legacyContinuationContract: continuationContract, behavioralAcceptance, counts, entryProof: 'isolated', nativeAdapted: false, unmodifiedHost: true }] };
await writeFile(join(root, 'results.json'), JSON.stringify(summary, null, 2) + '\n');
console.log(JSON.stringify(summary, null, 2));
if (args.includes('--require-full-support')) {
  assert.ok(fullySupported, `Release acceptance requires successful native behavior: ${JSON.stringify(behavioralAcceptance)}`);
}
