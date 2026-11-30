// Explicit recording and real CLI replay of owner shutdown; never refresh an existing generation.
import { afterAll, beforeAll, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertPersistedSessionVersion, formatSystemPromptSnapshot, formatToolSchemasSnapshot,
  latestPersistedSessionPaths, normalizedSystemPrompts, normalizedToolSchemas,
  normalizeSessionSnapshots, parseSnapshotManifest, redactSessionSnapshotIds,
  scrubSessionSnapshot, sessionFixtureName, sessionHeaderVersion, stabilizeFixtureMessageIds,
  tokenizeSessionFixtureCwd,
} from '@deepseek-ai/dsh-session-snapshot';
import { parseSessionLog } from '@deepseek-ai/dsh-llm-replay';

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(project, 'test/recordings/child-continuation-owner-exit');
const recording = process.env.AGENTDECK_RECORDING_MODE === 'record';
const consumers = ['typescript', 'python'];
const captures = new Map();
let scratch;

function projectionOf(capture, ids) {
  return {
    sdk: capture.sdk, initialResponse: capture.initialResponse,
    lifecycle: capture.notifications.filter(row => ['subagent.started', 'subagent.finished'].includes(row.method)).map(row => {
      expect(ids.indexOf(row.params.childSessionId)).toBe(1);
      return { method: row.method, child: 1, ...(row.params.stopReason ? { stopReason: row.params.stopReason } : {}) };
    }),
    parentCalls: capture.parentCalls, childCalls: capture.childCalls, parentVisibleFinals: capture.parentVisibleFinals,
    logical: { phase: capture.logical.phase, episode: capture.logical.episode, continuations: capture.logical.continuations, policy: capture.logical.policy },
  };
}

// Only typed ownership identities and service-produced clocks are volatile.
function comparableLogs(contents, snapshotId) {
  const header = JSON.parse(contents[1].split('\n')[0]);
  const parent = contents[0].trim().split('\n').map(line => JSON.parse(line));
  const receipt = JSON.parse(parent.find(row => row.type === 'tool/result' && row.data.message.toolCallId === 'start-owner-exit-reader').data.message.content[0].text);
  return redactSessionSnapshotIds(contents, [snapshotId ?? receipt.revision, header.agentPreset]).map(content => content.trim().split('\n').map(line => {
    const row = JSON.parse(line);
    if (row.type === 'user/message' && row.data.source.kind === 'time-context') {
      const clock = text => text.replace(/^(Time sampled while preparing turn \d+, step \d+: )[^\n]+/m, '$1{{sampled-time}}')
        .replace(/^(Elapsed since the preceding model-visible message: )[^\n]+/m, '$1{{elapsed-time}}');
      for (const block of row.data.content) if (block.type === 'text') block.text = clock(block.text);
      for (const section of row.data.source.sections) section.text = clock(section.text);
    }
    if (row.type === 'tool/result' && row.data.message.toolCallId === 'start-owner-exit-reader') {
      const block = row.data.message.content[0], accepted = JSON.parse(block.text);
      expect(accepted.roleId).toBe('bounded-reader'); expect(accepted.phase).toBe('accepted');
      expect(accepted.createdAt).toBeTypeOf('number'); accepted.createdAt = 0;
      block.text = JSON.stringify(accepted);
    }
    return JSON.stringify(row);
  }).join('\n') + '\n');
}

beforeAll(async () => {
  scratch = await realpath(await mkdtemp(join(tmpdir(), 'agentdeck-owner-exit-capture-')));
  const run = spawnSync(process.execPath, ['--test', join(project, 'test/child-continuation-owner-exit.e2e.mjs')], {
    cwd: project, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 90_000,
    env: { ...process.env, AGENTDECK_OWNER_EXIT_CAPTURE: scratch, ...(recording ? {} : { AGENTDECK_OWNER_EXIT_REPLAY: output }) },
  });
  expect(run.error, run.stderr).toBeUndefined();
  expect(run.status, run.stdout + run.stderr).toBe(0);
  // Validate both consumers and current-writer fixed points before creating a fixture directory.
  for (const sdk of consumers) {
    const root = join(scratch, sdk), capture = JSON.parse(await readFile(join(root, 'projection.json'), 'utf8'));
    const files = latestPersistedSessionPaths(await readdir(join(root, 'sessions'), { recursive: true }));
    const logs = await Promise.all(files.map(async name => {
      const content = await readFile(join(root, 'sessions', name), 'utf8');
      assertPersistedSessionVersion(basename(name), content);
      return { content, header: JSON.parse(content.split('\n')[0]) };
    }));
    expect(logs.filter(log => !log.header.parentSession)).toHaveLength(1);
    expect(logs.filter(log => log.header.parentSession)).toHaveLength(1);
    logs.sort((a, b) => Number(Boolean(a.header.parentSession)) - Number(Boolean(b.header.parentSession)));
    const ids = logs.map(log => log.header.id), contents = redactSessionSnapshotIds(logs.map(log => log.content), [capture.logical.snapshotId]);
    const ctx = { sessionIds: contents.map(content => JSON.parse(content.split('\n')[0]).id), cwd: capture.cwd };
    const stable = redactSessionSnapshotIds(stabilizeFixtureMessageIds(contents.map(content => scrubSessionSnapshot(tokenizeSessionFixtureCwd(content))), []));
    const expectedCtx = { sessionIds: stable.map(content => JSON.parse(content.split('\n')[0]).id), cwd: '{{cwd}}' };
    expect(redactSessionSnapshotIds(stable)).toEqual(stable);
    expect(normalizeSessionSnapshots(contents, ctx, { nativeWriterOutput: true })).toEqual(normalizeSessionSnapshots(stable, expectedCtx, { nativeWriterOutput: true }));
    captures.set(sdk, { capture, contents, stable, ctx, projection: projectionOf(capture, ids) });
  }
  if (!recording) return;
  await mkdir(output); // Refuse existing fixture generations, including partial ones.
  for (const sdk of consumers) {
    const dir = join(output, sdk), data = captures.get(sdk);
    await mkdir(dir);
    const composition = 'agentdeck-bound-owner-exit';
    const manifest = { version: 1, scenario: sdk, profile: 'sdk', composition, recording: 'live', header: { class: composition, ...(sdk === 'typescript' ? { pin: true, childSystemPrompts: [1], childToolSchemas: [1] } : { systemPromptSource: 'typescript', toolSchemasSource: 'typescript' }) } };
    parseSnapshotManifest(JSON.stringify(manifest));
    await writeFile(join(dir, 'snapshot.yml'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
    for (const [index, content] of data.stable.entries()) await writeFile(join(dir, sessionFixtureName(index, sessionHeaderVersion(content))), content, { flag: 'wx' });
    await writeFile(join(dir, 'sdk.expected.json'), JSON.stringify(data.projection, null, 2) + '\n', { flag: 'wx' });
  }
  const pin = captures.get('typescript');
  for (const [index, content] of pin.contents.entries()) {
    const suffix = index ? '.1' : '', prompts = normalizedSystemPrompts(content, pin.ctx), schemas = normalizedToolSchemas(content, pin.ctx);
    expect(prompts.length).toBeGreaterThan(0); expect(schemas.length).toBeGreaterThan(0);
    await writeFile(join(output, 'typescript', `system-prompt${suffix}.expected.md`), formatSystemPromptSnapshot(prompts[0], prompts.slice(1)), { flag: 'wx' });
    await writeFile(join(output, 'typescript', `tool-schemas${suffix}.expected.json`), formatToolSchemasSnapshot(schemas[0], schemas.slice(1)), { flag: 'wx' });
  }
}, 100_000);

afterAll(async () => {
  if (!scratch) return;
  const target = await realpath(scratch);
  if (dirname(target) !== await realpath(tmpdir()) || !basename(target).startsWith('agentdeck-owner-exit-capture-')) throw new Error('Refusing unowned owner-exit capture cleanup.');
  await rm(target, { recursive: true, force: true });
});

for (const sdk of consumers) {
  test(`${sdk} owner exit recorded native sessions and public SDK cancellation remain consistent`, async () => {
    const dir = join(output, sdk), data = captures.get(sdk);
    expect(parseSnapshotManifest(await readFile(join(dir, 'snapshot.yml'), 'utf8')).profile).toBe('sdk');
    const contents = await Promise.all(['session.v4.jsonl', 'session.1.v4.jsonl'].map(name => readFile(join(dir, name), 'utf8')));
    expect(redactSessionSnapshotIds(contents)).toEqual(contents);
    const events = contents.map(parseSessionLog), projection = JSON.parse(await readFile(join(dir, 'sdk.expected.json'), 'utf8'));
    expect(events[0].filter(event => event.type === 'tool/call' && event.data.name === 'scene_agent_start')).toHaveLength(1);
    expect(events[0].filter(event => event.type === 'user/message' && event.data.source.kind === 'subagent-settled')).toHaveLength(0);
    expect(events[1].filter(event => event.type === 'turn/end').map(event => event.data.reason.kind)).toEqual(['error']);
    expect(projection).toMatchObject({ sdk, parentCalls: 2, childCalls: 1, parentVisibleFinals: 0, logical: { phase: 'cancelled', episode: 0, continuations: 1 } });
    expect(projection.lifecycle.map(row => row.method)).toEqual(['subagent.started']);
    expect(data.projection).toEqual(projection);
  });
  if (!recording) test(`${sdk} owner exit replays every recorded model call through the real CLI and public SDK`, async () => {
    const data = captures.get(sdk), dir = join(output, sdk);
    const expected = comparableLogs(await Promise.all(['session.v4.jsonl', 'session.1.v4.jsonl'].map(name => readFile(join(dir, name), 'utf8'))));
    const actual = comparableLogs(data.contents, data.capture.logical.snapshotId);
    const ctx = values => ({ sessionIds: values.map(content => JSON.parse(content.split('\n')[0]).id), cwd: '{{cwd}}' });
    expect(normalizeSessionSnapshots(actual, { ...ctx(actual), cwd: data.capture.cwd }, { nativeWriterOutput: true })).toEqual(normalizeSessionSnapshots(expected, ctx(expected), { nativeWriterOutput: true }));
    for (const [index, content] of actual.entries()) {
      const suffix = index ? '.1' : '', actualCtx = { ...ctx(actual), cwd: data.capture.cwd };
      const prompts = normalizedSystemPrompts(content, actualCtx), schemas = normalizedToolSchemas(content, actualCtx);
      expect(formatSystemPromptSnapshot(prompts[0], prompts.slice(1))).toBe(await readFile(join(output, 'typescript', `system-prompt${suffix}.expected.md`), 'utf8'));
      expect(formatToolSchemasSnapshot(schemas[0], schemas.slice(1))).toBe(await readFile(join(output, 'typescript', `tool-schemas${suffix}.expected.json`), 'utf8'));
    }
  });
}
