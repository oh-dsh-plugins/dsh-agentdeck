// Explicit opt-in real CLI acceptance for the original finite-budget requirements.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { existsSync, watch } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { builtHostFixture } from '../scripts/fixture-built-host.mjs';

function frame(content, stopReason = 'end_turn') {
  return [
    { type: 'message_start', message: { id: 'budget-acceptance-response', model: 'deepseek-v4-flash', usage: { input_tokens: 3, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: content },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: stopReason }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

async function barrier(file) {
  if (!existsSync(file)) await new Promise((resolve, reject) => {
    const observer = watch(dirname(file), check);
    const timeout = setTimeout(() => finish(new Error('The real final-settlement barrier was not reached.')), 20_000);
    function finish(error) { clearTimeout(timeout); observer.close(); error ? reject(error) : resolve(); }
    function check() { if (existsSync(file)) finish(); }
    observer.once('error', finish); check();
  });
  return JSON.parse(await readFile(file, 'utf8'));
}

for (const scenario of [
  { id: 'exhausted', content: undefined, progress: false },
  { id: 'committed', content: 'SUBSTANTIVE_COMMITTED_CHANGE\n', progress: true },
  { id: 'committed-exhausted', content: 'SUBSTANTIVE_COMMITTED_CHANGE\n', progress: true, exhausted: true },
  { id: 'whitespace', content: ' \n', progress: false },
  { id: 'identical', content: 'ORIGINAL\n', progress: false },
]) test(`real finite recovery budget: ${scenario.id}`, { timeout: 60_000 }, async t => {
  const f = await builtHostFixture(process.env.AGENTDECK_NATIVE_SOURCE_ROOT);
  const completed = scenario.progress && !scenario.exhausted;
  const entered = join(f.root, 'budget-final.json'), release = join(f.root, 'release-budget-final');
  const target = join(f.root, 'owned-work.txt'), patch = join(f.root, 'budget.patch.yml');
  let harness, server, subscription, pump, closing = false;
  let parentCalls = 0, childCalls = 0, finalRequest;
  const notifications = [], errors = [];
  t.after(async () => {
    closing = true;
    try { await writeFile(release, 'release'); subscription?.close(); await pump; await harness?.close(); }
    finally {
      try { if (server?.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
      finally { await f.close(); }
    }
  });
  server = createServer((request, response) => {
    if (request.method === 'GET' && request.url?.endsWith('/models')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ object: 'list', data: [{ id: 'deepseek-v4-flash', object: 'model' }] })); return;
    }
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const child = JSON.stringify(body.system).includes('AGENTDECK_BUDGET_MARKER');
      let content, stop = 'end_turn';
      if (child) {
        childCalls++;
        if (scenario.content !== undefined && childCalls === 2) {
          content = { type: 'tool_use', id: 'read-owned-work', name: 'read', input: { file_path: target } }; stop = 'tool_use';
        } else if (scenario.content !== undefined && childCalls === 3) {
          content = { type: 'tool_use', id: 'write-owned-work', name: 'write', input: { file_path: target, content: scenario.content } }; stop = 'tool_use';
        } else if (completed && childCalls === 5) content = { type: 'text', text: 'CHILD_RECOVERED_AFTER_COMMITTED_WORK' };
        else {
          response.writeHead(503, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'deterministic temporary budget outage' } })); return;
        }
      } else if (parentCalls++ === 0) {
        content = { type: 'tool_use', id: 'start-budget-worker', name: 'scene_agent_start', input: { role: 'bounded-worker', prompt: 'Read the owned work file before changing it; preserve the original task and report verified work and remaining work.', description: 'finite recovery budget acceptance' } }; stop = 'tool_use';
      } else {
        if (parentCalls > 2) finalRequest = body;
        content = { type: 'text', text: parentCalls === 2 ? 'PARENT_INITIAL_IDLE' : 'PARENT_FINAL' };
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' }); response.end(frame(content, stop));
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  await mkdir(join(f.root, '.acceptance-roles'));
  await writeFile(join(f.root, '.acceptance-roles/worker.yaml'), 'schemaVersion: 3\nid: bounded-worker\nextends: implementer\ninstructions: AGENTDECK_BUDGET_MARKER\n');
  await writeFile(target, 'ORIGINAL\n');
  const storageBarrier = join(f.packageRoot, 'storage-barrier.mjs');
  await cp(new URL('./fixtures/continuation-storage-barrier.mjs', import.meta.url), storageBarrier);
  await writeFile(patch, JSON.stringify([
    { id: 'session-log-deepseek', disabled: true }, { id: 'plugin-package-inventory-deepseek', disabled: true },
    { id: 'llm-deepseek', config: { retryPolicy: { mode: 'normal', maxRetries: 0 } } },
    { id: 'skill-filesystem', config: { includeDefaultRoots: false } },
    { id: 'session-persistence-jsonl', config: { root: join(f.root, 'home/sessions'), compression: 'none' } },
    { id: 'storage-domain', config: { backend: 'json', routes: { dsh_agentdeck: 'agentdeck-acceptance-json' } } },
    { insert: [
      { id: 'acceptance-agent-presets', name: pathToFileURL(f.native.resolve('@deepseek-ai/dsh-agent-preset-registry')).href, config: { default: 'acceptance-root' } },
      { id: 'storage-ack-barrier', name: pathToFileURL(storageBarrier).href, config: { root: join(f.root, 'checkpoint-medium'), entered, release, phase: 'settled' } },
      { id: 'agentdeck-acceptance', name: pathToFileURL(join(f.packageRoot, 'lib/index.js')).href, config: { projectConfigDirectory: '.acceptance-roles' } },
    ] },
  ]));
  const { DeepSeekHarness } = await import(pathToFileURL(f.native.resolve('@deepseek-ai/dsh-sdk-client')).href);
  harness = new DeepSeekHarness({
    dshBin: f.cli, profile: 'sdk', dshHome: join(f.root, 'home'), cwd: f.root, processCwd: f.root, patches: [patch],
    env: { PATH: process.env.PATH, HOME: f.root, LANG: 'en_US.UTF-8', DSH_PRIMARY_RUNTIME: '', DSH_AGENTS_HOME: join(f.root, 'agents'), DEEPSEEK_API_KEY: 'keyless-agentdeck-acceptance', DEEPSEEK_BASE_URL: `http://127.0.0.1:${server.address().port}` },
    initializeTimeoutMs: 20_000, requestTimeoutMs: 25_000,
  });
  await harness.start();
  const parentId = `budget-parent-${scenario.id}`;
  subscription = harness.client.subscribeSessionTree(parentId);
  pump = (async () => { try { for await (const notice of subscription) notifications.push(notice); } catch (error) { if (!closing) errors.push(String(error)); } })();
  assert.equal((await harness.session(parentId).run('Start the bounded-worker and wait for the original bounded task.')).finalResponse, 'PARENT_INITIAL_IDLE');
  const checkpoint = await barrier(entered);
  assert.equal(checkpoint.phase, 'settled');
  assert.equal(checkpoint.episode, scenario.progress ? 1 : 0);
  assert.equal(checkpoint.continuations, 1);
  assert.equal(checkpoint.progressKeys.length, scenario.progress ? 1 : 0);
  assert.equal(checkpoint.final.kind, completed ? 'completed' : 'error');
  assert.equal(checkpoint.final.reason, completed ? 'native-terminal' : 'episode-exhausted');
  assert.equal(childCalls, scenario.content === undefined ? 2 : scenario.progress ? 5 : 4);
  assert.equal(parentCalls, 2, 'the parent must not execute on an intermediate child failure');
  assert.equal(notifications.filter(row => row.method === 'subagent.finished').length, 0);
  let settled = false;
  const waiting = harness.client.request('session/wait', { sessionId: parentId }).then(value => { settled = true; return value; });
  void waiting.catch(() => {});
  await harness.client.request('session/working-directory/get', { sessionId: parentId });
  assert.equal(settled, false);
  await writeFile(release, 'release'); await waiting;
  assert.equal(parentCalls, 3);
  const starts = notifications.filter(row => row.method === 'subagent.started'), finishes = notifications.filter(row => row.method === 'subagent.finished');
  assert.equal(starts.length, 1); assert.equal(finishes.length, 1);
  assert.equal(starts[0].params.childSessionId, checkpoint.binding.childId);
  assert.equal(finishes[0].params.childSessionId, checkpoint.binding.childId);
  assert.equal(finishes[0].params.stopReason, completed ? 'completed' : 'error');
  assert.equal(await readFile(target, 'utf8'), scenario.content ?? 'ORIGINAL\n');
  closing = true; subscription.close(); await pump; pump = undefined; await harness.close(); harness = undefined;
  const files = (await readdir(join(f.root, 'home/sessions'), { recursive: true })).filter(file => file.endsWith('.jsonl'));
  const logs = await Promise.all(files.map(file => readFile(join(f.root, 'home/sessions', file), 'utf8')));
  const children = logs.filter(content => JSON.parse(content.split('\n')[0]).parentSession === parentId);
  assert.equal(children.length, 1);
  const { parseSessionLog } = await import(pathToFileURL(f.native.resolve('@deepseek-ai/dsh-llm-replay')).href);
  const events = parseSessionLog(children[0]);
  assert.deepEqual(events.filter(event => event.type === 'turn/end').map(event => event.data.reason.kind), scenario.progress ? ['error', 'error', completed ? 'completed' : 'error'] : ['error', 'error']);
  assert.deepEqual(events.filter(event => event.type === 'tool/call').map(event => event.data.name), scenario.content === undefined ? [] : ['read', 'write']);
  if (!completed) {
    const finalText = JSON.stringify(finalRequest.messages);
    assert.match(finalText, /Final error: SERVER \(HTTP 503\)/);
    assert.ok(finalText.includes(`Recovery attempts: 1 in failure episode ${scenario.progress ? 1 : 0} (limit: 1)`));
    assert.ok(finalText.includes(`Committed work: ${scenario.progress ? 1 : 0} verified substantive text checkpoint`));
    assert.match(finalText, /Remaining work/);
  }
  assert.deepEqual(errors, []);
});
