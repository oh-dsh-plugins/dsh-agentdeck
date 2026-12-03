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

// Real report control flow with deterministic subprocess ports. This is not
// installed-host acceptance: the separate archive gate exercises the real CLI.
async function candidate(t, report, { regressionFailure = false, strict = false, adapted = false, behavior = [] } = {}) {
  const f = await fixture(t);
  await f.put('package.json', JSON.stringify({ name: 'compatibility-runner-fixture', version: '0.3.3', type: 'module', engines: { dsh: '0.2.3-alpha.3' } }));
  await f.put('artifacts/dsh-agentdeck-0.3.3.tgz', 'immutable test archive');
  await f.put('scripts/verify-compatibility.mjs', await readFile(new URL('../scripts/verify-compatibility.mjs', import.meta.url), 'utf8'));
  await f.put('scripts/prepare-alpha3-host.mjs', `
    import { mkdir, writeFile } from 'node:fs/promises';
    import { join } from 'node:path';
    export const targetVersion = '0.2.3-alpha.3';
    export async function prepareAlpha3Host(output) {
      const host = join(output, 'node_modules/@deepseek-ai/dsh');
      await mkdir(host, {recursive:true});
      await writeFile(join(host, 'package.json'), JSON.stringify({version:targetVersion, bin:{dsh:'bin.js'}}));
    }
  `);
  for (const directory of ['test', 'src', '.github']) await mkdir(join(f.root, directory));
  const integrity = 'sha512-' + createHash('sha512').update('immutable test archive').digest('base64');
  await f.put('subprocess-port.mjs', String.raw`
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import { promisify } from 'node:util';
    import { mkdir, writeFile, appendFile } from 'node:fs/promises';
    import { join } from 'node:path';
    const report = ${JSON.stringify(report)};
    const execute = async (command, args, options) => {
      await appendFile('calls.jsonl', JSON.stringify({command,args,cwd:options.cwd})+'\n');
      let stdout = '';
      if (command === 'npm' && args.includes('install')) {
        const candidate = join(options.cwd, 'node_modules/dsh-agentdeck');
        await mkdir(candidate, {recursive:true});
        await writeFile(join(candidate, 'package.json'), '{}');
        await writeFile(join(candidate, 'payload.txt'), 'archive payload');
        await writeFile(join(options.cwd, 'package-lock.json'), JSON.stringify({packages:{'node_modules/dsh-agentdeck':{integrity:${JSON.stringify(integrity)}}}}));
      } else if (command === process.execPath && args[0] === 'scripts/probe-continuation-contract.mjs') {
        if (!args.includes('--report')) throw new Error('Gate must request explicit capability reporting');
        if (report === 'crash') throw Object.assign(new Error('Unexpected probe crash'), {code:1,stdout:'',stderr:'module failure'});
        stdout = typeof report === 'string' ? report : JSON.stringify(report);
      } else if (command === process.execPath && args[0] === '--test') {
        stdout = ${JSON.stringify(behavior.map(name => `# agentdeck behavior: ${name} passed\n`).join(''))};
        stdout += '# tests 2\n# pass ${regressionFailure ? 1 : 2}\n# fail ${regressionFailure ? 1 : 0}\n# skipped 0\n# cancelled 0\n';
        if (${regressionFailure}) throw Object.assign(new Error('Regression failed'), {code:1,stdout,stderr:''});
      } else if (command !== process.execPath) throw new Error('Unexpected command: '+command);
      return {stdout,stderr:''};
    };
    cp.execFile = Object.assign(() => { throw new Error('Use the async subprocess port'); }, {[promisify.custom]:execute});
    syncBuiltinESMExports();
  `);
  const output = join(f.root, 'gate');
  const args = ['--import', join(f.root, 'subprocess-port.mjs'), 'scripts/verify-compatibility.mjs', '--root', output];
  if (strict) args.push('--require-full-support');
  if (adapted) args.push('--native-prerequisites', 'not-accepted.json');
  const result = spawnSync(process.execPath, args, { cwd: f.root, encoding: 'utf8', timeout: 20_000 });
  assert.equal(result.error, undefined);
  let calls = [];
  try { calls = (await readFile(join(f.root, 'calls.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line)); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  return { ...f, output, result, calls };
}
const supported = { status: 'supported', required: true, nativeContinuationContract: 1, textMutationEventsVersion: 1 };
const unsupported = { status: 'unsupported', required: true, code: 'AGENTDECK_CONTINUATION_DEPENDENCY', reason: 'Missing native settlement API' };

test('stock target reports legacy capability and leaves missing native behavior unverified', async t => {
  const f = await candidate(t, unsupported);
  assert.equal(f.result.status, 0, f.result.stderr);
  const report = JSON.parse(await readFile(join(f.output, 'results.json'), 'utf8'));
  assert.equal(report.fullySupported, false);
  assert.equal(report.results[0].ordinaryRegression, 'passed');
  assert.equal(report.results[0].status, 'unverified');
  assert.deepEqual(report.results[0].legacyContinuationContract, unsupported);
  assert.equal(f.calls.filter(call => call.args[0] === '--test').length, 1);
});

for (const behavior of [[], ['native-request-retry'], ['parent-ptc']]) {
  test(`release refuses missing or partial native behavior evidence (${behavior.join(', ') || 'none'})`, async t => {
    const f = await candidate(t, supported, { strict: true, behavior });
    assert.equal(f.result.status, 1, f.result.stderr);
    assert.match(f.result.stderr, /requires successful native behavior/);
    const report = JSON.parse(await readFile(join(f.output, 'results.json'), 'utf8'));
    assert.equal(report.fullySupported, false);
    assert.equal(report.results[0].status, 'unverified');
    assert.deepEqual(report.results[0].behavioralAcceptance, {
      nativeRequestRetry: behavior.includes('native-request-retry') ? 'passed' : 'unverified',
      parentPtc: behavior.includes('parent-ptc') ? 'passed' : 'unverified',
    });
  });
}

test('release gate accepts both successful native behaviors on the stock host', async t => {
  const f = await candidate(t, unsupported, { strict: true, behavior: ['native-request-retry', 'parent-ptc'] });
  assert.equal(f.result.status, 0, f.result.stderr);
  const report = JSON.parse(await readFile(join(f.output, 'results.json'), 'utf8'));
  assert.equal(report.fullySupported, true);
  assert.equal(report.results[0].status, 'passed');
  assert.deepEqual(report.results[0].legacyContinuationContract, unsupported);
  assert.deepEqual(report.results[0].behavioralAcceptance, { nativeRequestRetry: 'passed', parentPtc: 'passed' });
});

for (const [name, report, options] of [
  ['unexpected probe failure', 'crash', {}],
  ['malformed report', 'invalid JSON', {}],
  ['unclassified failure', { ...unsupported, code: 'OTHER_ERROR' }, {}],
  ['incomplete positive report', { status: 'supported', required: true }, {}],
  ['ordinary regression failure on unsupported target', unsupported, { regressionFailure: true }],
  ['adapted host option', unsupported, { adapted: true }],
]) test('target gate fails on ' + name, async t => {
  const f = await candidate(t, report, options);
  assert.equal(f.result.status, 1, f.result.stderr);
  if (options.adapted) assert.equal(f.calls.length, 0);
  else assert.equal(f.calls.filter(call => call.args[0] === 'scripts/probe-continuation-contract.mjs').length, 1);
});
