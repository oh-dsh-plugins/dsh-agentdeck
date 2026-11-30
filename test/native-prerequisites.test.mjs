import assert from 'node:assert/strict';
import { access, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { adaptedManifest, nativePackages, prepareNativePrerequisites, validateNativeVersions } from '../scripts/prepare-native-prerequisites.mjs';

const expected = { name: '@deepseek-ai/dsh-subagent', version: '0.2.2-rc.5' };
const evidence = { buildId: 'a'.repeat(64), implementationBaseVersion: '0.2.2-rc.5', sourceRevision: 'b'.repeat(40) };
function upstream() {
  return { ...expected, description: 'Native subagents', type: 'module', license: 'MIT', main: 'lib/index.js',
    types: 'lib/types/index.d.ts', exports: { '.': { types: './lib/types/index.d.ts', default: './lib/index.js' } },
    dependencies: { '@deepseek-ai/dsh-brand': '0.2.2-rc.5', zod: '4.6.6' },
    peerDependencies: { '@deepseek-ai/cordis': '~4.1.0', '@deepseek-ai/dsh-agent': '0.2.2-rc.5' },
    peerDependenciesMeta: { '@deepseek-ai/dsh-agent': { optional: true } },
    scripts: { postinstall: 'do-not-run' }, _npmUser: { name: 'not-a-deliverable' },
    dist: { tarball: 'https://registry.npmjs.org/@deepseek-ai/dsh-subagent/-/dsh-subagent-0.2.2-rc.5.tgz', integrity: 'sha512-original' } };
}

test('native delivery names the complete six-package cooperation set', () => {
  assert.deepEqual(nativePackages.map(pkg => pkg.name), ['@deepseek-ai/dsh-agent', '@deepseek-ai/dsh-agent-loop',
    '@deepseek-ai/dsh-subagent', '@deepseek-ai/dsh-tool-subagent', '@deepseek-ai/dsh-fs', '@deepseek-ai/dsh-tool-fs']);
  assert.equal(new Set(nativePackages.map(pkg => pkg.directory)).size, 6);
});

test('version selection permits only an exact host or the audited RC2-RC5 implementation family', () => {
  validateNativeVersions('0.2.2-rc.5', ['0.2.2-rc.2', '0.2.2-rc.3', '0.2.2-rc.4', '0.2.2-rc.5']);
  validateNativeVersions('0.2.2-rc.1', ['0.2.2-rc.1']);
  validateNativeVersions('0.2.3-alpha.2', ['0.2.3-alpha.2']);
  for (const [source, targets] of [
    ['0.2.3-alpha.1', ['0.2.3-alpha.1']], ['0.2.2-rc.5', ['0.2.2-rc.1']],
    ['0.2.3-alpha.2', ['0.2.2-rc.5']], ['0.2.2-rc.5', []],
    ['0.2.2-rc.5', ['0.2.2-rc.5', '0.2.2-rc.5']],
  ]) assert.throws(() => validateNativeVersions(source, targets));
});

test('local adaptation preserves native exports and dependency versions without becoming an official artifact', () => {
  const original = upstream();
  const result = adaptedManifest(original, expected, evidence);
  assert.deepEqual(result.exports, original.exports);
  assert.deepEqual(result.dependencies, original.dependencies);
  assert.deepEqual(result.peerDependencies, original.peerDependencies);
  assert.deepEqual(result.peerDependenciesMeta, original.peerDependenciesMeta);
  assert.equal(result.private, true);
  assert.equal(result.agentdeckNative.baseHostVersion, expected.version);
  assert.equal(result.agentdeckNative.buildId, evidence.buildId);
  assert.equal(result.agentdeckNative.unmodifiedUpstream, false);
  assert.deepEqual(result.agentdeckNative.upstream, { tarball: original.dist.tarball, integrity: original.dist.integrity });
  assert.equal(Object.hasOwn(result, 'scripts'), false);
  assert.equal(Object.hasOwn(result, '_npmUser'), false);
  assert.ok(result.files.includes('AGENTDECK-NATIVE.md'));
  result.dependencies.zod = 'changed-copy';
  assert.equal(original.dependencies.zod, '4.6.6');
});

test('packaging rejects registry package or version substitution before producing metadata', () => {
  assert.throws(() => adaptedManifest({ ...upstream(), name: 'another-package' }, expected, evidence), /identity changed/u);
  assert.throws(() => adaptedManifest({ ...upstream(), version: '0.2.3-alpha.2' }, expected, evidence), /version changed/u);
  assert.throws(() => adaptedManifest({ ...upstream(), dist: { tarball: 'https://example.com/fake.tgz', integrity: 'sha512-fake' } }, expected, evidence), /original official/u);
  assert.throws(() => adaptedManifest({ ...upstream(), dist: {} }, expected, evidence), /integrity metadata/u);
});

test('an ordinary project or installed-host manifest cannot be treated as a task-owned native source build', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agentdeck-prereq-rejection-')));
  const output = join(root, 'must-not-be-created');
  try {
    await assert.rejects(prepareNativePrerequisites({ source: fileURLToPath(new URL('../', import.meta.url)),
      versions: ['0.2.2-rc.5'], output }), /Not a native source checkout/u);
    await assert.rejects(access(output), { code: 'ENOENT' });
  } finally {
    assert.ok(basename(root).startsWith('agentdeck-prereq-rejection-'));
    assert.equal(await realpath(root), root);
    await rm(root, { recursive: true });
  }
});
