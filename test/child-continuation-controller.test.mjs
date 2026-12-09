import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import LocalFileSystem from '@deepseek-ai/dsh-fs-local';
import Storage from '@deepseek-ai/dsh-storage';
import * as JsonStorage from '@deepseek-ai/dsh-storage-json';
import * as Domains from '@deepseek-ai/dsh-storage-domain';
import { Config } from '../lib/index.js';
import { AgentDeckStore, WriteOutcomeUnknownError } from '../lib/host/store.js';
import { AgentDeckController } from '../lib/host/controller.js';
import { NativeDelegationFailure } from '../lib/host/native.js';

// Advertise only the protocol surface; actual mutation provenance is exercised in native tests.
class MutationContractFileSystem extends LocalFileSystem { get textMutationEventsVersion() { return 1; } }
class MissingMutationContractFileSystem extends LocalFileSystem { get textMutationEventsVersion() { return 0; } }

// Controller/callback integration with real Domain persistence. Native execution
// is a port double; this is deliberately not Loader, model or crash acceptance.
async function fixture(role = 'reader', workContract = true) {
  const directory = await mkdtemp(join(tmpdir(), 'agentdeck-continuation-controller-'));
  const root = new Context();
  await root.plugin(Storage);
  await root.plugin(JsonStorage, { root: join(directory, 'store') });
  await root.plugin(Domains, { backend: 'json' });
  await root.plugin(workContract ? MutationContractFileSystem : MissingMutationContractFileSystem, { cwd: directory });
  const store = await AgentDeckStore.open(root);
  const nativeSignal = new AbortController();
  const actor = { id: 'parent', options: { provider: 'p', model: 'm' }, model: { current: () => ({ provider: 'p', model: 'm' }) },
    session: { header: { cwd: directory }, requestHeader: () => undefined } };
  const state = { calls: [], controls: [], removed: false, review: undefined, final: undefined, invokeError: undefined };
  root.provide('subagents', {
    settlementContinuationVersion: 1, bindSettlementStart: () => async () => {}, reattachSettlement: async () => {},
    reconcileFinalDelivery: async () => { throw new Error('This controller port does not restore final input.'); },
    registerSettlementCoordinator(name, review, options) {
      assert.equal(name, 'agentdeck-child-continuation'); state.review = review; state.final = options.onFinalCommitted;
      return async () => { state.removed = true; nativeSignal.abort(new Error('native registration removed')); };
    },
  });
  root.provide('agentPresets', { register: async () => async () => {}, resolve: async id => ({ id }) });
  root.provide('workingDirectory', { get: () => directory, async ensure(_agent, signal) { signal.throwIfAborted(); return directory; } });
  root.provide('tools', { getAll: () => [] });
  root.provide('tokenMeter', {}); // Preset registration is a port; no compaction executes here.
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'step/start', data: { turn: 1, step: 1 } },
    { seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { code: 'SERVER' } } } },
  ];
  const sessions = {
    agent: id => id === actor.id ? actor : undefined, roots: () => [actor], status: () => 'idle', events: async () => events,
    startup: async () => ({ kind: 'matched', childId: state.calls[0].binding.childId }), diagnostics: () => ({}),
  };
  const tasks = {
    async invoke(presetId, args, outer, snapshot, binding) {
      assert.equal(typeof state.review, 'function', 'native owner must be registered before dispatch');
      assert.deepEqual(store.getContinuation(binding.logicalKey).binding, binding, 'ownership must be durable before dispatch');
      assert.equal(store.getRun(binding.logicalKey).phase, 'starting');
      state.calls.push({ presetId, args, outer, snapshot, binding });
      if (state.invokeError) throw state.invokeError;
      return binding.childId;
    },
    async send(_actor, id, message) { state.controls.push({ id, message }); nativeSignal.abort(new Error('native manual handoff')); return 'manual-message'; },
    interrupt(_actor, id) { state.controls.push({ id }); nativeSignal.abort(new Error('native manual handoff')); },
    async dispose() {},
  };
  const models = {
    inheritance: () => ({ provider: 'p', model: 'm' }), policy: async () => [{ provider: 'p', model: 'm' }],
    resolve: async value => ({ ...value }), info: async (provider, model) => ({ provider, id: model, name: model, label: model, authorized: true, metadataResolved: true, efforts: [], inputModalities: ['text'] }),
  };
  const controller = new AgentDeckController(root, store, { childContinuation: { enabled: true } }, { tasks, sessions, models }, { version: '0.2.3-alpha.3', family: 'live-policy' });
  const exec = { agent: actor, callId: 'original-call', token: {}, signal: new AbortController().signal };
  const start = () => controller.start({ role, prompt: 'Inspect the same authorized task.' }, exec);
  const request = () => ({ binding: state.calls[0].binding, parent: actor, child: { id: state.calls[0].binding.childId, session: { snapshotEvents: () => events } },
    result: { stopReason: events.at(-1).data.reason.kind }, signal: nativeSignal.signal,
    setFinalReport: report => { state.finalReport = report; },
    continuationReceipt: async () => ({ state: 'absent', checkedCut: events.length }),
    commitContinuation: async () => { throw new Error('Unexpected continuation admission'); } });
  return { root, store, state, actor, controller, exec, start, request, events, nativeSignal, async close() {
    try { await controller.dispose(); await root.fiber.dispose(); }
    finally {
      const target = await realpath(directory);
      assert.equal(dirname(target), await realpath(tmpdir())); assert.ok(basename(target).startsWith('agentdeck-continuation-controller-'));
      await rm(target, { recursive: true, force: true });
    }
  } };
}

test('mounted owner replenishes once for durable native artifact work, never for repeated content', async () => {
  const f = await fixture('implementer');
  let admissions = 0;
  try {
    await f.start();
    const binding = f.state.calls[0].binding;
    const review = () => {
      const request = f.request();
      request.commitContinuation = async (_id, _content, onCommitted) => {
        admissions++;
        const admittedAt = f.events.length;
        f.events.push({ seq: admittedAt, type: 'agent/inbox/spliced', data: {} });
        const receipt = { state: 'claimed', digest: String(admissions).repeat(64), admittedAt, checkedCut: f.events.length };
        await onCommitted(receipt); return receipt;
      };
      return f.state.review(request);
    };
    await review();
    assert.equal(f.store.getContinuation(binding.logicalKey).continuations, 1);
    const work = (turn, callId, before, after) => {
      const add = (type, data) => f.events.push({ seq: f.events.length, type, data });
      add('turn/start', { turn }); add('step/start', { turn, step: 1 });
      add('tool/call', { turn, step: 1, callId, name: 'write', arguments: {} });
      f.root.emit('fs/text-mutated', { targetKey: 'opaque-task-file' }, Object.freeze({ operation: before === null ? 'create' : 'update', before, after, version: `v${turn}` }), { agent: { id: binding.childId }, callId, name: 'write' });
      add('tool/result', { turn, step: 1, message: { role: 'tool', toolCallId: callId, source: { kind: 'tool', callId }, content: [{ type: 'text', text: `different rendering ${turn}` }], isError: false } });
      add('turn/end', { turn, reason: { kind: 'error', error: { code: 'SERVER' } } });
    };
    work(2, 'committed-write', null, 'const delivered = true;');
    await review();
    const progressed = f.store.getContinuation(binding.logicalKey);
    assert.equal(progressed.episode, 1); assert.equal(progressed.continuations, 1); assert.equal(admissions, 2);
    assert.equal(f.store.works(binding.logicalKey).length, 1);
    work(3, 'same-content-new-call', 'old', ' const delivered = true; \n');
    await review();
    const repeated = f.store.getContinuation(binding.logicalKey);
    assert.equal(repeated.episode, 1); assert.equal(repeated.phase, 'finalizing');
    assert.equal(repeated.final.reason, 'episode-exhausted'); assert.equal(admissions, 2);
  } finally { await f.close(); }
});

test('missing authoritative work events refuse explicit legacy recovery before enrollment or native dispatch', async () => {
  const f = await fixture('implementer', false);
  try {
    await assert.rejects(f.start(), error => error.code === 'AGENTDECK_CONTINUATION_DEPENDENCY' && /completed-work/.test(error.message));
    assert.equal(f.state.calls.length, 0); assert.equal(f.store.runs().length, 0); assert.equal(f.store.pendingContinuations().length, 0);
  } finally { await f.close(); }
});

test('public configuration leaves legacy recovery off unless explicitly enabled and rejects invalid budgets', () => {
  assert.deepEqual(Config({}).childContinuation, { enabled: false, maxContinuations: 1 });
  assert.deepEqual(Config({ childContinuation: { maxContinuations: 0 } }).childContinuation, { enabled: false, maxContinuations: 0 });
  assert.deepEqual(Config({ childContinuation: { enabled: true } }).childContinuation, { enabled: true, maxContinuations: 1 });
  for (const value of [-1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) assert.throws(() => Config({ childContinuation: { maxContinuations: value } }));
});

test('controller durably enrolls one fixed child before native dispatch and reuses its startup', async () => {
  const f = await fixture();
  try {
    await f.controller.restore();
    const [run, duplicate] = await Promise.all([f.start(), f.start()]);
    assert.equal(duplicate.childId, run.childId);
    assert.equal(f.state.calls.length, 1);
    assert.equal(f.state.calls[0].outer, f.exec);
    assert.equal(run.childId, f.state.calls[0].binding.childId);
    assert.equal(f.store.getContinuation(run.id).snapshotId, run.revision);
    assert.equal(f.store.getContinuation(run.id).policy.maxContinuations, 1);
    assert.equal((await f.start()).reused, true);
    assert.equal(f.state.calls.length, 1);
  } finally { await f.close(); }
});

test('enrollment uncertainty before durability never dispatches, while a proven durable checkpoint can proceed once', async t => {
  for (const durable of [false, true]) await t.test(String(durable), async () => {
    const f = await fixture();
    const put = f.store.continuation.bind(f.store);
    f.store.continuation = async (value, revision) => {
      if (value.revision !== 0) return put(value, revision);
      if (durable) await put(value, revision);
      throw new WriteOutcomeUnknownError('enrollment acknowledgement lost');
    };
    try {
      if (durable) { await f.start(); assert.equal(f.state.calls.length, 1); }
      else { await assert.rejects(f.start(), /acknowledgement lost/); assert.equal(f.state.calls.length, 0); assert.equal(f.store.runs()[0].phase, 'failed'); }
    } finally { await f.close(); }
  });
});

test('only proven native non-acceptance closes enrollment; uncertain acceptance reuses the original child', async t => {
  for (const noChildAccepted of [true, false]) await t.test(String(noChildAccepted), async () => {
    const f = await fixture();
    f.state.invokeError = new NativeDelegationFailure('dispatch receipt unavailable', noChildAccepted);
    try {
      await assert.rejects(f.start(), /Do not automatically re-run/);
      const run = f.store.runs()[0];
      assert.equal(f.store.getContinuation(run.id).phase, noChildAccepted ? 'cancelled' : 'running');
      if (noChildAccepted) await assert.rejects(f.start(), /no duplicate task/);
      else assert.equal((await f.start()).childId, f.state.calls[0].binding.childId);
      assert.equal(f.state.calls.length, 1);
    } finally { await f.close(); }
  });
});

test('registered native callbacks close one logical settlement and leave immutable snapshots untouched', async () => {
  const f = await fixture();
  try {
    const run = await f.start();
    const snapshot = structuredClone(f.store.snapshots()[0]);
    f.events[2].data.reason = { kind: 'completed' };
    await f.state.review(f.request());
    assert.equal(f.store.getContinuation(run.id).phase, 'finalizing');
    await f.state.final({ binding: f.state.calls[0].binding, parentId: f.actor.id, result: { stopReason: 'completed' }, signal: f.nativeSignal.signal,
      receipt: { state: 'pending', digest: 'a'.repeat(64), checkedCut: 11, admittedAt: 10 } });
    assert.equal(f.store.getContinuation(run.id).phase, 'settled');
    assert.deepEqual(f.store.snapshots()[0], snapshot);
  } finally { await f.close(); }
});

test('legacy running ownership does not hide an inactive native result', async () => {
  const f = await fixture();
  try {
    const run = await f.start();
    assert.equal(f.store.getContinuation(run.id).phase, 'running');
    const result = () => f.controller.result({ childId: run.childId }, f.actor);
    const failed = await result();
    assert.equal(failed.nativeOutcome, 'error');
    assert.equal(failed.status, 'failed');
    f.events.pop();
    const reopened = await result();
    assert.equal(reopened.status, 'end-unconfirmed');
    assert.equal(reopened.childContinuation.phase, 'running');
  } finally { await f.close(); }
});

test('invalid controls do not preempt recovery; valid manual interruption is serialized and never refills its budget', async () => {
  const f = await fixture();
  let automatic;
  try {
    const run = await f.start();
    let entered;
    const waiting = new Promise(resolve => { entered = resolve; });
    const request = f.request();
    let signal;
    request.commitContinuation = async (_id, _content, _callback, admissionSignal) => {
      signal = admissionSignal; entered();
      await new Promise((resolve, reject) => admissionSignal.addEventListener('abort', () => reject(admissionSignal.reason), { once: true }));
    };
    automatic = f.state.review(request);
    const rejected = assert.rejects(automatic, /superseded|handoff/);
    await waiting;
    await assert.rejects(f.controller.control({ action: 'bogus', childId: run.childId }, f.actor, new AbortController().signal), /Unknown control/);
    assert.equal(signal.aborted, false);
    const view = await f.controller.result({ childId: run.childId }, f.actor);
    assert.equal(view.status, 'recovering');
    assert.equal(view.childContinuation.phase, 'reserved');
    await f.controller.control({ action: 'interrupt', childId: run.childId }, f.actor, new AbortController().signal);
    await rejected;
    assert.equal(f.store.getContinuation(run.id).phase, 'running');
    assert.equal(f.store.getContinuation(run.id).continuations, 1);
    assert.equal(f.state.controls.length, 1);
  } finally { await f.close(); await Promise.allSettled([automatic]); }
});
