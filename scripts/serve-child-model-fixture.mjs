// Explicit real-Web acceptance fixture; only task-owned homes and shipped CLI profiles.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { builtHostFixture } from './fixture-built-host.mjs';

const f = await builtHostFixture(process.env.AGENTDECK_NATIVE_SOURCE_ROOT);
const stop = Promise.withResolvers();
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => stop.resolve());
let harness, web, server, exited = false, webExit;
const parentId = 'agentdeck-model-ui-parent';
const requests = [], notifications = [];
function frame(content, stopReason = 'end_turn') {
  return [
    { type: 'message_start', message: { id: 'ui-fixture-response', model: 'deepseek-v4-flash', usage: { input_tokens: 3, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: content },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: stopReason }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}
try {
  let parentCalls = 0;
  server = createServer((request, response) => {
    if (request.method === 'GET' && request.url?.endsWith('/models')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ object: 'list', data: ['deepseek-flash', 'deepseek-v4-flash'].map(id => ({ id, object: 'model' })) })); return;
    }
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const child = JSON.stringify(body.system).includes('AGENTDECK_MODEL_UI_CHILD');
      requests.push({ child, body });
      let content, reason = 'end_turn';
      if (child) content = { type: 'text', text: 'The bounded display-fixture task is complete.' };
      else {
        parentCalls++;
        if (parentCalls <= 2) {
          content = { type: 'tool_use', id: `ui-start-${parentCalls}`, name: 'scene_agent_start', input: { role: 'bounded-reader', prompt: `Complete display fixture child ${parentCalls}.`, description: `Model display child ${parentCalls}` } }; reason = 'tool_use';
        } else content = { type: 'text', text: 'Model display parent is idle.' };
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' }); response.end(frame(content, reason));
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  await mkdir(join(f.root, '.acceptance-roles'));
  await writeFile(join(f.root, '.acceptance-roles/reader.yaml'), 'schemaVersion: 3\nid: bounded-reader\nextends: reader\ninstructions: AGENTDECK_MODEL_UI_CHILD\n');
  const common = [
    { id: 'session-log-deepseek', disabled: true }, { id: 'plugin-package-inventory-deepseek', disabled: true },
    { id: 'session-title-llm', disabled: true },
    { id: 'skill-filesystem', config: { includeDefaultRoots: false } },
    { id: 'session-persistence-jsonl', config: { root: join(f.root, 'home/sessions'), compression: 'none' } },
    { insert: [
      { id: 'acceptance-agent-presets', name: pathToFileURL(f.native.resolve('@deepseek-ai/dsh-agent-preset-registry')).href, config: { default: 'acceptance-root' } },
      { id: 'agentdeck-acceptance', name: pathToFileURL(join(f.packageRoot, 'lib/index.js')).href, config: { projectConfigDirectory: '.acceptance-roles' } },
    ] },
  ];
  const patch = join(f.root, 'model-ui.patch.yml');
  await writeFile(patch, JSON.stringify(common));
  const env = {
    PATH: process.env.PATH, HOME: f.root, LANG: 'en_US.UTF-8', TZ: 'Asia/Shanghai',
    DSH_PRIMARY_RUNTIME: '', DSH_HOME: join(f.root, 'home'), DSH_AGENTS_HOME: join(f.root, 'agents'), DSH_TELEMETRY_DISABLED: '1',
    DEEPSEEK_API_KEY: 'keyless-agentdeck-model-ui', DEEPSEEK_BASE_URL: `http://127.0.0.1:${server.address().port}`,
  };
  const { DeepSeekHarness } = await import(pathToFileURL(f.native.resolve('@deepseek-ai/dsh-sdk-client')).href);
  harness = new DeepSeekHarness({ dshBin: f.cli, profile: 'sdk', dshHome: env.DSH_HOME, cwd: f.root, processCwd: f.root, patches: [patch], env, initializeTimeoutMs: 20_000, requestTimeoutMs: 30_000 });
  await harness.start();
  const subscription = harness.client.subscribeSessionTree(parentId);
  let closing = false;
  const pump = (async () => { try { for await (const notice of subscription) notifications.push(notice); } catch (error) { if (!closing) throw error; } })();
  await harness.session(parentId).run('Start two bounded-reader display fixture children, then wait for their completion.');
  await harness.client.request('session/wait', { sessionId: parentId });
  assert.equal(notifications.filter(row => row.method === 'subagent.started').length, 2);
  assert.equal(notifications.filter(row => row.method === 'subagent.finished').length, 2);
  assert.equal(requests.filter(row => row.child).length, 2);
  closing = true; subscription.close(); await pump; await harness.close(); harness = undefined;
  const files = (await readdir(join(f.root, 'home/sessions'), { recursive: true })).filter(file => file.endsWith('.jsonl'));
  const { parseSessionLog } = await import(pathToFileURL(f.native.resolve('@deepseek-ai/dsh-llm-replay')).href);
  const nativeRequire = createRequire(f.native.resolve('@deepseek-ai/dsh-subagent'));
  const { modelSelectionProjectionDefinition: projection } = await import(pathToFileURL(nativeRequire.resolve('@deepseek-ai/dsh-agent')).href);
  const sessions = await Promise.all(files.map(async file => {
    const contents = await readFile(join(f.root, 'home/sessions', file), 'utf8');
    const header = JSON.parse(contents.split('\n')[0]);
    const events = parseSessionLog(contents);
    const state = events.reduce(projection.apply, projection.init());
    const modelSelection = projection.wire.view(state);
    assert.ok(modelSelection.lastUsed, `No recorded model selection for ${header.id}`);
    return { id: header.id, parentSession: header.parentSession, modelSelection };
  }));
  const childIds = notifications.filter(row => row.method === 'subagent.started').map(row => row.params.childSessionId);
  assert.equal(sessions.length, 3);
  assert.equal(sessions.filter(row => row.id === parentId && row.parentSession === undefined).length, 1);
  assert.deepEqual(new Set(sessions.filter(row => row.parentSession === parentId).map(row => row.id)), new Set(childIds));
  if (process.env.AGENTDECK_UI_EVIDENCE_ONLY === '1') {
    console.log(`AGENTDECK_UI_EVIDENCE ${JSON.stringify({ parentId, sessions, childIds })}`);
  } else {
    const webPatch = join(f.root, 'model-ui-web.patch.yml');
    await writeFile(webPatch, JSON.stringify(common));
    const picker = process.env.AGENTDECK_UI_PICKER_OVERLAY ?? join(f.nativeRoot, 'apps/web/tests/pin-browse-picker.overlay.yml');
    assert.ok(isAbsolute(picker));
    await readFile(picker);
    web = spawn(process.execPath, [f.cli, '--profile', 'web', '--patch', webPatch, '--patch', picker, '--host', '127.0.0.1', '--port', '0', '--no-open'], { cwd: f.root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    const ready = Promise.withResolvers();
    webExit = new Promise(resolve => web.once('close', (code, signal) => { exited = true; ready.reject(new Error(`Owned Web exited before readiness (${code}, ${signal}): ${stderr}`)); resolve({ code, signal }); }));
    web.once('error', error => ready.reject(error));
    web.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    web.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; const url = /dsh web: (http:\/\/[^\s]+)/u.exec(stdout)?.[1]; if (url) ready.resolve(url); });
    const deadline = setTimeout(() => ready.reject(new Error(`Owned Web startup timed out: ${stderr}`)), 40_000);
    let url;
    try { url = await ready.promise; } finally { clearTimeout(deadline); }
    console.log(`AGENTDECK_UI_READY ${JSON.stringify({ url, root: f.root, parentId, sessions, childIds })}`);
    await stop.promise;
  }
} finally {
  await harness?.close();
  if (web && !exited) {
    web.kill('SIGTERM');
    const force = setTimeout(() => { if (!exited) web.kill('SIGKILL'); }, 12_000);
    try { const result = await webExit; assert.equal(result.code, 0, JSON.stringify(result)); }
    finally { clearTimeout(force); }
  }
  try { if (server?.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
  finally { await f.close(); }
}
