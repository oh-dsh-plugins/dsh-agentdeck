// Explicit opt-in native recording and real CLI/SDK replay; fixtures remain read-only on replay.
import assert from 'node:assert/strict';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createServer } from 'node:http';
import { existsSync, watch } from 'node:fs';
import { cp, mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { builtHostFixture } from '../scripts/fixture-built-host.mjs';
import {
  assertPersistedSessionVersion, formatSystemPromptSnapshot, formatToolSchemasSnapshot,
  latestPersistedSessionPaths, normalizedSystemPrompts, normalizedToolSchemas,
  normalizeSessionSnapshots, parseSnapshotManifest, redactSessionSnapshotIds,
  scrubSessionSnapshot, sessionFixtureName, sessionHeaderVersion, stabilizeFixtureMessageIds,
  tokenizeSessionFixtureCwd,
} from '@deepseek-ai/dsh-session-snapshot';
import { parseSessionLog } from '@deepseek-ai/dsh-llm-replay';

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outcomes = ['completed', 'exhausted'];
const recordingOutcome = process.env.AGENTDECK_RECORD_OUTCOME ?? 'completed';
if (!outcomes.includes(recordingOutcome)) throw new Error('Recording outcome must be completed or exhausted.');
const recording = process.env.AGENTDECK_RECORDING_MODE === 'record';
const outputFor = outcome => join(project, `test/recordings/child-continuation${outcome === 'exhausted' ? '-exhausted' : ''}`);
const output = outputFor(recordingOutcome);
const consumers = ['typescript', 'python'];
let scratch;
const captures = new Map();

async function logsFrom(root) {
  const files = latestPersistedSessionPaths(await readdir(root, { recursive: true }));
  const logs = await Promise.all(files.map(async file => {
    const content = await readFile(join(root, file), 'utf8');
    assertPersistedSessionVersion(basename(file), content);
    const header = JSON.parse(content.slice(0, content.indexOf('\n')));
    return { content, header };
  }));
  const parents = logs.filter(log => !log.header.parentSession);
  const children = logs.filter(log => log.header.parentSession).sort((a, b) => a.header.createdAt - b.header.createdAt);
  expect(parents).toHaveLength(1);
  expect(children).toHaveLength(1);
  return [...parents, ...children];
}

function projectionOf(capture, ids) {
  const lifecycle = capture.notifications.filter(row => row.method === 'subagent.started' || row.method === 'subagent.finished').map(row => {
    const child = ids.indexOf(row.params.childSessionId);
    expect(child).toBe(1);
    return { method: row.method, child, ...(row.params.stopReason ? { stopReason: row.params.stopReason } : {}) };
  });
  return {
    sdk: capture.sdk, initialResponse: capture.initialResponse, lifecycle,
    parentCalls: capture.parentCalls, childCalls: capture.childCalls, parentVisibleFinals: capture.parentVisibleFinals,
    logical: { phase: capture.logical.phase, episode: capture.logical.episode, continuations: capture.logical.continuations, policy: capture.logical.policy, finalKind: capture.logical.final.kind },
  };
}

beforeAll(async () => {
  if (!recording) return;
  scratch = await realpath(await mkdtemp(join(tmpdir(), 'agentdeck-recorded-capture-')));
  const pattern = recordingOutcome === 'exhausted'
    ? 'SDK exposes one final failure report after same-child recovery exhaustion'
    : 'real SDK wait stays open through a durable recovery checkpoint|public Python SDK waits through';
  const result = spawnSync(process.execPath, ['--test', `--test-name-pattern=${pattern}`, join(project, 'test/child-continuation-built-process.e2e.mjs')], {
    cwd: project, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, AGENTDECK_RECORD_CAPTURE: scratch }, timeout: 100_000,
  });
  expect(result.error, result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  // Prepare and validate both SDK captures before creating any committed fixture directory.
  for (const sdk of consumers) {
    const capture = JSON.parse(await readFile(join(scratch, sdk, 'projection.json'), 'utf8'));
    const originals = await logsFrom(join(scratch, sdk, 'sessions'));
    const actualIds = originals.map(log => log.header.id);
    // The plugin supplies this identity through its typed durable checkpoint;
    // body/resource contents remain pinned in their separate native sidecars.
    const comparable = redactSessionSnapshotIds(originals.map(log => log.content), [capture.logical.snapshotId]);
    const logs = comparable.map(content => ({ content, header: JSON.parse(content.slice(0, content.indexOf('\n'))) }));
    const ctx = { sessionIds: logs.map(log => log.header.id), cwd: capture.cwd };
    const stable = redactSessionSnapshotIds(stabilizeFixtureMessageIds(logs.map(log => scrubSessionSnapshot(tokenizeSessionFixtureCwd(log.content))), []));
    expect(redactSessionSnapshotIds(stable)).toEqual(stable);
    const expectedCtx = { sessionIds: stable.map(log => JSON.parse(log.slice(0, log.indexOf('\n'))).id), cwd: '{{cwd}}' };
    expect(normalizeSessionSnapshots(logs.map(log => log.content), ctx, { nativeWriterOutput: true }))
      .toEqual(normalizeSessionSnapshots(stable, expectedCtx, { nativeWriterOutput: true }));
    captures.set(sdk, { capture, logs, ctx, stable, projection: projectionOf(capture, actualIds) });
  }
  await mkdir(dirname(output), { recursive: true });
  await mkdir(output); // Never overwrite an existing recorded generation implicitly.
  for (const sdk of consumers) {
    const data = captures.get(sdk);
    const dir = join(output, sdk);
    await mkdir(dir);
    const composition = `agentdeck-bound-recovery${recordingOutcome === 'exhausted' ? '-exhausted' : ''}`;
    const manifest = { version: 1, scenario: sdk, profile: 'sdk', composition, recording: 'live', header: { class: composition, ...(sdk === 'typescript' ? { pin: true, childSystemPrompts: [1], childToolSchemas: [1] } : { systemPromptSource: 'typescript', toolSchemasSource: 'typescript' }) } };
    parseSnapshotManifest(JSON.stringify(manifest));
    await writeFile(join(dir, 'snapshot.yml'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
    for (const [index, content] of data.stable.entries()) {
      await writeFile(join(dir, sessionFixtureName(index, sessionHeaderVersion(content))), content, { flag: 'wx' });
    }
    await writeFile(join(dir, 'sdk.expected.json'), JSON.stringify(data.projection, null, 2) + '\n', { flag: 'wx' });
  }
  const pin = captures.get('typescript');
  for (const [index, log] of pin.logs.entries()) {
    const prompts = normalizedSystemPrompts(log.content, pin.ctx);
    const schemas = normalizedToolSchemas(log.content, pin.ctx);
    expect(prompts.length).toBeGreaterThan(0);
    expect(schemas.length).toBeGreaterThan(0);
    await writeFile(join(output, 'typescript', `system-prompt${index ? '.1' : ''}.expected.md`), formatSystemPromptSnapshot(prompts[0], prompts.slice(1)), { flag: 'wx' });
    await writeFile(join(output, 'typescript', `tool-schemas${index ? '.1' : ''}.expected.json`), formatToolSchemasSnapshot(schemas[0], schemas.slice(1)), { flag: 'wx' });
  }
}, 110_000);

afterAll(async () => {
  if (!scratch) return;
  const target = await realpath(scratch);
  if (!basename(target).startsWith('agentdeck-recorded-capture-') || dirname(target) !== await realpath(tmpdir())) throw new Error('Refusing unowned capture cleanup.');
  await rm(target, { recursive: true, force: true });
});

async function readReplayBarrier(file) {
  if (!existsSync(file)) await new Promise((resolve, reject) => {
    const watcher = watch(dirname(file), check);
    const timer = setTimeout(() => finish(new Error(`Recorded replay never reached its durable reservation: ${file}`)), 20_000);
    function finish(error) { clearTimeout(timer); watcher.close(); error ? reject(error) : resolve(); }
    function check() { if (existsSync(file)) finish(); }
    watcher.once('error', finish);
    check();
  });
  return JSON.parse(await readFile(file, 'utf8'));
}

async function replayRecordedScenario(sdk, contents, output) {
  const childEndings = parseSessionLog(contents[1]).filter(event => event.type === 'turn/end');
  const finalMarker = childEndings.at(-1).data.reason.kind === 'error'
    ? 'Automatic recovery stopped: episode-exhausted.' : 'CHILD_RECOVERED';
  const f = await builtHostFixture(process.env.AGENTDECK_NATIVE_SOURCE_ROOT);
  const entered = join(f.root, 'reserved.json'), release = join(f.root, 'release-reserved');
  const requestsFile = join(f.root, 'requests.jsonl'), consumed = join(f.root, 'consumed.json');
  const observed = join(f.root, 'logical.json'), patch = join(f.root, 'replay.patch.yml');
  const parentId = 'acceptance-bounded-parent';
  const notifications = [];
  let harness, subscription, pump, pythonProcess, pythonExit, server, closing = false;
  const unexpectedNetwork = [];
  try {
    // Keep the recorded provider's real feature registration (including web_search).
    // Replay intercepts every model stream; only public model discovery may use HTTP.
    server = createServer((request, response) => {
      if (request.method === 'GET' && request.url?.endsWith('/models')) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ object: 'list', data: [{ id: 'deepseek-v4-flash', object: 'model' }] }));
      } else {
        unexpectedNetwork.push(`${request.method} ${request.url}`);
        response.writeHead(500); response.end('Recorded replay must own every model stream.');
      }
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    await mkdir(join(f.root, '.acceptance-roles'));
    await writeFile(join(f.root, '.acceptance-roles/reader.yaml'), 'schemaVersion: 3\nid: bounded-reader\nextends: reader\ninstructions: AGENTDECK_BOUNDED_CHILD_MARKER\n');
    const barrier = join(f.packageRoot, 'storage-barrier.mjs'), probe = join(f.packageRoot, 'replay-probe.mjs');
    await cp(new URL('./fixtures/continuation-storage-barrier.mjs', import.meta.url), barrier);
    await cp(new URL('./fixtures/continuation-replay-probe.mjs', import.meta.url), probe);
    const dir = join(output, sdk), childFile = join(dir, 'session.1.v4.jsonl');
    await writeFile(patch, JSON.stringify([
      { id: 'session-log-deepseek', disabled: true },
      { id: 'plugin-package-inventory-deepseek', disabled: true },
      { id: 'llm-deepseek', config: { retryPolicy: { mode: 'normal', maxRetries: 0 } } },
      { id: 'skill-filesystem', config: { includeDefaultRoots: false } },
      { id: 'session-persistence-jsonl', config: { root: join(f.root, 'home/sessions'), compression: 'none' } },
      { id: 'storage-domain', config: { backend: 'json', routes: { dsh_agentdeck: 'agentdeck-acceptance-json' } } },
      { insert: [
        { id: 'acceptance-agent-presets', name: pathToFileURL(f.native.resolve('@deepseek-ai/dsh-agent-preset-registry')).href, config: { default: 'acceptance-root' } },
        { id: 'recorded-model-replay', name: pathToFileURL(probe).href, config: {
          requests: requestsFile, consumed, replay: {
            file: join(dir, 'session.v4.jsonl'), childFiles: [childFile],
          },
        } },
        { id: 'storage-ack-barrier', name: pathToFileURL(barrier).href, config: { root: join(f.root, 'checkpoint-medium'), observed, entered, release, phase: 'reserved' } },
        { id: 'agentdeck-acceptance', name: pathToFileURL(join(f.packageRoot, 'lib/index.js')).href, config: { projectConfigDirectory: '.acceptance-roles' } },
      ] },
    ]));
    const options = {
      dshBin: f.cli, profile: 'sdk', dshHome: join(f.root, 'home'), cwd: f.root, processCwd: f.root, patches: [patch],
      env: { PATH: process.env.PATH, HOME: f.root, LANG: 'en_US.UTF-8', TZ: 'Asia/Shanghai', DSH_PRIMARY_RUNTIME: '', DSH_AGENTS_HOME: join(f.root, 'agents'), DSH_SNAPSHOT: 'replay', DEEPSEEK_API_KEY: 'keyless-agentdeck-replay', DEEPSEEK_BASE_URL: `http://127.0.0.1:${server.address().port}` },
      initializeTimeoutMs: 20_000, requestTimeoutMs: 25_000,
    };
    const task = parseSessionLog(contents[0]).find(event => event.type === 'user/message' && event.data.source.kind === 'user').data.content;
    const input = task.map(block => block.text).join('');
    const requests = async () => (await readFile(requestsFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    let initialResponse;
    if (sdk === 'python') {
      assert.ok(f.pythonSdk, 'Select the matching official Python SDK source for installed-host acceptance.');
      const config = join(f.root, 'python-consumer.json'), sdkSource = f.pythonSdk;
      await writeFile(config, JSON.stringify({ cli: f.cli, home: options.dshHome, cwd: f.root, patch, env: options.env, sdk_source: sdkSource, parent_id: parentId, task: input }));
      const phases = Object.fromEntries(['initial', 'waiting', 'done'].map(kind => [kind, Promise.withResolvers()]));
      for (const gate of Object.values(phases)) void gate.promise.catch(() => {});
      let diagnostics = '';
      pythonProcess = spawn('python3', [fileURLToPath(new URL('./fixtures/continuation-python-consumer.py', import.meta.url)), config], { cwd: f.root, env: { ...options.env, PYTHONPATH: sdkSource }, stdio: ['ignore', 'pipe', 'pipe'] });
      pythonProcess.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk.toString('utf8')).slice(-8000); });
      createInterface({ input: pythonProcess.stdout }).on('line', line => {
        try { const value = JSON.parse(line); phases[value.kind]?.resolve(value); }
        catch (error) { for (const gate of Object.values(phases)) gate.reject(error); }
      });
      pythonProcess.once('error', error => { for (const gate of Object.values(phases)) gate.reject(error); });
      pythonExit = new Promise(resolve => pythonProcess.once('close', code => {
        for (const gate of Object.values(phases)) gate.reject(new Error(`Recorded Python replay exited ${code}: ${diagnostics}`));
        resolve(code);
      }));
      initialResponse = (await phases.initial.promise).final_response;
      await readReplayBarrier(entered);
      await phases.waiting.promise;
      expect((await requests()).map(row => row.sessionId).filter(id => id === parentId)).toHaveLength(2);
      await writeFile(release, 'release');
      notifications.push(...(await phases.done.promise).notifications);
      expect(await pythonExit, diagnostics).toBe(0);
    } else {
      const { DeepSeekHarness } = await import(pathToFileURL(f.native.resolve('@deepseek-ai/dsh-sdk-client')).href);
      harness = new DeepSeekHarness(options);
      await harness.start();
      subscription = harness.client.subscribeSessionTree(parentId);
      pump = (async () => { try { for await (const notice of subscription) notifications.push(notice); } catch (error) { if (!closing) throw error; } })();
      initialResponse = (await harness.session(parentId).run(input)).finalResponse;
      await readReplayBarrier(entered);
      let finished = false;
      const waiting = harness.client.request('session/wait', { sessionId: parentId }).then(value => { finished = true; return value; });
      void waiting.catch(() => {});
      await harness.client.request('session/working-directory/get', { sessionId: parentId });
      expect(finished).toBe(false);
      expect(notifications.filter(row => row.method === 'subagent.finished')).toHaveLength(0);
      const held = await requests();
      expect(held.filter(row => row.sessionId === parentId)).toHaveLength(2);
      expect(held.filter(row => row.sessionId !== parentId)).toHaveLength(1);
      await writeFile(release, 'release');
      await waiting;
      closing = true;
      subscription.close(); await pump; pump = undefined;
      await harness.close(); harness = undefined;
    }
    expect(JSON.parse(await readFile(consumed, 'utf8'))).toEqual({ ok: true });
    expect(unexpectedNetwork).toEqual([]);
    const allRequests = await requests(), parentRequests = allRequests.filter(row => row.sessionId === parentId);
    const childRequests = allRequests.filter(row => row.sessionId !== parentId);
    const childIds = [...new Set(childRequests.map(row => row.sessionId))];
    expect(childIds).toHaveLength(1);
    const finalInputs = parentRequests.at(-1).messages.filter(message => message.role === 'user').flatMap(message => message.content).filter(block => block.text?.includes(finalMarker));
    expect(finalInputs).toHaveLength(1);
    const finalText = finalInputs[0].text;
    expect(finalText.split(finalMarker).length - 1).toBe(1);
    const capture = { sdk, notifications, initialResponse, parentCalls: parentRequests.length, childCalls: childRequests.length, parentVisibleFinals: finalInputs.length, logical: JSON.parse(await readFile(observed, 'utf8')) };
    return { capture, logs: await logsFrom(join(f.root, 'home/sessions')), cwd: f.root };
  } finally {
    closing = true;
    try {
      await writeFile(release, 'release');
      if (pythonProcess?.exitCode === null) pythonProcess.kill('SIGTERM');
      await pythonExit;
      subscription?.close(); await pump;
      await harness?.close();
    } finally {
      try { if (server?.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
      finally { await f.close(); }
    }
  }
}

// Comparison-only volatility owned by typed service records, never model/user prose.
function comparableReplayLogs(contents, snapshotId) {
  const header = JSON.parse(contents[1].split('\n')[0]);
  const parentRecords = contents[0].trim().split('\n').map(line => JSON.parse(line));
  const finalNotice = parentRecords.find(record => record.type === 'user/message' && record.data.source.kind === 'subagent-settled').data;
  const startReceipt = parentRecords.find(record => record.type === 'tool/result' && record.data.message.toolCallId === 'start-bounded-reader').data.message.content[0];
  const identities = [snapshotId ?? JSON.parse(startReceipt.text).revision, header.agentPreset, finalNotice.id];
  return redactSessionSnapshotIds(contents, identities).map(content => content.trim().split('\n').map(line => {
    const record = JSON.parse(line);
    if (record.type === 'user/message' && record.data.source.kind === 'time-context') {
      const sampled = text => text.replace(/^(Time sampled while preparing turn \d+, step \d+: )[^\n]+/m, '$1{{sampled-time}}')
        .replace(/^(Elapsed since the preceding model-visible message: )[^\n]+/m, '$1{{elapsed-time}}');
      for (const block of record.data.content) if (block.type === 'text') block.text = sampled(block.text);
      for (const section of record.data.source.sections) section.text = sampled(section.text);
    }
    if (record.type === 'tool/result' && record.data.message.toolCallId === 'start-bounded-reader') {
      const block = record.data.message.content[0], receipt = JSON.parse(block.text);
      expect(receipt.roleId).toBe('bounded-reader');
      expect(receipt.phase).toBe('accepted');
      expect(receipt.createdAt).toBeTypeOf('number');
      receipt.createdAt = 0;
      block.text = JSON.stringify(receipt);
    }
    return JSON.stringify(record);
  }).join('\n') + '\n');
}

for (const outcome of recording ? [recordingOutcome] : outcomes) {
const output = outputFor(outcome);
for (const sdk of consumers) if (!recording) test(`${sdk} ${outcome} replays the recorded parent and child through the real CLI and public SDK`, { timeout: 60_000 }, async () => {
  const dir = join(output, sdk);
  const contents = await Promise.all(['session.v4.jsonl', 'session.1.v4.jsonl'].map(name => readFile(join(dir, name), 'utf8')));
  const { capture, logs, cwd } = await replayRecordedScenario(sdk, contents, output);
  const ids = logs.map(log => log.header.id);
  expect(projectionOf(capture, ids)).toEqual(JSON.parse(await readFile(join(dir, 'sdk.expected.json'), 'utf8')));
  const comparable = comparableReplayLogs(logs.map(log => log.content), capture.logical.snapshotId);
  const expected = comparableReplayLogs(contents);
  const headerId = text => JSON.parse(text.slice(0, text.indexOf('\n'))).id;
  const actualCtx = { sessionIds: comparable.map(headerId), cwd }, expectedCtx = { sessionIds: expected.map(headerId), cwd: '{{cwd}}' };
  expect(normalizeSessionSnapshots(comparable, actualCtx, { nativeWriterOutput: true }))
    .toEqual(normalizeSessionSnapshots(expected, expectedCtx, { nativeWriterOutput: true }));
  for (const [index, content] of comparable.entries()) {
    const suffix = index ? '.1' : '';
    const prompts = normalizedSystemPrompts(content, actualCtx);
    expect(formatSystemPromptSnapshot(prompts[0], prompts.slice(1)))
      .toBe(await readFile(join(output, 'typescript', `system-prompt${suffix}.expected.md`), 'utf8'));
    const schemas = normalizedToolSchemas(content, actualCtx);
    expect(formatToolSchemasSnapshot(schemas[0], schemas.slice(1))).toBe(await readFile(join(output, 'typescript', `tool-schemas${suffix}.expected.json`), 'utf8'));
  }
});

for (const sdk of consumers) test(`${sdk} ${outcome} recorded native writer artifacts and SDK projection retain the same child settlement`, async () => {
  const dir = join(output, sdk);
  const manifest = parseSnapshotManifest(await readFile(join(dir, 'snapshot.yml'), 'utf8'));
  expect(manifest.profile).toBe('sdk');
  const contents = await Promise.all(['session.v4.jsonl', 'session.1.v4.jsonl'].map(name => readFile(join(dir, name), 'utf8')));
  expect(redactSessionSnapshotIds(contents)).toEqual(contents);
  const events = contents.map(parseSessionLog);
  expect(events[0].filter(event => event.type === 'tool/call' && event.data.name === 'scene_agent_start')).toHaveLength(1);
  const finalKind = outcome === 'exhausted' ? 'error' : 'completed';
  expect(events[1].filter(event => event.type === 'turn/end').map(event => event.data.reason.kind)).toEqual(['error', finalKind]);
  const projection = JSON.parse(await readFile(join(dir, 'sdk.expected.json'), 'utf8'));
  expect(projection).toMatchObject({ sdk, parentCalls: 3, childCalls: 2, parentVisibleFinals: 1, logical: { phase: 'settled', continuations: 1, finalKind } });
  expect(projection.lifecycle.map(row => row.method)).toEqual(['subagent.started', 'subagent.finished']);
  if (recording) {
    const data = captures.get(sdk);
    expect(data.projection).toEqual(projection);
    for (const [index, log] of data.logs.entries()) {
      const prompts = normalizedSystemPrompts(log.content, data.ctx);
      const schemas = normalizedToolSchemas(log.content, data.ctx);
      const suffix = index ? '.1' : '';
      expect(formatSystemPromptSnapshot(prompts[0], prompts.slice(1))).toBe(await readFile(join(output, 'typescript', `system-prompt${suffix}.expected.md`), 'utf8'));
      expect(formatToolSchemasSnapshot(schemas[0], schemas.slice(1))).toBe(await readFile(join(output, 'typescript', `tool-schemas${suffix}.expected.json`), 'utf8'));
    }
  }
});
}
