// Verify the native plugin installer and a cold real profile, not hand-wired native links.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const [receiptPath, archivePath, output] = process.argv.slice(2);
assert.ok([receiptPath, archivePath, output].every(value => value && isAbsolute(value)), 'Select absolute prepared-host receipt, AgentDeck archive and new profile-fixture paths.');
const receipt = JSON.parse(await readFile(receiptPath, 'utf8'));
assert.equal(receipt.purpose, 'agentdeck-isolated-native-adapted-host'); assert.equal(receipt.status, 'prepared');
assert.equal(await realpath(receiptPath), join(await realpath(receipt.root), '.agentdeck-native-host.json'));
const archive = await realpath(archivePath);
const sha256 = createHash('sha256').update(await readFile(archive)).digest('hex');
await mkdir(output, { recursive: true });
const root = await realpath(output);
assert.deepEqual(await readdir(root), [], 'Refuse to overwrite existing native profile evidence.');
await writeFile(join(root, '.agentdeck-native-profile.json'), JSON.stringify({ purpose: 'agentdeck-native-profile-proof', receipt: receiptPath, archive, sha256 }, null, 2) + '\n', { flag: 'wx' });
const patch = join(root, 'presets.patch.yml');
await writeFile(patch, JSON.stringify([{ insert: [{ id: 'fixture-preset-registry', name: '@deepseek-ai/dsh-agent-preset-registry', config: { default: 'fixture-standard' } }] }]), { flag: 'wx' });
const env = { ...process.env, PATH: dirname(process.execPath) + delimiter + process.env.PATH };
for (const key of Object.keys(env)) if (key.startsWith('DSH_') || key.startsWith('AGENTDECK_') || ['NODE_PATH', 'NODE_OPTIONS'].includes(key)) delete env[key];
Object.assign(env, { HOME: root, DSH_HOME: join(root, 'home'), DSH_AGENTS_HOME: join(root, 'agents'), DSH_PRIMARY_RUNTIME: '',
  pnpm_config_store_dir: join(root, 'pnpm-store'), AGENTDECK_NATIVE_HOST_RECEIPT: receiptPath,
  DEEPSEEK_API_KEY: 'keyless-agentdeck-profile-proof', DEEPSEEK_BASE_URL: 'http://127.0.0.1:9', FORCE_COLOR: '0' });
const exec = promisify(execFile);
async function run(argv, log) {
  try {
    const result = await exec(process.execPath, argv, { cwd: root, env, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 });
    await writeFile(join(root, log), result.stdout + '\n' + result.stderr, { flag: 'wx' });
    return result.stdout;
  } catch (error) {
    await writeFile(join(root, log), String(error.stdout ?? '') + '\n' + String(error.stderr ?? '') + '\n' + error.message, { flag: 'wx' });
    throw new Error(`Native profile check failed (${error.code}); see ${join(root, log)}`, { cause: error });
  }
}
await run([receipt.cli, 'plugin', '--profile', 'compat', 'add', archive], 'install.log');
const stdout = await run([fileURLToPath(new URL('./probe-profile.mjs', import.meta.url)), receipt.host, 'compat', patch, archive, sha256, receipt.version], 'boot.log');
assert.equal(createHash('sha256').update(await readFile(archive)).digest('hex'), sha256);
await writeFile(join(root, 'results.json'), JSON.stringify({ gate: 'native-plugin-manager-and-cold-profile', version: receipt.version,
  archive, sha256, nativeAdapted: true, unmodifiedHost: false, originalCliIntegrity: receipt.originalCliIntegrity,
  nativeBuildId: receipt.buildId, loadedNativeClosureChecked: true, status: 'passed' }, null, 2) + '\n', { flag: 'wx' });
console.log(stdout.trim());
console.log(JSON.stringify({ nativeProfileProof: root, version: receipt.version, nativeAdapted: true, sha256, passed: true }));
