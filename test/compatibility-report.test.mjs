import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agentdeck-compatibility-report-')));
  t.after(async () => {
    assert.equal(await realpath(root), root);
    assert.equal(dirname(root), await realpath(tmpdir()));
    assert.ok(basename(root).startsWith('agentdeck-compatibility-report-'));
    await rm(root, { recursive: true });
  });
  const put = async (path, value) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), value);
  };
  return { root, put };
}

const service = `export default class Subagents {
  get settlementContinuationVersion() { return 1; }
  bindSettlementStart() {} registerSettlementCoordinator() {} reattachSettlement() {} reconcileFinalDelivery() {}
}`;

test('capability probe reports only known missing contracts as unsupported', async t => {
  for (const [name, subagent, filesystem, unsupported] of [
    ['complete contract', service, 'return 1;', false],
    ['missing settlement methods', 'export default class Subagents {}', 'return 1;', true],
    ['missing mutation events', service, 'return 0;', true],
    ['unexpected native getter failure', service.replace('return 1;', "throw new Error('native getter failed');"), 'return 1;', false],
    ['unexpected filesystem failure', service, "throw new Error('filesystem getter failed');", false],
    ['module loading failure', service, undefined, false],
  ]) await t.test(name, async child => {
    const f = await fixture(child);
    await f.put('package.json', '{"type":"module"}');
    await f.put('lib/host/native.js', `export { NativeDelegationFailure, settlementStartService } from ${JSON.stringify(new URL('../lib/host/native.js', import.meta.url).href)};`);
    await f.put('scripts/probe-continuation-contract.mjs', await readFile(new URL('../scripts/probe-continuation-contract.mjs', import.meta.url), 'utf8'));
    await f.put('node_modules/@deepseek-ai/dsh-subagent/package.json', '{"type":"module","exports":"./index.js"}');
    await f.put('node_modules/@deepseek-ai/dsh-subagent/index.js', subagent);
    if (filesystem !== undefined) {
      await f.put('node_modules/@deepseek-ai/dsh-fs/package.json', '{"type":"module","exports":"./index.js"}');
      await f.put('node_modules/@deepseek-ai/dsh-fs/index.js', `export class FileSystem { get textMutationEventsVersion() { ${filesystem} } }`);
    }
    const execute = (...args) => spawnSync(process.execPath, ['scripts/probe-continuation-contract.mjs', ...args], { cwd: f.root, encoding: 'utf8', timeout: 10_000 });
    const report = execute('--report');
    assert.equal(report.error, undefined);
    if (name === 'complete contract') {
      assert.equal(report.status, 0, report.stderr);
      assert.equal(JSON.parse(report.stdout).status, 'supported');
      assert.equal(JSON.parse(report.stdout).textMutationEventsVersion, 1);
      assert.equal(execute().status, 0);
    } else if (unsupported) {
      assert.equal(report.status, 0, report.stderr);
      assert.equal(JSON.parse(report.stdout).status, 'unsupported');
      assert.equal(JSON.parse(report.stdout).code, 'AGENTDECK_CONTINUATION_DEPENDENCY');
      assert.equal(execute().status, 1, 'the standalone strict gate must still fail');
    } else {
      assert.equal(report.status, 1, report.stderr);
      assert.equal(report.stdout, '', 'unexpected errors cannot become unsupported evidence');
    }
  });
});

// Execute the real matrix control flow with deterministic subprocess ports. File
// writes and report parsing are real; this is not installed-host acceptance.
async function matrix(t, reports, { regressionFailure = false, adapted = false } = {}) {
  const f = await fixture(t);
  const versions = ['0.2.2-rc.2', '0.2.2-rc.3'];
  await f.put('package.json', JSON.stringify({ name: 'compatibility-runner-fixture', version: '0.3.2', type: 'module', engines: { dsh: versions.join(' || ') } }));
  await f.put('artifacts/dsh-agentdeck-0.3.2.tgz', 'immutable test archive');
  await f.put('scripts/verify-compatibility.mjs', await readFile(new URL('../scripts/verify-compatibility.mjs', import.meta.url), 'utf8'));
  await f.put('scripts/host-packages.mjs', 'export const hostPackages = () => [];');
  await f.put('scripts/prepare-native-host.mjs', `
    import { mkdir, writeFile } from 'node:fs/promises';
    import { join } from 'node:path';
    export const readNativePrerequisites = async () => ({});
    export async function prepareNativeHost({version, output}) {
      const host = join(output, 'node_modules/@deepseek-ai/dsh');
      await mkdir(host, {recursive:true});
      await writeFile(join(host, 'package.json'), JSON.stringify({version, bin:{dsh:'bin.js'}}));
    }
  `);
  for (const directory of ['test', 'src', '.github']) await mkdir(join(f.root, directory));
  await f.put('prerequisites.json', JSON.stringify({ versions: versions.map(version => ({ version })) }));
  const integrity = 'sha512-' + createHash('sha512').update('immutable test archive').digest('base64');
  await f.put('subprocess-port.mjs', `
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import { promisify } from 'node:util';
    import { mkdir, writeFile, appendFile } from 'node:fs/promises';
    import { join, basename } from 'node:path';
    const reports = ${JSON.stringify(reports)};
    const execute = async (command, args, options) => {
      await appendFile('calls.jsonl', JSON.stringify({command,args,cwd:options.cwd})+'\\n');
      let stdout = '';
      if (command === 'npm' && args.includes('--global')) {
        const prefix = args[args.indexOf('--prefix')+1];
        const version = args.at(-1).split('@').at(-1);
        const host = join(prefix, 'lib/node_modules/@deepseek-ai/dsh');
        await mkdir(join(host, 'node_modules/@deepseek-ai'), {recursive:true});
        await writeFile(join(host, 'package.json'), JSON.stringify({version,bin:{dsh:'bin.js'}}));
      } else if (command === 'npm' && args.includes('install')) {
        if (!args.includes('--prefix')) {
          const candidate = join(options.cwd, 'node_modules/dsh-agentdeck');
          await mkdir(candidate, {recursive:true});
          await writeFile(join(candidate, 'package.json'), '{}');
          await writeFile(join(candidate, 'payload.txt'), 'archive payload');
          await writeFile(join(options.cwd, 'package-lock.json'), JSON.stringify({packages:{'node_modules/dsh-agentdeck':{integrity:${JSON.stringify(integrity)}}}}));
        }
      } else if (command === process.execPath && args[0] === 'scripts/probe-continuation-contract.mjs') {
        if (!args.includes('--report')) throw new Error('Matrix must request explicit capability reporting');
        const version = basename(join(options.cwd, '..'));
        const report = reports[version];
        if (report === 'crash') throw Object.assign(new Error('Unexpected probe crash'), {code:1,stdout:'',stderr:'module failure'});
        stdout = typeof report === 'string' ? report : JSON.stringify(report);
      } else if (command === process.execPath && args[0] === '--test') {
        stdout = 'tests 2\\npass ${regressionFailure ? 1 : 2}\\nfail ${regressionFailure ? 1 : 0}\\nskipped 0\\ncancelled 0\\n';
        if (${regressionFailure}) throw Object.assign(new Error('Regression failed'), {code:1,stdout,stderr:''});
      } else if (command !== process.execPath) throw new Error('Unexpected command: '+command);
      return {stdout,stderr:''};
    };
    cp.execFile = Object.assign(() => { throw new Error('Use the async subprocess port'); }, {[promisify.custom]:execute});
    syncBuiltinESMExports();
  `);
  const output = join(f.root, 'matrix');
  const args = ['--import', join(f.root, 'subprocess-port.mjs'), 'scripts/verify-compatibility.mjs', '--root', output];
  if (adapted) args.push('--native-prerequisites', join(f.root, 'prerequisites.json'));
  const result = spawnSync(process.execPath, args, { cwd: f.root, encoding: 'utf8', timeout: 20_000 });
  assert.equal(result.error, undefined);
  const calls = (await readFile(join(f.root, 'calls.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  return { ...f, output, result, calls };
}
const supported = { status: 'supported', required: true, nativeContinuationContract: 1, textMutationEventsVersion: 1 };
const unsupported = { status: 'unsupported', required: true, code: 'AGENTDECK_CONTINUATION_DEPENDENCY', reason: 'Missing native settlement API' };

test('matrix records unsupported hosts, still runs their regressions, and checks later versions', async t => {
  const f = await matrix(t, { '0.2.2-rc.2': unsupported, '0.2.2-rc.3': supported });
  assert.equal(f.result.status, 0, f.result.stderr);
  const report = JSON.parse(await readFile(join(f.output, 'results.json'), 'utf8'));
  assert.deepEqual(report.results.map(row => row.status), ['unsupported', 'passed']);
  assert.deepEqual(report.results[0].continuationContract, unsupported);
  assert.equal(report.fullDeclaredHostSet, true);
  assert.equal(report.fullySupported, false);
  assert.equal(f.calls.filter(call => call.args[0] === '--test').length, 2);
  assert.match(f.result.stdout, /Unsupported DSH 0\.2\.2-rc\.2/);
});

test('matrix never reports full support when every host is unsupported', async t => {
  const f = await matrix(t, { '0.2.2-rc.2': unsupported, '0.2.2-rc.3': unsupported });
  assert.equal(f.result.status, 0, f.result.stderr);
  const report = JSON.parse(await readFile(join(f.output, 'results.json'), 'utf8'));
  assert.equal(report.fullDeclaredHostSet, true);
  assert.equal(report.fullySupported, false);
  assert.ok(report.results.every(row => row.status === 'unsupported'));
});

test('matrix reports full support only after every host passes', async t => {
  const f = await matrix(t, { '0.2.2-rc.2': supported, '0.2.2-rc.3': supported });
  assert.equal(f.result.status, 0, f.result.stderr);
  assert.equal(JSON.parse(await readFile(join(f.output, 'results.json'), 'utf8')).fullySupported, true);
});

for (const [name, report, options] of [
  ['unexpected probe failure', 'crash', {}],
  ['malformed report', 'invalid JSON', {}],
  ['unclassified failure', { ...unsupported, code: 'OTHER_ERROR' }, {}],
  ['incomplete positive report', { status: 'supported', required: true }, {}],
  ['ordinary regression failure on unsupported host', unsupported, { regressionFailure: true }],
  ['missing contract on an explicitly adapted host', unsupported, { adapted: true }],
]) test('matrix still fails on ' + name, async t => {
  const f = await matrix(t, { '0.2.2-rc.2': report, '0.2.2-rc.3': supported }, options);
  assert.equal(f.result.status, 1, f.result.stderr);
  assert.equal(f.calls.filter(call => call.args[0] === 'scripts/probe-continuation-contract.mjs').length, 1, 'unexpected failures must not be swallowed');
});
