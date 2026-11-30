// Opt-in CLI acceptance over one selected source SDK or a receipt-bound isolated installed host.
// Installed-host acceptance requires an immutable AgentDeck archive and never selects a live profile.
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export async function builtHostFixture(selectedRoot = process.env.AGENTDECK_NATIVE_HOST_ROOT) {
  if (!selectedRoot || !isAbsolute(selectedRoot)) throw new Error('Select an absolute native source root or an explicitly prepared isolated host.');
  const nativeRoot = await realpath(selectedRoot);
  const nativeManifest = JSON.parse(await readFile(join(nativeRoot, 'package.json'), 'utf8'));
  const installed = nativeManifest.name === '@deepseek-ai/dsh';
  let paths, receipt, hostRequire;
  if (installed) {
    const selectedReceipt = process.env.AGENTDECK_NATIVE_HOST_RECEIPT;
    assert.ok(selectedReceipt && isAbsolute(selectedReceipt), 'An installed host needs its task-owned preparation receipt; live installations are not accepted.');
    receipt = JSON.parse(await readFile(selectedReceipt, 'utf8'));
    assert.equal(receipt.purpose, 'agentdeck-isolated-native-adapted-host');
    assert.equal(receipt.status, 'prepared');
    assert.equal(await realpath(selectedReceipt), join(await realpath(receipt.root), '.agentdeck-native-host.json'));
    assert.equal(await realpath(receipt.host), nativeRoot);
    assert.equal(receipt.version, nativeManifest.version);
    assert.ok(nativeRoot.startsWith(await realpath(receipt.root) + sep));
    assert.ok(await realpath(receipt.modules).then(path => path.startsWith(receipt.root + sep)));
    const install = JSON.parse(await readFile(join(receipt.root, 'package.json'), 'utf8'));
    assert.equal(install.private, true);
    assert.equal(install.agentdeckNativeHost?.buildId, receipt.buildId);
    hostRequire = createRequire(join(nativeRoot, 'package.json'));
    for (const name of ['@deepseek-ai/dsh-agent', '@deepseek-ai/dsh-agent-loop', '@deepseek-ai/dsh-subagent', '@deepseek-ai/dsh-tool-subagent', '@deepseek-ai/dsh-fs', '@deepseek-ai/dsh-tool-fs']) {
      const metadata = JSON.parse(await readFile(hostRequire.resolve(name + '/package.json'), 'utf8'));
      assert.equal(metadata.version, nativeManifest.version);
      assert.equal(metadata.agentdeckNative?.buildId, receipt.buildId);
      assert.equal(metadata.agentdeckNative?.baseHostVersion, nativeManifest.version);
    }
  } else {
    if (nativeManifest.name !== '@deepseek-ai/dsh-root') throw new Error('Select the isolated native source checkout, not a live installation.');
    const { default: ts } = await import('typescript');
    const configFile = join(nativeRoot, 'tsconfig.base.json');
    const parsed = ts.parseConfigFileTextToJson(configFile, await readFile(configFile, 'utf8'));
    if (parsed.error) throw new Error(ts.flattenDiagnosticMessageText(parsed.error.messageText, '\n'));
    paths = parsed.config?.compilerOptions?.paths;
    if (!paths) throw new Error('Native workspace public-package map is missing.');
  }
  let pythonSdk = installed ? undefined : join(nativeRoot, 'python/sdk/src');
  if (installed && process.env.AGENTDECK_PYTHON_SOURCE_ROOT) {
    const reference = await realpath(process.env.AGENTDECK_PYTHON_SOURCE_ROOT);
    const metadata = JSON.parse(await readFile(join(reference, 'package.json'), 'utf8'));
    assert.equal(metadata.name, '@deepseek-ai/dsh-root');
    assert.equal(metadata.version, nativeManifest.version, 'Python SDK source must match the selected installed host.');
    pythonSdk = await realpath(join(reference, 'python/sdk/src'));
  }
  const manifest = JSON.parse(await readFile(join(project, 'package.json'), 'utf8'));
  if (!manifest.engines.dsh.split(/\s*\|\|\s*/).includes(nativeManifest.version)) throw new Error('Native fixture version is outside the frozen host set.');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agentdeck-built-process-')));
  let packageRoot = join(root, 'agentdeck');
  let archiveSha256;
  const close = async () => {
    const target = resolve(root);
    if (target !== root || !basename(target).startsWith('agentdeck-built-process-')) throw new Error('Refusing unowned fixture cleanup.');
    await rm(target, { recursive: true, force: true });
  };
  try {
    if (installed || process.env.AGENTDECK_ARCHIVE) {
      const archive = process.env.AGENTDECK_ARCHIVE;
      assert.ok(archive && isAbsolute(archive), 'Installed-host acceptance requires the same explicit AgentDeck archive.');
      const bytes = await readFile(archive);
      archiveSha256 = createHash('sha256').update(bytes).digest('hex');
      assert.equal(archiveSha256, process.env.AGENTDECK_ARCHIVE_SHA256, 'Bind acceptance to immutable AgentDeck bytes.');
      const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
      await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'agentdeck-cli-archive-fixture', type: 'module', private: true }));
      const env = { ...process.env, PATH: dirname(process.execPath) + delimiter + process.env.PATH };
      for (const key of Object.keys(env)) if (key.startsWith('DSH_') || ['NODE_PATH', 'NODE_OPTIONS'].includes(key)) delete env[key];
      await promisify(execFile)('npm', ['install', '--ignore-scripts', '--legacy-peer-deps', '--no-audit', '--no-fund', archive], { cwd: root, env, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 });
      const lock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'));
      assert.equal(lock.packages['node_modules/dsh-agentdeck'].integrity, integrity);
      packageRoot = join(root, 'node_modules/dsh-agentdeck');
    } else {
      await mkdir(packageRoot);
      for (const name of ['lib', 'assets', 'locale']) await cp(join(project, name), join(packageRoot, name), { recursive: true });
      await writeFile(join(packageRoot, 'package.json'), JSON.stringify(manifest));
    }
    const names = [...Object.keys(manifest.peerDependencies), '@deepseek-ai/dsh-sdk-client', '@deepseek-ai/dsh-fs', '@deepseek-ai/dsh-storage-json', '@deepseek-ai/dsh-storage', '@deepseek-ai/dsh-llm-replay'];
    for (const name of new Set(names)) {
      let target;
      if (installed) {
        target = await realpath(dirname(hostRequire.resolve(name + '/package.json')));
        assert.ok(target.startsWith(receipt.modules + sep), `Native package escapes the prepared installed closure: ${name}`);
      } else {
        const entries = paths[name];
        if (!Array.isArray(entries) || entries.length !== 1 || !entries[0].endsWith('/src')) throw new Error(`No exact selected native public package: ${name}`);
        target = await realpath(resolve(nativeRoot, entries[0], '..'));
        const rel = relative(nativeRoot, target);
        if (rel.startsWith('..') || isAbsolute(rel)) throw new Error(`Native package escapes the selected checkout: ${name}`);
      }
      const metadata = JSON.parse(await readFile(join(target, 'package.json'), 'utf8'));
      if (metadata.name !== name || (name.startsWith('@deepseek-ai/dsh-') && metadata.version !== nativeManifest.version)) throw new Error(`Mixed native fixture package: ${name}`);
      const destination = join(packageRoot, 'node_modules', name);
      await mkdir(dirname(destination), { recursive: true });
      await symlink(target, destination, 'dir');
    }
    if (!archiveSha256) for (const name of Object.keys(manifest.dependencies)) await symlink(await realpath(join(project, 'node_modules', name)), join(packageRoot, 'node_modules', name), 'dir');
    const native = createRequire(join(packageRoot, 'package.json'));
    const { default: Subagents } = await import(pathToFileURL(native.resolve('@deepseek-ai/dsh-subagent')).href);
    const { FileSystem } = await import(pathToFileURL(native.resolve('@deepseek-ai/dsh-fs')).href);
    if (Subagents.prototype.settlementContinuationVersion !== 1 || FileSystem.prototype.textMutationEventsVersion !== 1) throw new Error('Selected native artifacts do not provide the required recovery/work contracts.');
    const cli = installed ? receipt.cli : join(nativeRoot, 'apps/cli/lib/bin.js');
    const cliBytes = await readFile(cli);
    if (installed) assert.equal(createHash('sha256').update(cliBytes).digest('hex'), receipt.cliSha256, 'Original CLI changed after preparation.');
    return { root, packageRoot, cli, native, nativeRoot, pythonSdk, archiveSha256,
      nativeAdapted: installed, nativeHostReceipt: installed ? process.env.AGENTDECK_NATIVE_HOST_RECEIPT : undefined, close };
  } catch (error) { await close(); throw error; }
}
