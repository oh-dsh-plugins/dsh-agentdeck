// Cold boot an isolated profile installed through the selected native CLI.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const [hostPath, profile, patch, archive, sha256, expectedVersion, harness] = process.argv.slice(2);
const host = await realpath(hostPath);
const nativeRequire = createRequire(join(host, 'package.json'));
const nativeImport = name => import(pathToFileURL(nativeRequire.resolve(name)).href);
const profileRoot = join(process.env.DSH_HOME, 'profiles', profile);
const installed = join(profileRoot, 'node_modules', 'dsh-agentdeck');
const installedRequire = createRequire(join(installed, 'package.json'));
const manifest = JSON.parse(await readFile(join(profileRoot, 'package.json'), 'utf8'));
assert.equal(await realpath(manifest.dependencies['dsh-agentdeck'].slice('file:'.length)), archive);
assert.equal(createHash('sha256').update(await readFile(archive)).digest('hex'), sha256);
assert.ok(manifest.dsh.profile.bundles.includes('dsh-agentdeck'));

// Resolve the modules as the provider actually does after boot, including the
// native runtime bridge that the loader registers for profile packages.
const { runProfile } = await nativeImport('@deepseek-ai/dsh/profile-boot');
const { createLaunchEnvironmentSnapshot } = await nativeImport('@deepseek-ai/dsh-launch-environment');
const boot = await runProfile({ profile, patchFiles: [patch], args: [], environment: createLaunchEnvironmentSnapshot([]) });
try {
  const names = boot.ctx.get('tools').getAll().map(tool => tool.name);
  for (const name of ['scene_agent_catalog', 'scene_agent_start', 'scene_agent_control', 'scene_agent_result']) {
    assert.equal(names.filter(value => value === name).length, 1, `Expected one active ${name}`);
  }
  const receiptPath = process.env.AGENTDECK_NATIVE_HOST_RECEIPT;
  if (receiptPath) {
    const receipt = JSON.parse(await readFile(receiptPath, 'utf8'));
    assert.equal(receipt.purpose, 'agentdeck-isolated-native-adapted-host');
    assert.equal(receipt.status, 'prepared');
    assert.equal(await realpath(receipt.host), host);
    assert.equal(receipt.version, expectedVersion);
    const closure = (await realpath(receipt.modules)) + sep;
    for (const name of ['@deepseek-ai/dsh-agent', '@deepseek-ai/dsh-agent-loop', '@deepseek-ai/dsh-subagent', '@deepseek-ai/dsh-tool-subagent', '@deepseek-ai/dsh-fs', '@deepseek-ai/dsh-tool-fs']) {
      const path = await realpath(installedRequire.resolve(name + '/package.json'));
      assert.ok(path.startsWith(closure), `Profile resolved foreign native package ${name}: ${path}`);
      const metadata = JSON.parse(await readFile(path, 'utf8'));
      assert.equal(metadata.agentdeckNative?.buildId, receipt.buildId);
    }
    assert.equal(boot.ctx.get('subagents').settlementContinuationVersion, 1);
    assert.equal(boot.ctx.get('fs').textMutationEventsVersion, 1);
    const { default: AgentLoop } = await nativeImport('@deepseek-ai/dsh-agent-loop');
    assert.ok(boot.ctx.get('agentLoop') instanceof AgentLoop, 'The actual configured loop must belong to this same native closure.');
  }
  const own = (await realpath(installed)) + sep;
  for (const name of ['dsh-agentdeck', 'dsh-agentdeck/role', 'dsh-agentdeck/client']) {
    assert.ok((await realpath(installedRequire.resolve(name))).startsWith(own), `Unexpected bundle entry ${name}`);
  }
  const { getDshRuntimeVersion } = await nativeImport('@deepseek-ai/dsh-app-boot');
  assert.equal(getDshRuntimeVersion(), expectedVersion);
  const proof = {};
  if (harness) {
    const { peerDependencies } = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8'));
    for (const name of Object.keys(peerDependencies)) {
      const specifier = name + '/package.json';
      assert.equal(await realpath(installedRequire.resolve(specifier)), await realpath(nativeRequire.resolve(specifier)),
        `Installed bundle must use the host's ${name}`);
    }
    const { bounded, CHILD_TEXT, LocalProofAdapter, noticeMessages, ROUTE } = await import(pathToFileURL(harness).href);
    const events = [];
    const starts = [];
    const owner = boot.ctx;
    owner.on('session/event', (session, event) => events.push({ session, event }));
    owner.on('subagent/start', info => starts.push(info));
    owner.llm.registerAdapter([ROUTE.provider], new LocalProofAdapter());
    await owner.agentPresets.register({ id: 'fixture-standard', name: 'Installed proof parent', plugins: [] });
    const { agent: parent } = await owner.agents.create({
      sessionId: 'native-proof-parent', meta: { cwd: process.cwd() }, agentOptions: ROUTE,
    });
    const batch = await bounded(owner.tools.execute({
      calls: [{ type: 'tool-call', id: 'installed-proof', name: 'scene_agent_start', arguments: JSON.stringify({
        role: 'general', prompt: 'Report completion of the isolated installed-profile check.',
      }) }], agent: parent, signal: new AbortController().signal,
    }), 'installed profile native delegation', 15_000);
    assert.equal(batch.results.length, 1);
    const { result } = batch.results[0];
    assert.equal(result.isError, false, JSON.stringify(result));
    assert.equal(starts.length, 1);
    assert.equal(starts[0].id, result.value.childId);
    await bounded(owner.subagents.waitForTreeWork(parent), 'installed profile child completion');
    await bounded(parent.whenIdle(), 'installed profile parent notice');
    const notices = noticeMessages({ parent, events });
    assert.equal(notices.length, 1);
    assert.equal(notices[0].source.senderSessionId, result.value.childId);
    assert.ok(notices[0].content.some(block => block.type === 'text' && block.text === CHILD_TEXT));
    Object.assign(proof, { sdkIdentity: 'shared', acceptedChildren: starts.length, completionNotices: notices.length });
  }
  console.log(JSON.stringify({ profile, version: expectedVersion, sha256, active: true, ...proof }));
} finally {
  await boot.ctx.fiber.dispose();
}
