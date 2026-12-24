import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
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
async function candidate(t, report, { regressionFailure = false, strict = false, adapted = false, behavior = [], versions, wrongReceipt = false, aliasedRoot = false, todoFailure = false } = {}) {
  const f = await fixture(t);
  await f.put('package.json', JSON.stringify({ name: 'compatibility-runner-fixture', version: '0.3.3', type: 'module', engines: { dsh: '0.3.0-rc.3 || 0.3.0-rc.4 || 0.4.0-alpha.1' } }));
  await f.put('tsconfig.json', '{}');
  await f.put('artifacts/dsh-agentdeck-0.3.3.tgz', 'immutable test archive');
  for (const name of ['verify-compatibility.mjs', 'upgrade-matrix.mjs']) {
    await f.put(`scripts/${name}`, await readFile(new URL(`../scripts/${name}`, import.meta.url), 'utf8'));
  }
  await f.put('scripts/prepare-stock-host.mjs', `
    import { mkdir, writeFile } from 'node:fs/promises';
    import { join } from 'node:path';
    export async function prepareStockHost(output, targetVersion) {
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
      const version = options.env.AGENTDECK_EXPECT_DSH_VERSION;
      await appendFile('calls.jsonl', JSON.stringify({command,args,cwd:options.cwd,version})+'\n');
      let stdout = '';
      if (command === 'npm' && args.includes('install')) {
        const candidate = join(options.cwd, 'node_modules/dsh-agentdeck');
        await mkdir(candidate, {recursive:true});
        await writeFile(join(candidate, 'package.json'), '{}');
        await writeFile(join(candidate, 'payload.txt'), 'archive payload');
        await writeFile(join(options.cwd, 'package-lock.json'), JSON.stringify({packages:{'node_modules/dsh-agentdeck':{integrity:${JSON.stringify(integrity)}}}}));
      } else if (command === process.execPath && args[0].endsWith('/scripts/probe-profile.mjs')) {
        stdout = JSON.stringify({version, sha256: ${wrongReceipt} && version.endsWith('.4') ? 'wrong' : args[5], active:true,
          sdkIdentity:'shared', acceptedChildren:1, completionNotices:1});
      } else if (command === process.execPath && args[0] === 'scripts/probe-upgrade.mjs') {
        stdout = JSON.stringify({host:version, phase:args[1], persistence:args[3], parentId:'parent', childId:'child', verified:true});
      } else if (command === process.execPath && args[0] === 'scripts/probe-continuation-contract.mjs') {
        if (!args.includes('--report')) throw new Error('Gate must request explicit capability reporting');
        if (report === 'crash') throw Object.assign(new Error('Unexpected probe crash'), {code:1,stdout:'',stderr:'module failure'});
        stdout = typeof report === 'string' ? report : JSON.stringify(report);
       } else if (command === process.execPath && args[0] === '--test') {
         if (process.env.AGENTDECK_TEST_OVERLAP === '1' && version.endsWith('.3')) {
           const overlap = cp.spawnSync(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
             cwd: process.cwd(), encoding: 'utf8', timeout: 10_000,
             env: { ...process.env, AGENTDECK_TEST_OVERLAP: '0' },
           });
           if (overlap.error) throw overlap.error;
           await writeFile('overlap.json', JSON.stringify({ status: overlap.status, stderr: overlap.stderr }));
         }
         stdout = ${JSON.stringify(behavior.map(name => `# agentdeck behavior: ${name} passed\n`).join(''))};
         const failed = ${regressionFailure} || process.env.AGENTDECK_TEST_FAILED_RERUN === '1' && version.endsWith('.4');
         const todo = ${todoFailure} && version.endsWith('.4');
         stdout += '# tests 2\n# pass ' + (failed || todo ? '1' : '2') + '\n# fail ' + (failed ? '1' : '0') + '\n# skipped 0\n# cancelled 0\n# todo ' + (todo ? '1' : '0') + '\n';
         if (failed) throw Object.assign(new Error('Regression failed'), {code:1,stdout,stderr:''});
      } else if (command !== process.execPath) throw new Error('Unexpected command: '+command);
      return {stdout,stderr:''};
    };
    cp.execFile = Object.assign(() => { throw new Error('Use the async subprocess port'); }, {[promisify.custom]:execute});
    syncBuiltinESMExports();
  `);
  const output = join(f.root, 'gate');
  let requestedRoot = output;
  if (aliasedRoot) {
    const alias = join(f.root, 'alias');
    await symlink(f.root, alias, 'dir');
    requestedRoot = join(alias, 'gate');
  }
  const args = ['--import', join(f.root, 'subprocess-port.mjs'), 'scripts/verify-compatibility.mjs', '--root', requestedRoot];
  if (strict) args.push('--require-full-support');
  if (adapted) args.push('--native-prerequisites', 'not-accepted.json');
  if (versions) args.push('--versions', versions);
  const execute = (extraEnv = {}) => {
    const result = spawnSync(process.execPath, args, { cwd: f.root, encoding: 'utf8', timeout: 20_000, env: { ...process.env, ...extraEnv } });
    assert.equal(result.error, undefined);
    return result;
  };
  const result = execute();
  let calls = [];
  try { calls = (await readFile(join(f.root, 'calls.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line)); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  return { ...f, output, result, calls, execute };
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
  assert.equal(f.calls.filter(call => call.args[0] === '--test').length, 3);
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

test('release gate requires three host results and six cold storage upgrades on one archive', async t => {
  const f = await candidate(t, unsupported, { strict: true, behavior: ['native-request-retry', 'parent-ptc'], aliasedRoot: true });
  assert.equal(f.result.status, 0, f.result.stderr);
  const report = JSON.parse(await readFile(join(f.output, 'results.json'), 'utf8'));
  assert.equal(report.fullySupported, true);
  assert.equal(report.results[0].status, 'passed');
  assert.deepEqual(report.results[0].legacyContinuationContract, unsupported);
  assert.deepEqual(report.results[0].behavioralAcceptance, { nativeRequestRetry: 'passed', parentPtc: 'passed' });
  const [a, b, c] = ['0.3.0-rc.3', '0.3.0-rc.4', '0.4.0-alpha.1'];
  assert.deepEqual(report.results.map(x => x.version), [a, b, c]);
  assert.deepEqual(report.upgrades.map(x => [x.from, x.to, x.persistence]), [
    [a, b, 'jsonl'], [a, b, 'sqlite'], [a, c, 'jsonl'], [a, c, 'sqlite'], [b, c, 'jsonl'], [b, c, 'sqlite'],
  ]);
  for (const item of [...report.results, ...report.upgrades]) assert.equal(item.sha256, report.sha256);
});

test('a failed RC.4 rerun cannot leave the previous passing report at the same root', async t => {
  const f = await candidate(t, unsupported, { strict: true, behavior: ['native-request-retry', 'parent-ptc'] });
  assert.equal(f.result.status, 0, f.result.stderr);
  const report = join(f.output, 'results.json');
  assert.equal(JSON.parse(await readFile(report, 'utf8')).fullySupported, true);
  const failed = f.execute({ AGENTDECK_TEST_FAILED_RERUN: '1' });
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /0\.3\.0-rc\.4-[^/]+\/tests\.log/);
  await assert.rejects(readFile(report, 'utf8'), { code: 'ENOENT' });
  const retried = f.execute();
  assert.equal(retried.status, 0, retried.stderr);
  assert.equal(JSON.parse(await readFile(report, 'utf8')).fullySupported, true);
});

test('overlapping attempts cannot publish to the same compatibility root', async t => {
  const f = await candidate(t, unsupported, { strict: true, behavior: ['native-request-retry', 'parent-ptc'], aliasedRoot: true });
  assert.equal(f.result.status, 0, f.result.stderr);
  const repeated = f.execute({ AGENTDECK_TEST_OVERLAP: '1' });
  assert.equal(repeated.status, 0, repeated.stderr);
  const overlap = JSON.parse(await readFile(join(f.root, 'overlap.json'), 'utf8'));
  assert.equal(overlap.status, 1, overlap.stderr);
  assert.match(overlap.stderr, /Compatibility check already holds this root/);
  assert.equal(JSON.parse(await readFile(join(f.output, 'results.json'), 'utf8')).fullySupported, true);
});

test('a TODO regression on one SDK cannot certify full compatibility', async t => {
  const f = await candidate(t, unsupported, { strict: true, behavior: ['native-request-retry', 'parent-ptc'], todoFailure: true });
  assert.equal(f.result.status, 1, f.result.stderr);
  assert.match(f.result.stderr, /Every fixture must execute and pass/);
});

test('single-host evidence is useful for debugging but cannot certify a release', async t => {
  const options = { versions: '0.3.0-rc.4', behavior: ['native-request-retry', 'parent-ptc'] };
  const f = await candidate(t, unsupported, options);
  assert.equal(f.result.status, 0, f.result.stderr);
  const report = JSON.parse(await readFile(join(f.output, 'results.json'), 'utf8'));
  assert.equal(report.fullDeclaredHostSet, false);
  assert.equal(report.fullySupported, false);
  assert.deepEqual(report.upgrades, []);
  assert.deepEqual(report.results.map(x => x.version), ['0.3.0-rc.4']);
  const strict = await candidate(t, unsupported, { ...options, strict: true });
  assert.equal(strict.result.status, 1, strict.result.stderr);
  assert.match(strict.result.stderr, /needs every declared host/);
});

for (const [name, report, options] of [
  ['unexpected probe failure', 'crash', {}],
  ['malformed report', 'invalid JSON', {}],
  ['unclassified failure', { ...unsupported, code: 'OTHER_ERROR' }, {}],
  ['incomplete positive report', { status: 'supported', required: true }, {}],
  ['ordinary regression failure on unsupported target', unsupported, { regressionFailure: true }],
  ['adapted host option', unsupported, { adapted: true }],
  ['duplicate host selection', unsupported, { versions: '0.3.0-rc.3,0.3.0-rc.3' }],
  ['wrong installed archive receipt', unsupported, { wrongReceipt: true }],
]) test('target gate fails on ' + name, async t => {
  const f = await candidate(t, report, options);
  assert.equal(f.result.status, 1, f.result.stderr);
  if (options.adapted || options.versions) assert.equal(f.calls.length, 0);
  else assert.equal(f.calls.filter(call => call.args[0] === 'scripts/probe-continuation-contract.mjs').length, 1);
});
