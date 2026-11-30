// Explicit opt-in recorded-session verifier using the selected native Vitest harness.
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
if (args.some(arg => arg !== '--record') || args.length > 1) throw new Error('Use no argument for read-only verification, or --record for new fixtures.');
const selected = process.env.AGENTDECK_SNAPSHOT_HARNESS_ROOT ?? process.env.AGENTDECK_NATIVE_SOURCE_ROOT;
if (!selected || !isAbsolute(selected)) throw new Error('Select the absolute task-owned native snapshot harness.');
if (!process.env.AGENTDECK_NATIVE_SOURCE_ROOT && !process.env.AGENTDECK_NATIVE_HOST_ROOT) throw new Error('Select a source or receipt-bound installed backend independently of its snapshot harness.');
const nativeRoot = await realpath(selected);
const manifest = JSON.parse(await readFile(join(nativeRoot, 'package.json'), 'utf8'));
if (manifest.name !== '@deepseek-ai/dsh-root') throw new Error('Recorded acceptance requires the isolated native development checkout.');
const cache = join(nativeRoot, 'node_modules/.cache');
await mkdir(cache, { recursive: true });
const scratch = await realpath(await mkdtemp(join(cache, 'agentdeck-recorded-')));
try {
  const config = join(scratch, 'vitest.config.mjs');
  const cases = args.includes('--record')
    ? [process.env.AGENTDECK_RECORD_OUTCOME === 'owner-exit' ? 'child-continuation-owner-exit.snapshot.mjs' : 'child-continuation-recorded.snapshot.mjs']
    : ['child-continuation-recorded.snapshot.mjs', 'child-continuation-owner-exit.snapshot.mjs'];
  await writeFile(config, `import base from ${JSON.stringify(pathToFileURL(join(nativeRoot, 'vitest.snapshot.config.ts')).href)};\nexport default { ...base, resolve: { alias: { '@deepseek-ai/dsh-session-snapshot': ${JSON.stringify(join(nativeRoot, 'packages/test-support/session-snapshot/src/index.ts'))}, '@deepseek-ai/dsh-llm-replay': ${JSON.stringify(join(nativeRoot, 'packages/test-support/llm-replay/src/index.ts'))} } }, server: { fs: { allow: [${JSON.stringify(project)}] } }, test: { ...base.test, include: ${JSON.stringify(cases.map(name => join(project, 'test', name)))}, fileParallelism: false, maxWorkers: 1 } };\n`, { flag: 'wx' });
  const child = spawnSync('pnpm', ['exec', 'vitest', 'run', '--config', config], {
    cwd: nativeRoot, stdio: 'inherit', env: { ...process.env, DSH_SNAPSHOT: 'replay', ...(process.env.AGENTDECK_NATIVE_SOURCE_ROOT ? { AGENTDECK_NATIVE_SOURCE_ROOT: nativeRoot } : {}), AGENTDECK_RECORDING_MODE: args.includes('--record') ? 'record' : 'verify' },
  });
  if (child.error) throw child.error;
  process.exitCode = child.status ?? 1;
} finally {
  const target = await realpath(scratch);
  if (dirname(target) !== await realpath(cache) || !basename(target).startsWith('agentdeck-recorded-')) throw new Error('Refusing unowned recording-harness cleanup.');
  await rm(target, { recursive: true, force: true });
}
