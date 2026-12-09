import { lstat, mkdir, readFile, readlink, realpath, symlink } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { hostPackages } from './host-packages.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
let hostRoot = process.env.AGENTDECK_DSH_ROOT;
if (!hostRoot) {
  const cli = execFileSync('/bin/sh', ['-c', 'command -v dsh'], { encoding: 'utf8' }).trim();
  if (!cli) throw new Error('Set AGENTDECK_DSH_ROOT to the installed DSH package directory.');
  hostRoot = resolve(dirname(await realpath(cli)), '..');
}
hostRoot = await realpath(hostRoot);
const moduleRoot = process.env.AGENTDECK_DSH_MODULE_ROOT
  ? await realpath(resolve(process.env.AGENTDECK_DSH_MODULE_ROOT)) : join(hostRoot, 'node_modules');
const hostManifest = JSON.parse(await readFile(join(hostRoot, 'package.json'), 'utf8'));
if (hostManifest.name !== '@deepseek-ai/dsh') throw new Error(`Not a DSH package: ${hostRoot}`);
const packages = hostPackages(manifest, hostManifest.version);
const required = new Set(Object.keys(manifest.peerDependencies ?? {}));
const hostRequire = createRequire(join(hostRoot, 'package.json'));
const linked = [];
const versions = {};
const pending = [];
const guidance = 'Select one complete installed DSH host with AGENTDECK_DSH_ROOT and rerun npm run dev:link-host; do not install a second SDK closure.';
if (!manifest.engines.dsh.split(/\s*\|\|\s*/).includes(hostManifest.version)) throw new Error(`Unsupported DSH ${hostManifest.version}. ${guidance}`);
if (process.env.AGENTDECK_EXPECT_DSH_VERSION && hostManifest.version !== process.env.AGENTDECK_EXPECT_DSH_VERSION) throw new Error('The selected DSH version does not match this fixture.');
// Validate the whole closure and all destinations before creating any links.
for (const name of packages) {
  const target = join(moduleRoot, name);
  try { await lstat(target); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (required.has(name)) throw new Error(`Missing required native peer ${name} in ${hostRoot}. ${guidance}`);
    if (process.env.AGENTDECK_EXPECT_DSH_VERSION) throw new Error(`Missing native fixture dependency ${name} in ${hostRoot}`);
    continue;
  }
  const dependency = JSON.parse(await readFile(join(target, 'package.json'), 'utf8'));
  if (dependency.name !== name) throw new Error(`Unexpected native package identity: ${name} resolved ${dependency.name}`);
  versions[name] = dependency.version;
  if (name.startsWith('@deepseek-ai/dsh-') && dependency.version !== hostManifest.version) {
    throw new Error(`Mixed native versions: ${name}@${dependency.version} with DSH ${hostManifest.version}. ${guidance}`);
  }
  if (required.has(name)) {
    let entry;
    try { entry = await realpath(hostRequire.resolve(name)); }
    catch { throw new Error(`Unresolvable required native peer ${name} in ${hostRoot}. ${guidance}`); }
    if (!entry.startsWith((await realpath(target)) + sep)) throw new Error(`Selected DSH resolved a different native peer ${name}: ${entry}. ${guidance}`);
  }
  const destination = join(root, 'node_modules', name);
  try {
    const info = await lstat(destination);
    if (!info.isSymbolicLink() || resolve(dirname(destination), await readlink(destination)) !== target) {
      throw new Error(`Refusing to replace existing dependency ${destination}; keep one host closure.`);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    pending.push({ target, destination });
  }
  linked.push(name);
}
for (const { target, destination } of pending) {
  await mkdir(dirname(destination), { recursive: true });
  await symlink(target, destination, 'dir');
}
console.log(JSON.stringify({ hostRoot, moduleRoot, version: hostManifest.version, linked, versions }, null, 2));
