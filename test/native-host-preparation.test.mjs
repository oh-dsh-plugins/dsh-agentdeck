import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { nativeHostManifest, readNativePrerequisites } from '../scripts/prepare-native-host.mjs';
import { nativeCellManifest, nativePackages } from '../scripts/prepare-native-prerequisites.mjs';
import { builtHostFixture } from '../scripts/fixture-built-host.mjs';

const version = '0.2.2-rc.5';
const cli = { name: '@deepseek-ai/dsh', version,
  dependencies: { '@deepseek-ai/dsh-app-boot': version }, devDependencies: { '@deepseek-ai/dsh-sdk-client': version },
  scripts: { postinstall: 'must-not-copy' } };
const delivery = { engines: { dsh: version } };
const packages = nativePackages.map(pkg => ({ name: pkg.name, version, archive: `/local/${pkg.name.split('/')[1]}.tgz` }));
const prerequisites = { manifest: { buildId: 'a'.repeat(64) }, cell: { version, packages } };
async function temporary(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agentdeck-native-host-unit-')));
  t.after(async () => {
    assert.ok(basename(root).startsWith('agentdeck-native-host-unit-'));
    assert.equal(await realpath(root), root);
    await rm(root, { recursive: true });
  });
  return root;
}

test('native host preparation declares one ordinary install project without rewriting the CLI package', () => {
  const before = structuredClone(cli);
  const result = nativeHostManifest(cli, delivery, prerequisites);
  assert.deepEqual(cli, before);
  assert.equal(result.name, 'agentdeck-isolated-native-adapted-host');
  assert.equal(result.private, true);
  assert.equal(result.dependencies['@deepseek-ai/dsh'], version);
  assert.equal(result.dependencies['@deepseek-ai/dsh-app-boot'], version);
  for (const pkg of packages) {
    assert.equal(result.dependencies[pkg.name], `file:${pkg.archive}`);
    assert.equal(result.overrides[pkg.name], `$${pkg.name}`);
  }
  assert.equal(Object.hasOwn(result, 'scripts'), false);
  assert.equal(result.agentdeckNativeHost.baseHostVersion, version);
});

test('the official CLI and prerequisite host identities must match', () => {
  assert.throws(() => nativeHostManifest({ ...cli, version: '0.2.2-rc.1' }, delivery, prerequisites));
  assert.throws(() => nativeHostManifest({ ...cli, name: 'another-cli' }, delivery, prerequisites));
  assert.throws(() => nativeHostManifest(cli, { engines: { dsh: '0.2.3-alpha.2' } }, prerequisites));
});

test('per-host descriptors resolve archives beside themselves, without repeating the host directory', () => {
  const manifest = { versions: [{ version, packages: [{ name: 'example', archive: `${version}/native.tgz` }] }] };
  const cell = nativeCellManifest(manifest, version);
  assert.equal(cell.versions[0].packages[0].archive, 'native.tgz');
  assert.equal(manifest.versions[0].packages[0].archive, `${version}/native.tgz`);
});

test('modified prerequisite bytes fail before any npm installation', async t => {
  const root = await temporary(t), bytes = Buffer.from('deliberately invalid prerequisite bytes');
  await writeFile(join(root, 'native.tgz'), bytes);
  const manifest = { schemaVersion: 1, purpose: 'agentdeck-native-prerequisites', buildId: 'a'.repeat(64),
    versions: [{ version, nativeAdapted: true, packages: packages.map(pkg => ({ ...pkg, archive: 'native.tgz',
      sha256: '0'.repeat(64), integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64') })) }] };
  const path = join(root, 'native-prerequisites.json');
  await writeFile(path, JSON.stringify(manifest));
  await assert.rejects(readNativePrerequisites(path, version), /Prerequisite bytes changed/u);
  await assert.rejects(readNativePrerequisites(path, '0.2.2-rc.1'), /exactly one prerequisite set/u);
});

test('CLI fixtures reject an installed-host-shaped directory without an owned preparation receipt', async t => {
  const root = await temporary(t);
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version }));
  const previous = process.env.AGENTDECK_NATIVE_HOST_RECEIPT;
  delete process.env.AGENTDECK_NATIVE_HOST_RECEIPT;
  try { await assert.rejects(builtHostFixture(root), /task-owned preparation receipt/u); }
  finally {
    if (previous === undefined) delete process.env.AGENTDECK_NATIVE_HOST_RECEIPT;
    else process.env.AGENTDECK_NATIVE_HOST_RECEIPT = previous;
  }
});
