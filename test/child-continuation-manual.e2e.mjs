// Explicit opt-in real CLI acceptance for manual controls competing with a reserved recovery.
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
    { type: 'message_start', message: { id: 'manual-acceptance-response', model: 'deepseek-v4-flash', usage: { input_tokens: 3, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: content },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: stopReason }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

async function barrier(file) {
  if (!existsSync(file)) await new Promise((resolve, reject) => {
    const observer = watch(dirname(file), check);
    const timeout = setTimeout(() => finish(new Error('The real manual-control storage barrier was not reached.')), 20_000);
    function finish(error) { clearTimeout(timeout); observer.close(); error ? reject(error) : resolve(); }
    function check() { if (existsSync(file)) finish(); }
    observer.once('error', finish); check();
  });
  return JSON.parse(await readFile(file, 'utf8'));
}

for (const action of ['continue', 'interrupt']) test(`real manual ${action} supersedes a reserved rate-limit recovery without another automatic input`, { timeout: 60_000 }, async t => {
  const f = await builtHostFixture(process.env.AGENTDECK_NATIVE_SOURCE_ROOT);
  const reserved = join(f.root, 'reserved.json'), releaseReserved = join(f.root, 'release-reserved');
  const final = join(f.root, 'settled.json'), releaseFinal = join(f.root, 'release-settled');
  const patch = join(f.root, 'manual.patch.yml');
  const controlRequested = Promise.withResolvers();
  let harness, server, subscription, pump, closing = false, childId;
  let parentCalls = 0, childCalls = 0;
  const notifications = [], errors = [], parentRequests = [];
  t.after(async () => {
    closing = true;
    try {
      await writeFile(releaseReserved, 'release'); await writeFile(releaseFinal, 'release');
      subscription?.close(); await pump; await harness?.close();
    } finally {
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
      let content, stop = 'end_turn';
      if (JSON.stringify(body.system).includes('AGENTDECK_MANUAL_MARKER')) {
        childCalls++;
        if (childCalls === 1) {
          response.writeHead(429, { 'content-type': 'application/json', 'retry-after': '3600' });
          response.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'deterministic temporary rate limit' } })); return;
        }
        content = { type: 'text', text: 'CHILD_EXPLICITLY_CONTINUED' };
      } else {
        parentRequests.push(body); parentCalls++;
        if (parentCalls === 1) {
          content = { type: 'tool_use', id: 'start-manual-reader', name: 'scene_agent_start', input: { role: 'bounded-reader', prompt: 'Complete the original bounded read task.', description: 'manual recovery race acceptance' } }; stop = 'tool_use';
        } else if (parentCalls === 3) {
          assert.ok(childId);
          content = { type: 'tool_use', id: 'explicit-child-control', name: 'scene_agent_control', input: { action, childId, ...(action === 'continue' ? { message: 'EXPLICIT_MANUAL_CONTINUATION: preserve the original task and model.' } : {}) } }; stop = 'tool_use';
          controlRequested.resolve();
        } else content = { type: 'text', text: parentCalls === 2 ? 'PARENT_INITIAL_IDLE' : 'PARENT_CONTROL_FINISHED' };
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' }); response.end(frame(content, stop));
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  await mkdir(join(f.root, '.acceptance-roles'));
  await writeFile(join(f.root, '.acceptance-roles/reader.yaml'), 'schemaVersion: 3\nid: bounded-reader\nextends: reader\ninstructions: AGENTDECK_MANUAL_MARKER\n');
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
      { id: 'storage-ack-barrier', name: pathToFileURL(storageBarrier).href, config: { root: join(f.root, 'checkpoint-medium'), barriers: [{ entered: reserved, release: releaseReserved, phase: 'reserved' }, { entered: final, release: releaseFinal, phase: 'settled' }] } },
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
  const parentId = `manual-parent-${action}`;
  subscription = harness.client.subscribeSessionTree(parentId);
  pump = (async () => { try { for await (const notice of subscription) notifications.push(notice); } catch (error) { if (!closing) errors.push(String(error)); } })();
  assert.equal((await harness.session(parentId).run('Start the bounded-reader and wait for its original task.')).finalResponse, 'PARENT_INITIAL_IDLE');
  const reservation = await barrier(reserved);
  childId = reservation.binding.childId;
  assert.equal(reservation.continuations, 1);
  assert.ok(reservation.attempt.notBefore > Date.now() + 3_500_000);
  assert.equal(childCalls, 1); assert.equal(parentCalls, 2);
  assert.equal(notifications.filter(row => row.method === 'subagent.finished').length, 0);
  const manual = harness.session(parentId).run(`Explicitly ${action} the same existing child; do not start another task.`);
  void manual.catch(() => {});
  await controlRequested.promise;
  await writeFile(releaseReserved, 'release');
  const settled = await barrier(final);
  assert.equal(settled.binding.childId, childId);
  assert.equal(settled.continuations, 1, 'manual controls must not replenish the reserved episode budget');
  assert.equal(settled.episode, 0);
  assert.equal(settled.final.kind, action === 'continue' ? 'completed' : 'aborted');
  assert.equal(childCalls, action === 'continue' ? 2 : 1);
  assert.equal(notifications.filter(row => row.method === 'subagent.finished').length, 0);
  let waitFinished = false;
  const waiting = harness.client.request('session/wait', { sessionId: parentId }).then(value => { waitFinished = true; return value; });
  void waiting.catch(() => {});
  await harness.client.request('session/working-directory/get', { sessionId: parentId });
  assert.equal(waitFinished, false);
  await writeFile(releaseFinal, 'release'); await Promise.all([manual, waiting]);
  const starts = notifications.filter(row => row.method === 'subagent.started'), finishes = notifications.filter(row => row.method === 'subagent.finished');
  assert.equal(starts.length, 1); assert.equal(finishes.length, 1);
  assert.equal(starts[0].params.childSessionId, childId); assert.equal(finishes[0].params.childSessionId, childId);
  assert.equal(finishes[0].params.stopReason, settled.final.kind);
  closing = true; subscription.close(); await pump; pump = undefined; await harness.close(); harness = undefined;
  const files = (await readdir(join(f.root, 'home/sessions'), { recursive: true })).filter(file => file.endsWith('.jsonl'));
  const logs = await Promise.all(files.map(file => readFile(join(f.root, 'home/sessions', file), 'utf8')));
  const children = logs.filter(content => JSON.parse(content.split('\n')[0]).parentSession === parentId);
  assert.equal(children.length, 1);
  const { parseSessionLog } = await import(pathToFileURL(f.native.resolve('@deepseek-ai/dsh-llm-replay')).href);
  const childEvents = parseSessionLog(children[0]);
  assert.equal(childEvents.filter(event => event.type === 'agent/inbox/spliced').flatMap(event => event.data.inserted ?? []).filter(message => message.id === reservation.attempt.messageId).length, 0, 'a superseded automatic reservation must never be inserted');
  assert.equal(childEvents.filter(event => event.type === 'user/message' && JSON.stringify(event.data.content).includes('EXPLICIT_MANUAL_CONTINUATION')).length, action === 'continue' ? 1 : 0);
  const parentLog = logs.find(content => JSON.parse(content.split('\n')[0]).id === parentId);
  const parentEvents = parseSessionLog(parentLog);
  assert.equal(parentEvents.filter(event => event.type === 'user/message' && event.data.source?.kind === 'subagent-settled').length, 1);
  assert.equal(parentRequests.filter(body => body.messages.some(message => message.content?.some?.(block => block.type === 'tool_result' && block.tool_use_id === 'explicit-child-control' && block.is_error === true))).length, 0);
  assert.deepEqual(errors, []);
});
