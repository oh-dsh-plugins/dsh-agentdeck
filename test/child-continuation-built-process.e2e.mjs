// Explicit opt-in built CLI/Loader acceptance; never counted as an ordinary-host fixture.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { existsSync, watch } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { builtHostFixture } from '../scripts/fixture-built-host.mjs';

const selected = process.env.AGENTDECK_NATIVE_SOURCE_ROOT ?? process.env.AGENTDECK_NATIVE_HOST_ROOT;

test('built dsh SDK profile loads the actual AgentDeck artifact and exposes its tools to the real model request', { timeout: 60_000 }, async t => {
  assert.ok(selected, 'Select an explicit native source or receipt-bound isolated host; do not turn a missing prerequisite into acceptance.');
  const f = await builtHostFixture(selected);
  let harness;
  let server;
  t.after(async () => {
    try { await harness?.close(); } finally {
      try { if (server?.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
      finally { await f.close(); }
    }
  });
  const requests = [];
  server = createServer((request, response) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      const events = [
        { type: 'message_start', message: { id: 'agentdeck-loader-response', model: 'deepseek-v4-flash', usage: { input_tokens: 3, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'LOADER_READY' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
        { type: 'message_stop' },
      ];
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const patch = join(f.root, 'agentdeck.patch.yml');
  const diagnostic = join(f.root, 'loader-state.json');
  const probe = join(f.root, 'loader-probe.mjs');
  await writeFile(probe, `import { writeFileSync } from 'node:fs';\nexport const inject = ['loader'];\nexport function apply(ctx) { ctx.on('agent/created', () => writeFileSync(${JSON.stringify(diagnostic)}, JSON.stringify({ services: Object.fromEntries(${JSON.stringify(['tools', 'subagents', 'agents', 'agentPresets', 'llm', 'sessionQuery', 'storageDomain', 'workingDirectory', 'systemPrompt'])}.map(name => [name, !!ctx.get(name)])), unloaded: [...ctx.loader.entries()].filter(entry => entry.fiber === undefined && !entry.disabled).map(entry => entry.options.name) }))); }\n`);
  await writeFile(patch, JSON.stringify([
    { id: 'session-log-deepseek', disabled: true },
    { id: 'plugin-package-inventory-deepseek', disabled: true },
    // sdk does not ship the optional preset registry; mount the real public dependency,
    // not a stand-in for AgentDeck's required service.
    { insert: [{ id: 'acceptance-agent-presets', name: pathToFileURL(f.native.resolve('@deepseek-ai/dsh-agent-preset-registry')).href, config: { default: 'acceptance-root' } }, { id: 'agentdeck-acceptance', name: pathToFileURL(join(f.packageRoot, 'lib/index.js')).href }, { id: 'loader-probe', name: pathToFileURL(probe).href }] },
  ]));
  const { DeepSeekHarness } = await import(pathToFileURL(f.native.resolve('@deepseek-ai/dsh-sdk-client')).href);
  harness = new DeepSeekHarness({
    dshBin: f.cli, profile: 'sdk', dshHome: join(f.root, 'home'), cwd: f.root, processCwd: f.root, patches: [patch],
    env: { PATH: process.env.PATH, HOME: f.root, LANG: 'en_US.UTF-8', DSH_PRIMARY_RUNTIME: '', DSH_AGENTS_HOME: join(f.root, 'agents'), DEEPSEEK_API_KEY: 'keyless-agentdeck-acceptance', DEEPSEEK_BASE_URL: `http://127.0.0.1:${server.address().port}` },
    initializeTimeoutMs: 20_000, requestTimeoutMs: 25_000,
  });
  const result = await harness.run('Reply LOADER_READY without using tools.');
  assert.equal(result.finalResponse, 'LOADER_READY');
  assert.equal(result.finishReason, 'completed');
  assert.equal(requests.length, 1);
  assert.ok(requests[0].tools.some(tool => tool.name === 'scene_agent_start'), `actual Loader entry must publish the model-facing AgentDeck tool; observed=${JSON.stringify(requests[0].tools.map(tool => ({ name: tool.name, function: tool.function?.name })))}; guidance=${JSON.stringify(requests[0].system).includes('AgentDeck provides')}; loader=${await readFile(diagnostic, 'utf8')}`);
  assert.ok(requests[0].tools.some(tool => tool.name === 'scene_agent_catalog'));
});

function messagesFrame(content, stopReason = 'end_turn') {
  return [
    { type: 'message_start', message: { id: 'bounded-recovery-model', model: 'deepseek-v4-flash', usage: { input_tokens: 3, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: content },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: stopReason }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

function assertInterruptReceipt(body) {
  const receipt = body.messages.flatMap(message => Array.isArray(message.content) ? message.content : []).find(content => content.type === 'tool_result' && content.tool_use_id === 'interrupt-bounded-reader');
  assert.ok(receipt, 'the actual parent request must contain the interrupt tool receipt');
  assert.notEqual(receipt.is_error, true, JSON.stringify(receipt));
  const text = typeof receipt.content === 'string' ? receipt.content : receipt.content.map(block => block.text ?? '').join('\n');
  assert.match(text, /"interrupted"\s*:\s*true/);
}

async function readBarrier(file, signal) {
  if (!existsSync(file)) await new Promise((resolve, reject) => {
    const observer = watch(dirname(file), check);
    const timeout = setTimeout(() => finish(new Error(`Storage barrier was never reached: ${file}`)), 20_000);
    const abort = () => finish(signal.reason ?? new Error('Barrier observation canceled.'));
    function finish(error) { clearTimeout(timeout); observer.close(); signal?.removeEventListener('abort', abort); error ? reject(error) : resolve(); }
    function check() { if (existsSync(file)) finish(); }
    observer.once('error', finish);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort(); else check();
  });
  return JSON.parse(await readFile(file, 'utf8'));
}

for (const { crash, phase, sdk, interruptCrash, exhausted = false, uncertainAck = false } of [{ crash: false, phase: 'reserved' }, { crash: true, phase: 'reserved' }, { crash: true, phase: 'continuing' }, { crash: false, phase: 'continuing', uncertainAck: true }, { crash: false, phase: 'settled' }, { crash: true, phase: 'settled' }, { crash: false, phase: 'reserved', sdk: 'python' }, { crash: false, phase: 'continuing', interruptCrash: true }, { crash: false, phase: 'reserved', exhausted: true }, { crash: false, phase: 'reserved', sdk: 'python', exhausted: true }]) test(exhausted
  ? `public ${sdk === 'python' ? 'Python' : 'TypeScript'} SDK exposes one final failure report after same-child recovery exhaustion`
  : uncertainAck
  ? 'uncertain real storage acknowledgement reconciles one admitted continuation without another input or final notice'
  : interruptCrash
  ? 'interrupt acknowledgement waits for the native cancellation checkpoint and SIGKILL cannot revive the canceled continuation'
  : sdk === 'python'
  ? 'public Python SDK waits through the real durable reservation and receives one same-child completion'
  : crash
    ? phase === 'settled'
      ? 'SIGKILL after durable final admission consumes one existing notice without reviving the child'
      : phase === 'continuing'
        ? 'SIGKILL after native continuation admission but before acknowledgement resumes the original input once'
        : 'SIGKILL after durable reservation resumes the original child without replaying its initial task'
  : phase === 'settled'
    ? 'real SDK wait includes final acknowledgement after the child execution resource is disposed'
    : 'real SDK wait stays open through a durable recovery checkpoint and parent receives one same-child final result', { timeout: 60_000 }, async t => {
  const f = await builtHostFixture(selected);
  let harness, server, subscription, pump, pythonProcess, pythonExit;
  let closing = false;
  const captureRoot = process.env.AGENTDECK_RECORD_CAPTURE;
  const finalMarker = exhausted ? 'Automatic recovery stopped: episode-exhausted.' : 'CHILD_RECOVERED';
  let captured;
  if (captureRoot) {
    assert.ok(isAbsolute(captureRoot), 'Recording capture requires an explicit absolute output directory.');
    assert.ok(!crash && !interruptCrash && phase === 'reserved', 'Capture only the explicitly selected reservation-based recorded scenarios.');
  }
  const entered = join(f.root, `${phase}.json`);
  const release = join(f.root, `release-${phase}`);
  const warmupRelease = join(f.root, 'release-warmup');
  const disposed = join(f.root, 'disposed-agents.txt');
  const cancellationRelease = join(f.root, 'release-cancellation-write');
  const cancellationEntered = join(f.root, 'cancellation-write.json');
  const cancellationArmed = join(f.root, 'arm-cancellation-write');
  const cancellationTrace = join(f.root, 'cancellation-trace.jsonl');
  const controlStarted = join(f.root, 'control-started.json');
  const observedState = join(f.root, 'logical-state.json');
  const controlReply = Promise.withResolvers();
  let controlledChildId;
  const notifications = [], requests = [], errors = [];
  t.after(async () => {
    closing = true;
    try {
      await writeFile(release, 'release');
      await writeFile(warmupRelease, 'release');
      await writeFile(cancellationRelease, 'release');
      if (pythonProcess?.exitCode === null) pythonProcess.kill('SIGTERM');
      await pythonExit;
      subscription?.close(); await pump;
      await harness?.close();
      if (captureRoot && captured) {
        const destination = join(captureRoot, sdk ?? 'typescript');
        await mkdir(destination);
        await cp(join(f.root, 'home/sessions'), join(destination, 'sessions'), { recursive: true });
        await writeFile(join(destination, 'projection.json'), JSON.stringify({ ...captured, cwd: f.root }) + '\n', { flag: 'wx' });
      }
    } finally {
      try { if (server?.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
      finally { await f.close(); }
    }
  });
  let parentCalls = 0, childCalls = 0;
  server = createServer((request, response) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      if (request.method === 'GET' && request.url?.endsWith('/models')) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ object: 'list', data: [{ id: 'deepseek-v4-flash', object: 'model' }] }));
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const child = JSON.stringify(body.system).includes('AGENTDECK_BOUNDED_CHILD_MARKER');
      requests.push({ child, body });
      if (child && (++childCalls === 1 || exhausted)) {
        response.writeHead(503, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'deterministic temporary child model outage' } }));
        return;
      }
      let content;
      let stop = 'end_turn';
      if (child) content = { type: 'text', text: 'CHILD_RECOVERED' };
      else if (parentCalls++ === 0) {
        content = { type: 'tool_use', id: 'start-bounded-reader', name: 'scene_agent_start', input: { role: 'bounded-reader', prompt: 'Finish the bounded read task.', description: 'bounded recovery acceptance' } };
        stop = 'tool_use';
      } else if (interruptCrash && parentCalls === 3) {
        content = { type: 'tool_use', id: 'interrupt-bounded-reader', name: 'scene_agent_control', input: { childId: controlledChildId, action: 'interrupt' } };
        stop = 'tool_use';
      } else if (interruptCrash && parentCalls === 4) {
        // The successful control receipt has reached the real parent model;
        // hold this external response so SIGKILL is immediately after that receipt.
        controlReply.resolve(body);
        return;
      } else content = { type: 'text', text: parentCalls === 2 ? 'PARENT_INITIAL_IDLE' : 'PARENT_FINAL' };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(messagesFrame(content, stop));
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  await mkdir(join(f.root, '.acceptance-roles'));
  await writeFile(join(f.root, '.acceptance-roles/reader.yaml'), 'schemaVersion: 3\nid: bounded-reader\nextends: reader\ninstructions: AGENTDECK_BOUNDED_CHILD_MARKER\n');
  const barrier = join(f.packageRoot, 'storage-barrier.mjs');
  await cp(new URL('./fixtures/continuation-storage-barrier.mjs', import.meta.url), barrier);
  const sessionBarrier = join(f.packageRoot, 'session-write-barrier.mjs');
  if (interruptCrash) await cp(new URL('./fixtures/continuation-session-write-barrier.mjs', import.meta.url), sessionBarrier);
  const patch = join(f.root, 'recovery.patch.yml');
  const diagnostic = join(f.root, 'recovery-loader-state.json');
  const probe = join(f.root, 'recovery-loader-probe.mjs');
  await writeFile(probe, `import { appendFileSync, writeFileSync } from 'node:fs';\nexport const inject = ['loader'];\nexport function apply(ctx) { ctx.on('agent/created', ({ agent }) => writeFileSync(${JSON.stringify(diagnostic)}, JSON.stringify({ pending: [...agent.inbox.nextTurn, ...agent.inbox.nextStep].map(message => message.id), services: Object.fromEntries(${JSON.stringify(['tools', 'subagents', 'agents', 'agentPresets', 'llm', 'sessionQuery', 'storage', 'storageDomain', 'workingDirectory', 'systemPrompt'])}.map(name => [name, !!ctx.get(name)])) }))); ctx.on('agent/disposed', ({ agent }) => appendFileSync(${JSON.stringify(disposed)}, agent.id + String.fromCharCode(10))); }\n`);
  await writeFile(patch, JSON.stringify([
    { id: 'session-log-deepseek', disabled: true },
    { id: 'plugin-package-inventory-deepseek', disabled: true },
    { id: 'llm-deepseek', config: { retryPolicy: { mode: 'normal', maxRetries: 0 } } },
    ...(captureRoot ? [
      { id: 'skill-filesystem', config: { includeDefaultRoots: false } },
      { id: 'session-persistence-jsonl', config: { root: join(f.root, 'home/sessions'), compression: 'none' } },
    ] : []),
    { id: 'storage-domain', config: { backend: 'json', routes: { dsh_agentdeck: 'agentdeck-acceptance-json' } } },
    { insert: [
      { id: 'acceptance-agent-presets', name: pathToFileURL(f.native.resolve('@deepseek-ai/dsh-agent-preset-registry')).href, config: { default: 'acceptance-root' } },
      ...(interruptCrash ? [{ id: 'session-write-barrier', name: pathToFileURL(sessionBarrier).href, config: { checkpoint: entered, armed: cancellationArmed, entered: cancellationEntered, release: cancellationRelease, controlStarted, trace: cancellationTrace } }] : []),
      { id: 'storage-ack-barrier', name: pathToFileURL(barrier).href, config: { root: join(f.root, 'checkpoint-medium'), observed: observedState, barriers: [
        ...(phase === 'settled' ? [{ phase: 'reserved', entered: join(f.root, 'warmup.json'), release: warmupRelease }] : []),
        { entered, release, phase, ...(uncertainAck ? { rejectAfterRelease: true } : {}) },
      ] } },
      { id: 'recovery-loader-probe', name: pathToFileURL(probe).href },
      { id: 'agentdeck-acceptance', name: pathToFileURL(join(f.packageRoot, 'lib/index.js')).href, config: { projectConfigDirectory: '.acceptance-roles' } },
    ] },
  ]));
  const { DeepSeekHarness } = await import(pathToFileURL(f.native.resolve('@deepseek-ai/dsh-sdk-client')).href);
  const options = {
    dshBin: f.cli, profile: 'sdk', dshHome: join(f.root, 'home'), cwd: f.root, processCwd: f.root, patches: [patch],
    env: { PATH: process.env.PATH, HOME: f.root, LANG: 'en_US.UTF-8', DSH_PRIMARY_RUNTIME: '', DSH_AGENTS_HOME: join(f.root, 'agents'), DEEPSEEK_API_KEY: 'keyless-agentdeck-acceptance', DEEPSEEK_BASE_URL: `http://127.0.0.1:${server.address().port}` },
    initializeTimeoutMs: 20_000, requestTimeoutMs: 25_000,
  };
  const parentId = 'acceptance-bounded-parent';
  if (sdk === 'python') {
    const configuration = join(f.root, 'python-consumer.json');
    assert.ok(f.pythonSdk, 'Select the matching official Python SDK source for installed-host acceptance.');
    const sdkSource = f.pythonSdk;
    await writeFile(configuration, JSON.stringify({ cli: f.cli, home: options.dshHome, cwd: f.root, patch, env: options.env, sdk_source: sdkSource, parent_id: parentId }));
    const phases = Object.fromEntries(['initial', 'waiting', 'done'].map(kind => [kind, Promise.withResolvers()]));
    for (const gate of Object.values(phases)) void gate.promise.catch(() => {});
    let diagnostics = '';
    const observed = [];
    pythonProcess = spawn('python3', [fileURLToPath(new URL('./fixtures/continuation-python-consumer.py', import.meta.url)), configuration], { cwd: f.root, env: { ...options.env, PYTHONPATH: sdkSource }, stdio: ['ignore', 'pipe', 'pipe'] });
    pythonProcess.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk.toString('utf8')).slice(-8000); });
    createInterface({ input: pythonProcess.stdout }).on('line', line => {
      try { const value = JSON.parse(line); observed.push(value); phases[value.kind]?.resolve(value); }
      catch (error) { for (const gate of Object.values(phases)) gate.reject(error); }
    });
    pythonProcess.once('error', error => { for (const gate of Object.values(phases)) gate.reject(error); });
    pythonExit = new Promise(resolve => pythonProcess.once('close', code => {
      for (const gate of Object.values(phases)) gate.reject(new Error(`Python SDK consumer exited ${code}: ${diagnostics}`));
      resolve(code);
    }));
    assert.equal((await phases.initial.promise).final_response, 'PARENT_INITIAL_IDLE');
    const checkpoint = await readBarrier(entered);
    await phases.waiting.promise;
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(observed.some(row => row.kind === 'done'), false, 'Python SDK wait must remain pending at the held cut');
    assert.equal(childCalls, 1);
    assert.equal(parentCalls, 2);
    await writeFile(release, 'release');
    const result = await phases.done.promise;
    assert.equal(await pythonExit, 0, diagnostics);
    assert.equal(childCalls, 2);
    assert.equal(parentCalls, 3);
    const starts = result.notifications.filter(row => row.method === 'subagent.started');
    const finishes = result.notifications.filter(row => row.method === 'subagent.finished');
    assert.equal(starts.length, 1);
    assert.equal(finishes.length, 1);
    assert.equal(starts[0].params.childSessionId, checkpoint.binding.childId);
    assert.equal(finishes[0].params.childSessionId, checkpoint.binding.childId);
    assert.equal(finishes[0].params.stopReason, exhausted ? 'error' : 'completed');
    const finalParent = requests.filter(row => !row.child).at(-1).body;
    const finalText = finalParent.messages.filter(message => message.role === 'user').flatMap(message => Array.isArray(message.content) ? message.content : [{ text: message.content }]).map(block => block.text ?? '').join('\n');
    assert.equal(finalText.split(finalMarker).length - 1, 1);
    if (exhausted) {
      assert.match(finalText, /Final error: SERVER \(HTTP 503\)/);
      assert.match(finalText, /Recovery attempts: 1 in failure episode 0 \(limit: 1\)/);
      assert.match(finalText, /Committed work: 0 verified substantive text checkpoint/);
      assert.match(finalText, /Remaining work:/);
    }
    captured = { sdk: 'python', notifications: result.notifications, parentCalls, childCalls, parentVisibleFinals: 1, initialResponse: 'PARENT_INITIAL_IDLE', logical: JSON.parse(await readFile(observedState, 'utf8')) };
    return;
  }
  harness = new DeepSeekHarness(options);
  await harness.start();
  subscription = harness.client.subscribeSessionTree(parentId);
  pump = (async () => {
    try { for await (const notification of subscription) notifications.push(notification); }
    catch (error) { if (!closing) errors.push(String(error)); }
  })();
  const initial = await harness.session(parentId).run('Start the bounded-reader child and then wait for its final result.');
  assert.equal(initial.finalResponse, 'PARENT_INITIAL_IDLE', JSON.stringify(initial));
  assert.ok(requests[0].body.tools.some(tool => tool.name === 'scene_agent_start'), `recovery composition must activate AgentDeck: ${await readFile(diagnostic, 'utf8')}`);
  const toolResults = requests.flatMap(row => row.body.messages ?? []).flatMap(message => Array.isArray(message.content) ? message.content : []).filter(content => content.type === 'tool_result');
  assert.ok(toolResults.length > 0, 'the real model must receive an actual start receipt');
  assert.equal(toolResults[0].is_error === true, false, JSON.stringify(toolResults[0]));
  if (phase === 'settled') {
    await readBarrier(join(f.root, 'warmup.json'));
    await writeFile(warmupRelease, 'parent initial turn is idle');
  }
  const checkpoint = await readBarrier(entered).catch(error => { throw new Error(`${error.message}; childCalls=${childCalls}; parentCalls=${parentCalls}; toolResults=${JSON.stringify(toolResults)}; notifications=${JSON.stringify(notifications.map(row => ({ method: row.method, params: row.method === 'subagent.finished' ? row.params : undefined })))}`); });
  assert.equal(checkpoint.parentId, parentId);
  assert.equal(checkpoint.phase, phase);
  assert.equal(checkpoint.continuations, 1);
  if (interruptCrash) {
    controlledChildId = checkpoint.binding.childId;
    await writeFile(cancellationArmed, 'arm only the original child');
    const interrupting = harness.session(parentId).run('Interrupt the original child now.');
    void interrupting.catch(() => {});
    assert.equal((await readBarrier(controlStarted)).childId, controlledChildId);
    await harness.client.request('session/working-directory/get', { sessionId: parentId });
    await writeFile(release, 'manual control has preempted the automatic review');
    const proofLifetime = new AbortController();
    try {
      const cancellation = await Promise.race([
        readBarrier(cancellationEntered, proofLifetime.signal),
        controlReply.promise.then(async body => {
          const receipts = body.messages.flatMap(message => Array.isArray(message.content) ? message.content : []).filter(content => content.type === 'tool_result');
          throw new Error(`Interrupt receipt bypassed the cancellation durability checkpoint: receipts=${JSON.stringify(receipts)}; trace=${existsSync(cancellationTrace) ? (await readFile(cancellationTrace, 'utf8')).slice(-8000) : 'missing'}`);
        }),
      ]);
      assert.equal(cancellation.childId, controlledChildId);
    } finally { proofLifetime.abort(new Error('Checkpoint observation completed.')); }
    await harness.client.request('session/working-directory/get', { sessionId: parentId });
    await new Promise(resolve => setTimeout(resolve, 100));
    if (parentCalls > 3) assertInterruptReceipt(await controlReply.promise);
    assert.equal(parentCalls, 3, 'successful interrupt receipt must not reach the parent model before the native cancellation checkpoint completes');
    assert.equal(childCalls, 1, 'the admitted but unacknowledged continuation must not execute');
    await writeFile(cancellationRelease, 'make cancellation durable');
    assertInterruptReceipt(await controlReply.promise);
    const pid = Number(await readFile(`${entered}.pid`, 'utf8'));
    assert.ok(Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid);
    const command = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
    assert.ok(command.includes(f.cli) && command.includes(patch), 'only the exact fixture CLI/patch may be killed');
    closing = true;
    const disconnected = assert.rejects(interrupting);
    process.kill(pid, 'SIGKILL');
    await disconnected;
    subscription.close(); await pump; await harness.close();
    harness = new DeepSeekHarness(options); await harness.start();
    await harness.resumeSession(parentId);
    await harness.client.request('session/wait', { sessionId: parentId });
    assert.equal(childCalls, 1, 'a canceled continuation must not be revived after an acknowledged interrupt and SIGKILL');
    const final = JSON.parse(await readFile(observedState, 'utf8'));
    assert.equal(final.phase, 'settled');
    assert.equal(final.final.kind, 'aborted');
    assert.equal(final.binding.childId, controlledChildId);
    assert.equal(final.continuations, 1);
    assert.equal(requests.filter(row => !row.child).some(row => JSON.stringify(row.body.messages).includes('CHILD_RECOVERED')), false);
    return;
  }
  if (phase === 'continuing' && !interruptCrash) {
    assert.equal(checkpoint.attempt.receipt.state, 'pending', 'the original managed input must already be durably admitted before owner acknowledgement');
  }
  if (phase === 'settled') {
    assert.ok((await readFile(disposed, 'utf8')).split('\n').includes(checkpoint.binding.childId), 'the final hold must be after the original execution resource is actually disposed');
    assert.equal(checkpoint.final.receipt.state, 'pending', 'the final input is durable but has not been consumed at this cut');
  }
  let waitEnded = false;
  let waiting = harness.client.request('session/wait', { sessionId: parentId }).then(value => { waitEnded = true; return value; });
  // A later public read on the same channel confirms the runtime can service
  // requests while the storage acknowledgement is held; this is not fast-success timing.
  await harness.client.request('session/working-directory/get', { sessionId: parentId });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(waitEnded, false, 'logical SDK wait must not complete in the idle recovery gap');
  assert.equal(childCalls, phase === 'settled' ? 2 : 1, 'model execution must respect the held recovery or final-admission cut');
  assert.equal(parentCalls, 2, 'intermediate child error must not wake the parent');
  assert.equal(notifications.filter(row => row.method === 'subagent.finished').length, 0);
  if (crash) {
    const pid = Number(await readFile(`${entered}.pid`, 'utf8'));
    assert.ok(Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid);
    const command = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
    assert.ok(command.includes(f.cli) && command.includes(patch), 'only the exact fixture CLI/patch process may be terminated');
    closing = true;
    const disconnected = assert.rejects(waiting, undefined, 'a killed transport cannot report logical completion');
    process.kill(pid, 'SIGKILL');
    await disconnected;
    subscription.close(); await pump;
    await harness.close();
    harness = new DeepSeekHarness(options);
    await harness.start();
    closing = false;
    subscription = harness.client.subscribeSessionTree(parentId);
    pump = (async () => {
      try { for await (const notification of subscription) notifications.push(notification); }
      catch (error) { if (!closing) errors.push(String(error)); }
    })();
    await harness.resumeSession(parentId);
    waiting = harness.client.request('session/wait', { sessionId: parentId });
  } else await writeFile(release, 'release');
  await waiting;
  if (uncertainAck) assert.equal(await readFile(`${entered}.rejected`, 'utf8'), 'after-durable-write', 'the actual storage acknowledgement must have failed, not merely been delayed');
  assert.equal(childCalls, 2, `native admission restart diagnostic=${await readFile(diagnostic, 'utf8')}; admitted=${JSON.stringify(checkpoint)}; latest=${await readFile(observedState, 'utf8')}; lifecycle=${JSON.stringify(notifications.filter(row => row.method === 'subagent.started' || row.method === 'subagent.finished'))}; parentCalls=${parentCalls}`);
  if (phase === 'continuing') {
    assert.equal(requests.filter(row => row.child && JSON.stringify(row.body.messages).includes(checkpoint.attempt.content)).length, 1, 'only one model request may consume the original admitted continuation after restart');
  }
  assert.equal(parentCalls, 3, `restored pending input diagnostic=${await readFile(diagnostic, 'utf8')}; final=${JSON.stringify(checkpoint.final)}`);
  const starts = notifications.filter(row => row.method === 'subagent.started');
  const finishes = notifications.filter(row => row.method === 'subagent.finished');
  assert.equal(starts.length, crash && phase !== 'settled' ? 2 : 1, 'only an unfinished execution may be reattached, without changing session identity');
  // SDK lifecycle notifications forward this process's events, not a durable replay.
  // Killing after the settled checkpoint but before native publication loses that
  // wire finish; the already-admitted parent notice must still be consumed once.
  const lostWireFinish = crash && phase === 'settled';
  assert.equal(finishes.length, lostWireFinish ? 0 : 1);
  assert.deepEqual([...new Set(starts.map(row => row.params.childSessionId))], [checkpoint.binding.childId]);
  const recoveredChild = requests.filter(row => row.child).at(-1).body;
  const childInput = recoveredChild.messages.filter(message => message.role === 'user').flatMap(message => Array.isArray(message.content) ? message.content : [{ text: message.content }]).map(block => block.text ?? '').join('\n');
  assert.equal((childInput.match(/Finish the bounded read task\./g) ?? []).length, 1, 'restoration must not append another copy of the original task');
  if (!lostWireFinish) {
    assert.equal(finishes[0].params.childSessionId, checkpoint.binding.childId);
    assert.equal(finishes[0].params.stopReason, exhausted ? 'error' : 'completed');
  }
  const finalParent = requests.filter(row => !row.child).at(-1).body;
  const visibleFinals = finalParent.messages.filter(message => message.role === 'user').flatMap(message => Array.isArray(message.content) ? message.content : [{ text: message.content }]).map(block => block.text ?? '').filter(text => text.includes(finalMarker));
  assert.equal(visibleFinals.length, 1, 'the real parent request sees exactly one final child message');
  assert.equal(visibleFinals[0].split(finalMarker).length - 1, 1);
  if (exhausted) {
    assert.match(visibleFinals[0], /Final error: SERVER \(HTTP 503\)/);
    assert.match(visibleFinals[0], /Recovery attempts: 1 in failure episode 0 \(limit: 1\)/);
    assert.match(visibleFinals[0], /Committed work: 0 verified substantive text checkpoint/);
    assert.match(visibleFinals[0], /Remaining work:/);
  }
  assert.deepEqual(errors, []);
  if (captureRoot) captured = { sdk: 'typescript', notifications, parentCalls, childCalls, parentVisibleFinals: 1, initialResponse: initial.finalResponse, logical: JSON.parse(await readFile(observedState, 'utf8')) };
});

for (const crash of [false, true]) test(crash
  ? 'SIGKILL after final admission preserves an uncertain external effect without replay or a second notice'
  : 'a real external effect with a failed tool receipt prevents same-child automatic replay after a transient model failure', { timeout: 60_000 }, async t => {
  const f = await builtHostFixture(selected);
  const entered = join(f.root, 'unknown-final.json'), release = join(f.root, 'release-unknown-final');
  const observed = join(f.root, 'unknown-logical.json'), patch = join(f.root, 'unknown-effect.patch.yml');
  let harness, server, subscription, pump, closing = false;
  let parentCalls = 0, childCalls = 0, externalEffects = 0;
  const notifications = [], errors = [];
  let failedToolReceipt;
  t.after(async () => {
    closing = true;
    try {
      await writeFile(release, 'release');
      subscription?.close(); await pump;
      await harness?.close();
    } finally {
      try { if (server?.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
      finally { await f.close(); }
    }
  });
  server = createServer((request, response) => {
    if (request.url === '/uncertain-effect') {
      // The outside service commits its effect, then loses the response. The tool
      // caller cannot infer non-effect from the resulting transport error.
      externalEffects++;
      response.writeHead(200, { 'content-type': 'text/plain', 'content-length': '1024' });
      response.flushHeaders();
      response.write('outside effect committed');
      response.destroy();
      return;
    }
    if (request.method === 'GET' && request.url?.endsWith('/models')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ object: 'list', data: [{ id: 'deepseek-v4-flash', object: 'model' }] }));
      return;
    }
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const child = JSON.stringify(body.system).includes('AGENTDECK_UNCERTAIN_EFFECT_MARKER');
      let content, stop = 'end_turn';
      if (child && ++childCalls === 1) {
        content = { type: 'tool_use', id: 'uncertain-external-fetch', name: 'web_fetch', input: { url: `http://127.0.0.1:${server.address().port}/uncertain-effect` } };
        stop = 'tool_use';
      } else if (child && childCalls === 2) {
        failedToolReceipt = body.messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
          .find(block => block.type === 'tool_result' && block.tool_use_id === 'uncertain-external-fetch');
        response.writeHead(503, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'temporary model failure after an uncertain external effect' } }));
        return;
      } else if (child) content = { type: 'text', text: 'UNSAFE_AUTOMATIC_REPLAY' };
      else if (parentCalls++ === 0) {
        content = { type: 'tool_use', id: 'start-uncertain-researcher', name: 'scene_agent_start', input: { role: 'bounded-researcher', prompt: 'Perform the bounded external fetch once and report its outcome.', description: 'unknown external effects acceptance' } };
        stop = 'tool_use';
      } else content = { type: 'text', text: parentCalls === 2 ? 'PARENT_INITIAL_IDLE' : 'PARENT_FINAL' };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(messagesFrame(content, stop));
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  await mkdir(join(f.root, '.acceptance-roles'));
  await writeFile(join(f.root, '.acceptance-roles/researcher.yaml'), 'schemaVersion: 3\nid: bounded-researcher\nextends: researcher\ninstructions: AGENTDECK_UNCERTAIN_EFFECT_MARKER\n');
  const barrier = join(f.packageRoot, 'storage-barrier.mjs');
  await cp(new URL('./fixtures/continuation-storage-barrier.mjs', import.meta.url), barrier);
  await writeFile(patch, JSON.stringify([
    { id: 'session-log-deepseek', disabled: true },
    { id: 'plugin-package-inventory-deepseek', disabled: true },
    { id: 'llm-deepseek', config: { retryPolicy: { mode: 'normal', maxRetries: 0 } } },
    { id: 'skill-filesystem', config: { includeDefaultRoots: false } },
    { id: 'session-persistence-jsonl', config: { root: join(f.root, 'home/sessions'), compression: 'none' } },
    { id: 'storage-domain', config: { backend: 'json', routes: { dsh_agentdeck: 'agentdeck-acceptance-json' } } },
    { insert: [
      { id: 'acceptance-agent-presets', name: pathToFileURL(f.native.resolve('@deepseek-ai/dsh-agent-preset-registry')).href, config: { default: 'acceptance-root' } },
      { id: 'storage-ack-barrier', name: pathToFileURL(barrier).href, config: { root: join(f.root, 'checkpoint-medium'), observed, entered, release, phase: 'settled' } },
      { id: 'agentdeck-acceptance', name: pathToFileURL(join(f.packageRoot, 'lib/index.js')).href, config: { projectConfigDirectory: '.acceptance-roles' } },
    ] },
  ]));
  const { DeepSeekHarness } = await import(pathToFileURL(f.native.resolve('@deepseek-ai/dsh-sdk-client')).href);
  const options = {
    dshBin: f.cli, profile: 'sdk', dshHome: join(f.root, 'home'), cwd: f.root, processCwd: f.root, patches: [patch],
    env: { PATH: process.env.PATH, HOME: f.root, LANG: 'en_US.UTF-8', DSH_PRIMARY_RUNTIME: '', DSH_AGENTS_HOME: join(f.root, 'agents'), DEEPSEEK_API_KEY: 'keyless-agentdeck-acceptance', DEEPSEEK_BASE_URL: `http://127.0.0.1:${server.address().port}` },
    initializeTimeoutMs: 20_000, requestTimeoutMs: 25_000,
  };
  harness = new DeepSeekHarness(options);
  await harness.start();
  const parentId = 'acceptance-uncertain-parent';
  subscription = harness.client.subscribeSessionTree(parentId);
  pump = (async () => { try { for await (const notice of subscription) notifications.push(notice); } catch (error) { if (!closing) errors.push(String(error)); } })();
  assert.equal((await harness.session(parentId).run('Start the bounded-researcher child and wait for its final outcome.')).finalResponse, 'PARENT_INITIAL_IDLE');
  const checkpoint = await readBarrier(entered);
  assert.equal(externalEffects, 1, 'the real outside endpoint must have committed exactly once');
  assert.equal(failedToolReceipt?.is_error, true, 'the next actual model request must contain the failed native web_fetch result');
  assert.equal(checkpoint.phase, 'settled');
  assert.equal(checkpoint.final.kind, 'error');
  assert.equal(checkpoint.final.reason, 'unknown-effects');
  assert.equal(checkpoint.continuations, 0, 'unknown effects cannot consume or authorize a continuation');
  assert.equal(childCalls, 2);
  assert.equal(parentCalls, 2, 'only the final acknowledged settlement may wake the parent');
  assert.equal(notifications.filter(row => row.method === 'subagent.finished').length, 0);
  let finished = false;
  const waiting = harness.client.request('session/wait', { sessionId: parentId }).then(value => { finished = true; return value; });
  void waiting.catch(() => {});
  await harness.client.request('session/working-directory/get', { sessionId: parentId });
  assert.equal(finished, false);
  if (crash) {
    assert.equal(checkpoint.final.receipt.state, 'pending');
    const pid = Number(await readFile(`${entered}.pid`, 'utf8'));
    assert.ok(Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid);
    const command = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
    assert.ok(command.includes(f.cli) && command.includes(patch), 'only the exact owned uncertain-effect CLI/patch may be killed');
    closing = true;
    const disconnected = assert.rejects(waiting, undefined, 'process death must reject the pending logical wait');
    process.kill(pid, 'SIGKILL'); await disconnected;
    subscription.close(); await pump; await harness.close();
    harness = new DeepSeekHarness(options); await harness.start(); closing = false;
    subscription = harness.client.subscribeSessionTree(parentId);
    pump = (async () => { try { for await (const notice of subscription) notifications.push(notice); } catch (error) { if (!closing) errors.push(String(error)); } })();
    await harness.resumeSession(parentId);
    await harness.client.request('session/wait', { sessionId: parentId });
  } else {
    await writeFile(release, 'release');
    await waiting;
  }
  assert.equal(childCalls, 2);
  assert.equal(externalEffects, 1, 'final settlement or restart must not retry an operation with an uncertain effect');
  assert.equal(parentCalls, 3);
  const starts = notifications.filter(row => row.method === 'subagent.started'), finishes = notifications.filter(row => row.method === 'subagent.finished');
  assert.equal(starts.length, 1); assert.equal(finishes.length, crash ? 0 : 1, 'ephemeral finished events are not replayed after process death');
  assert.equal(starts[0].params.childSessionId, checkpoint.binding.childId);
  if (!crash) {
    assert.equal(finishes[0].params.childSessionId, checkpoint.binding.childId);
    assert.equal(finishes[0].params.stopReason, 'error');
  }
  closing = true;
  subscription.close(); await pump; pump = undefined;
  await harness.close(); harness = undefined;
  const files = (await readdir(join(f.root, 'home/sessions'), { recursive: true })).filter(file => file.endsWith('.jsonl'));
  const logs = await Promise.all(files.map(file => readFile(join(f.root, 'home/sessions', file), 'utf8')));
  const children = logs.filter(content => JSON.parse(content.split('\n')[0]).parentSession === parentId);
  assert.equal(children.length, 1);
  const { parseSessionLog } = await import(pathToFileURL(f.native.resolve('@deepseek-ai/dsh-llm-replay')).href);
  const events = parseSessionLog(children[0]);
  assert.equal(events.filter(event => event.type === 'tool/call' && event.data.name === 'web_fetch').length, 1);
  assert.equal(events.find(event => event.type === 'tool/result').data.message.isError, true);
  assert.deepEqual(events.filter(event => event.type === 'turn/end').map(event => event.data.reason.kind), ['error']);
  const parentEvents = parseSessionLog(logs.find(content => JSON.parse(content.split('\n')[0]).id === parentId));
  const finalInputs = parentEvents.filter(event => event.type === 'user/message' && event.data.source?.kind === 'subagent-settled');
  assert.equal(finalInputs.length, 1, 'exactly one existing final notice must be consumed even across a killed process');
  assert.match(JSON.stringify(finalInputs[0].data.content), /Automatic recovery stopped: unknown-effects/);
  assert.deepEqual(errors, []);
});
