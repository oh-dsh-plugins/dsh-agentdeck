// Opt-in actual CLI acceptance for an owner leaving during a reserved recovery.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createServer } from 'node:http';
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { existsSync, watch } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { builtHostFixture } from '../scripts/fixture-built-host.mjs';

function frame(content, stopReason = 'end_turn') {
  return [
    { type: 'message_start', message: { id: 'owner-exit-response', model: 'deepseek-v4-flash', usage: { input_tokens: 3, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: content },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: stopReason }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

async function barrier(file) {
  if (!existsSync(file)) await new Promise((resolve, reject) => {
    const observer = watch(dirname(file), check);
    const timeout = setTimeout(() => finish(new Error('The owner-exit reservation barrier was not reached.')), 20_000);
    function finish(error) { clearTimeout(timeout); observer.close(); error ? reject(error) : resolve(); }
    function check() { if (existsSync(file)) finish(); }
    observer.once('error', finish); check();
  });
  return JSON.parse(await readFile(file, 'utf8'));
}

for (const sdk of ['typescript', 'python']) test(`${sdk} real owner shutdown drains a reserved recovery and explicit later resume does not revive its automatic input`, { timeout: 60_000 }, async t => {
  const f = await builtHostFixture(process.env.AGENTDECK_NATIVE_SOURCE_ROOT);
  const entered = join(f.root, 'reserved.json'), release = join(f.root, 'release-reserved');
  const patch = join(f.root, 'owner-exit.patch.yml'), observed = join(f.root, 'observed.json');
  const parentId = 'owner-exit-parent';
  const replay = process.env.AGENTDECK_OWNER_EXIT_REPLAY;
  const requests = join(f.root, 'requests.jsonl'), consumed = join(f.root, 'consumed.json');
  let harness, server, subscription, pump, pythonProcess, pythonExit, closing = false, parentCalls = 0, childCalls = 0;
  const notifications = [], errors = [], unexpectedNetwork = [];
  const updateCounts = async () => {
    if (!replay) return;
    const rows = (await readFile(requests, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    parentCalls = rows.filter(row => row.sessionId === parentId).length;
    childCalls = rows.length - parentCalls;
  };
  t.after(async () => {
    closing = true;
    try {
      await writeFile(release, 'release'); subscription?.close(); await pump; await harness?.close();
      if (pythonProcess && pythonProcess.exitCode === null && pythonProcess.signalCode === null) pythonProcess.kill('SIGTERM');
      await pythonExit;
    }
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
    if (replay) {
      unexpectedNetwork.push(`${request.method} ${request.url}`);
      response.writeHead(500); response.end('Recorded replay must own every model stream.'); return;
    }
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      let content, stop = 'end_turn';
      if (JSON.stringify(body.system).includes('AGENTDECK_OWNER_EXIT_MARKER')) {
        childCalls++;
        response.writeHead(429, { 'content-type': 'application/json', 'retry-after': '3600' });
        response.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'deterministic owner-exit rate limit' } })); return;
      }
      parentCalls++;
      if (parentCalls === 1) {
        content = { type: 'tool_use', id: 'start-owner-exit-reader', name: 'scene_agent_start', input: { role: 'bounded-reader', prompt: 'Finish this bounded task without creating another child.', description: 'owner exit acceptance' } }; stop = 'tool_use';
      } else content = { type: 'text', text: 'PARENT_IDLE' };
      response.writeHead(200, { 'content-type': 'text/event-stream' }); response.end(frame(content, stop));
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  await mkdir(join(f.root, '.acceptance-roles'));
  await writeFile(join(f.root, '.acceptance-roles/reader.yaml'), 'schemaVersion: 3\nid: bounded-reader\nextends: reader\ninstructions: AGENTDECK_OWNER_EXIT_MARKER\n');
  const storageBarrier = join(f.packageRoot, 'storage-barrier.mjs');
  await cp(new URL('./fixtures/continuation-storage-barrier.mjs', import.meta.url), storageBarrier);
  const probe = join(f.packageRoot, 'replay-probe.mjs');
  const resumePatch = join(f.root, 'owner-resume.patch.yml');
  if (replay) {
    assert.ok(isAbsolute(replay));
    await cp(new URL('./fixtures/continuation-replay-probe.mjs', import.meta.url), probe);
  }
  await writeFile(patch, JSON.stringify([
    { id: 'session-log-deepseek', disabled: true }, { id: 'plugin-package-inventory-deepseek', disabled: true },
    { id: 'llm-deepseek', config: { retryPolicy: { mode: 'normal', maxRetries: 0 } } },
    { id: 'skill-filesystem', config: { includeDefaultRoots: false } },
    { id: 'session-persistence-jsonl', config: { root: join(f.root, 'home/sessions'), compression: 'none' } },
    { id: 'storage-domain', config: { backend: 'json', routes: { dsh_agentdeck: 'agentdeck-acceptance-json' } } },
    { insert: [
      { id: 'acceptance-agent-presets', name: pathToFileURL(f.native.resolve('@deepseek-ai/dsh-agent-preset-registry')).href, config: { default: 'acceptance-root' } },
      ...(replay ? [{ id: 'recorded-model-replay', name: pathToFileURL(probe).href, config: { requests, consumed, replay: { file: join(replay, sdk, 'session.v4.jsonl'), childFiles: [join(replay, sdk, 'session.1.v4.jsonl')] } } }] : []),
      { id: 'storage-ack-barrier', name: pathToFileURL(storageBarrier).href, config: { root: join(f.root, 'checkpoint-medium'), entered, release, observed, phase: 'reserved' } },
      { id: 'agentdeck-acceptance', name: pathToFileURL(join(f.packageRoot, 'lib/index.js')).href, config: { projectConfigDirectory: '.acceptance-roles' } },
    ] },
  ]));
  const { DeepSeekHarness } = await import(pathToFileURL(f.native.resolve('@deepseek-ai/dsh-sdk-client')).href);
  const rows = JSON.parse(await readFile(patch, 'utf8'));
  rows.find(row => row.insert).insert = rows.find(row => row.insert).insert.filter(row => row.id !== 'recorded-model-replay');
  await writeFile(resumePatch, JSON.stringify(rows));
  const options = {
    dshBin: f.cli, profile: 'sdk', dshHome: join(f.root, 'home'), cwd: f.root, processCwd: f.root, patches: [patch],
    env: { PATH: process.env.PATH, HOME: f.root, LANG: 'en_US.UTF-8', TZ: 'Asia/Shanghai', DSH_PRIMARY_RUNTIME: '', DSH_AGENTS_HOME: join(f.root, 'agents'), ...(replay ? { DSH_SNAPSHOT: 'replay' } : {}), DEEPSEEK_API_KEY: 'keyless-agentdeck-acceptance', DEEPSEEK_BASE_URL: `http://127.0.0.1:${server.address().port}` },
    initializeTimeoutMs: 20_000, requestTimeoutMs: 20_000,
  };
  const makeHarness = (resume = false) => new DeepSeekHarness({ ...options, patches: [resume ? resumePatch : patch] });
  const { parseSessionLog } = await import(pathToFileURL(f.native.resolve('@deepseek-ai/dsh-llm-replay')).href);
  const task = replay ? parseSessionLog(await readFile(join(replay, sdk, 'session.v4.jsonl'), 'utf8')).find(event => event.type === 'user/message' && event.data.source.kind === 'user').data.content.map(block => block.text).join('') : 'Start the original bounded-reader task.';
  let reserved, childId;
  if (sdk === 'python') {
    assert.ok(f.pythonSdk, 'Select the matching official Python SDK source for installed-host acceptance.');
    const configuration = join(f.root, 'python-owner-exit.json'), sdkSource = f.pythonSdk;
    await writeFile(configuration, JSON.stringify({ cli: f.cli, home: options.dshHome, cwd: f.root, patch, resume_patch: resumePatch, env: options.env, sdk_source: sdkSource, parent_id: parentId, task }));
    let diagnostics = '';
    pythonProcess = spawn('python3', [fileURLToPath(new URL('./fixtures/continuation-python-owner-exit.py', import.meta.url)), configuration], { cwd: f.root, env: { ...options.env, PYTHONPATH: sdkSource }, stdio: ['pipe', 'pipe', 'pipe'] });
    pythonProcess.stderr.setEncoding('utf8'); pythonProcess.stderr.on('data', text => { diagnostics += text; });
    pythonExit = new Promise((resolve, reject) => { pythonProcess.once('error', reject); pythonProcess.once('exit', (code, signal) => resolve({ code, signal })); });
    let waiting = false, closed = false, done = false;
    for await (const line of createInterface({ input: pythonProcess.stdout })) {
      const message = JSON.parse(line);
      if (message.kind === 'waiting') {
        waiting = true;
        reserved = await barrier(entered); childId = reserved.binding.childId;
        await updateCounts(); assert.equal(childCalls, 1); assert.equal(parentCalls, 2);
        assert.equal(reserved.continuations, 1);
        assert.ok(reserved.attempt.notBefore > Date.now() + 3_500_000);
        pythonProcess.stdin.end('close\n');
      }
      if (message.kind === 'closing') {
        assert.equal(waiting, true);
        await writeFile(release, 'release'); closed = true;
      }
      if (message.kind === 'done') { done = true; notifications.push(...message.notifications); }
    }
    assert.deepEqual(await pythonExit, { code: 0, signal: null }, diagnostics);
    assert.equal(closed && done, true, diagnostics);
  } else {
  harness = makeHarness(); await harness.start();
  subscription = harness.client.subscribeSessionTree(parentId);
  pump = (async () => { try { for await (const notice of subscription) notifications.push(notice); } catch (error) { if (!closing) errors.push(String(error)); } })();
  assert.equal((await harness.session(parentId).run(task)).finalResponse, 'PARENT_IDLE');
  reserved = await barrier(entered); childId = reserved.binding.childId;
  await updateCounts();
  assert.equal(childCalls, 1); assert.equal(parentCalls, 2);
  assert.equal(reserved.continuations, 1);
  assert.ok(reserved.attempt.notBefore > Date.now() + 3_500_000);
  let waitFinished = false;
  const waiting = harness.client.request('session/wait', { sessionId: parentId }).then(
    value => { waitFinished = true; return { value }; },
    error => { waitFinished = true; return { error }; },
  );
  await harness.client.request('session/working-directory/get', { sessionId: parentId });
  assert.equal(waitFinished, false, 'the reserved child must keep the SDK tree wait open before shutdown');
  closing = true;
  const shutdown = harness.client.request('shutdown', undefined, 20_000);
  void shutdown.catch(() => {});
  // A subsequent public request proves shutdown admission before releasing the held write.
  await assert.rejects(harness.client.request('session/working-directory/get', { sessionId: parentId }), /SDK server is shutting down/);
  await writeFile(release, 'release');
  assert.deepEqual(await shutdown, {});
  const waitOutcome = await waiting;
  // A wait can observe the drained live tree before its root handle is disposed.
  if ('value' in waitOutcome) assert.deepEqual(waitOutcome.value, {});
  else assert.match(String(waitOutcome.error), /shutting down|disposed outside the server|closed/i);
  await harness.close(); harness = undefined; await pump; pump = undefined; subscription = undefined;
  assert.equal(childCalls, 1, 'leaving the owner must not start the reserved continuation');
  assert.equal(parentCalls, 2, 'shutdown must not wake the exiting parent with an intermediate failure');

  // Explicitly opening the same parent is allowed; it must not restart the ended child task.
  harness = makeHarness(true); await harness.start();
  await harness.client.request('session/resume', { sessionId: parentId });
  try { await harness.client.request('session/wait', { sessionId: parentId }, 5_000); }
  catch (error) {
    error.message += `\nOwner-exit checkpoint: ${JSON.stringify({ parentCalls, childCalls, reserved: reserved.attempt.messageId, checkpoint: JSON.parse(await readFile(observed, 'utf8')) })}`;
    throw error;
  }
  await harness.close(); harness = undefined;
  }
  await updateCounts();
  const logical = JSON.parse(await readFile(observed, 'utf8'));
  assert.equal(logical.phase, 'cancelled', 'owner shutdown must durably cancel before returning');
  assert.equal(logical.continuations, 1); assert.equal(logical.episode, 0);
  if (replay) assert.deepEqual(JSON.parse(await readFile(consumed, 'utf8')), { ok: true });
  assert.deepEqual(unexpectedNetwork, []);
  assert.equal(childCalls, 1, 'a later explicit parent resume must not revive automatic child execution');
  assert.equal(parentCalls, 2, 'owner shutdown and prompt-free parent resume must not cause an intermediate or duplicate parent wake');
  const files = (await readdir(join(f.root, 'home/sessions'), { recursive: true })).filter(file => file.endsWith('.jsonl'));
  const logs = await Promise.all(files.map(file => readFile(join(f.root, 'home/sessions', file), 'utf8')));
  const children = logs.filter(content => JSON.parse(content.split('\n')[0]).parentSession === parentId);
  assert.equal(children.length, 1);
  assert.equal(JSON.parse(children[0].split('\n')[0]).id, childId);
  const childEvents = parseSessionLog(children[0]);
  assert.equal(childEvents.filter(event => event.type === 'agent/inbox/spliced').flatMap(event => event.data.inserted ?? []).filter(message => message.id === reserved.attempt.messageId).length, 0);
  assert.equal(notifications.filter(row => row.method === 'subagent.started').length, 1);
  assert.equal(notifications.filter(row => row.method === 'subagent.finished').length, 0);
  assert.deepEqual(errors, []);
  if (process.env.AGENTDECK_OWNER_EXIT_CAPTURE) {
    assert.ok(isAbsolute(process.env.AGENTDECK_OWNER_EXIT_CAPTURE));
    const target = join(process.env.AGENTDECK_OWNER_EXIT_CAPTURE, sdk);
    await mkdir(target); // Never overwrite an existing capture.
    await cp(join(f.root, 'home/sessions'), join(target, 'sessions'), { recursive: true, force: false, errorOnExist: true });
    await writeFile(join(target, 'projection.json'), JSON.stringify({ sdk, cwd: f.root, initialResponse: 'PARENT_IDLE', notifications, parentCalls, childCalls, parentVisibleFinals: 0, logical }, null, 2), { flag: 'wx' });
  }
});
