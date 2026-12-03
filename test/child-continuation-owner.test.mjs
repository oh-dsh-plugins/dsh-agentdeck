import assert from 'node:assert/strict';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { ContinuationOwner } from '../lib/host/continuation-owner.js';
import { continuationEvidence, decideContinuation, enrollContinuation } from '../lib/host/continuation.js';

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

// Cordis/owner orchestration ports only. Real native restoration, persistence and
// initialization barriers have separate suites; these are not crash/Loader evidence.
async function fixture(policy) {
  const root = new Context();
  const parent = { id: 'creator', inbox: { nextTurn: [], nextStep: [] } };
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'step/start', data: { turn: 1, step: 1 } },
    { seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { code: 'SERVER' } } } },
  ];
  const first = enrollContinuation({ id: 'task', childId: 'original-child', parentId: parent.id, snapshotId: 'snapshot', createdAt: 100, policy: { enabled: true } });
  let current = decideContinuation(first, continuationEvidence(events), 200).value;
  events.push({ seq: 3, type: 'agent/inbox/spliced', data: {} }, { seq: 4, type: 'session/end-seed', data: {} });
  const state = { reads: [], reattached: [], finalReconciled: [], released: 0, writes: 0, beforeWrite: undefined,
    metadata: { parentSession: parent.id, agentPreset: 'original-preset' }, live: parent, beforeRead: undefined };
  const store = {
    async reconcileContinuationStorage() {},
    pendingContinuations(id) { return !['settled', 'cancelled'].includes(current.phase) && (id === undefined || id === parent.id) ? [structuredClone(current)] : []; },
    settledContinuations(id) { return current.phase === 'settled' && (id === undefined || id === parent.id) ? [structuredClone(current)] : []; },
    getContinuation() { return structuredClone(current); },
    getRun() { return { id: 'task', phase: 'accepted', parentId: parent.id, childId: first.binding.childId, revision: 'snapshot' }; },
    snapshots() { return [{ id: 'snapshot', presetId: 'original-preset' }]; },
    async continuation(next, revision) {
      assert.equal(current.revision, revision); await state.beforeWrite?.(next);
      current = structuredClone(next); state.writes += 1;
    },
  };
  root.provide('fs', { textMutationEventsVersion: 1 }); // Event contract port, not a real mutation backend.
  root.provide('agents', { list: () => state.live ? [state.live] : [], get: id => id === parent.id ? state.live : undefined });
  root.provide('sessionQuery', { async readSession(...args) {
    assert.equal(args.length, 1, 'the public complete-log read accepts only a Session id');
    const [id] = args; state.reads.push(id); await state.beforeRead?.(); return { events, session: state.metadata };
  } });
  root.provide('subagents', {
    settlementContinuationVersion: 1, bindSettlementStart: () => async () => {},
    registerSettlementCoordinator: () => async () => {},
    async reconcileFinalDelivery(actor, binding, receipt, signal) {
      signal.throwIfAborted(); assert.equal(actor, parent); assert.deepEqual(binding, first.binding);
      state.finalReconciled.push({ binding, receipt }); return receipt;
    },
    async reattachSettlement(actor, request) {
      assert.equal(actor, parent); assert.deepEqual(request.binding, first.binding);
      assert.equal(request.expectedCut, events.length); assert.equal(request.resultStartSeq, 0);
      state.reattached.push(request);
      await request.reconcile({ snapshotEvents: () => events }, request.signal, {
        async continuationReceipt(id, content, signal) {
          signal.throwIfAborted(); assert.equal(id, current.attempt.messageId); assert.equal(content[0].text, current.attempt.content);
          return { state: 'pending', digest: 'd'.repeat(64), admittedAt: 3, checkedCut: events.length };
        },
      });
      state.released += 1;
      return { result: Promise.resolve({ stopReason: 'error' }) };
    },
  });
  const owner = new ContinuationOwner(root, store, policy);
  owner.mount();
  return { root, parent, owner, store, state, first, close: async () => { await owner.dispose(); await root.fiber.dispose(); } };
}

test('awaited creator initialization reconciles the original child before releasing its restored input', async () => {
  const f = await fixture();
  const entered = deferred(), release = deferred();
  f.state.beforeWrite = async () => { entered.resolve(); await release.promise; };
  const initializing = f.root.serial(f.parent, 'agent/created', { agent: f.parent, source: { kind: 'resume' } });
  try {
    await Promise.race([entered.promise, initializing.then(() => { throw new Error('creator initialization bypassed restoration'); })]);
    assert.equal(f.state.released, 0);
    assert.equal(f.store.getContinuation().phase, 'reserved');
    release.resolve(); await initializing;
    assert.equal(f.state.released, 1);
    assert.equal(f.store.getContinuation().phase, 'continuing');
    assert.equal(f.store.getContinuation().attempt.receipt.state, 'pending');
    assert.equal(f.store.getContinuation().continuations, 1);
    assert.deepEqual(f.state.reads, ['original-child']);
  } finally { release.resolve(); await Promise.allSettled([initializing]); await f.close(); }
});

test('owner disposal joins the non-cancellable complete-log read without reattaching afterward', async () => {
  const f = await fixture();
  const entered = deferred(), release = deferred();
  f.state.beforeRead = async () => { entered.resolve(); await release.promise; };
  const initializing = f.root.serial(f.parent, 'agent/created', { agent: f.parent, source: { kind: 'resume' } });
  let closing;
  let closed = false;
  try {
    await Promise.race([entered.promise, initializing.then(() => { throw new Error('complete-log read was not held'); })]);
    closing = f.owner.dispose().then(() => { closed = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(closed, false, 'disposal must retain ownership until the public read settles');
    const rejected = assert.rejects(initializing, /Continuation owner disposed/);
    release.resolve(); await rejected; await closing;
    assert.equal(f.state.reattached.length, 0);
    assert.equal(f.state.released, 0);
    assert.equal(f.store.getContinuation().phase, 'reserved');
  } finally { release.resolve(); await Promise.allSettled([initializing, closing]); await f.close(); }
});

test('hot owner restoration discovers only live enrolled creators and retains their captured policy', async () => {
  const f = await fixture({ enabled: false, maxContinuations: 0 });
  try {
    await f.owner.restoreLive();
    assert.equal(f.state.reattached.length, 1);
    assert.equal(f.store.getContinuation().policy.enabled, true);
    assert.equal(f.store.getContinuation().policy.maxContinuations, 1);
    assert.equal(f.store.getContinuation().continuations, 1);
  } finally { await f.close(); }
});

test('owner startup never revives an offline creator to reach a pending child', async () => {
  const f = await fixture();
  try {
    f.state.live = undefined;
    await f.owner.restoreLive();
    assert.equal(f.state.reads.length, 0); assert.equal(f.state.reattached.length, 0);
  } finally { await f.close(); }
});

test('closed historical tasks are not reattached', async () => {
  const f = await fixture();
  try {
    const current = f.store.getContinuation();
    await f.store.continuation({ ...current, revision: current.revision + 1, phase: 'cancelled' }, current.revision);
    await f.owner.restoreLive();
    assert.equal(f.state.reads.length, 0); assert.equal(f.state.reattached.length, 0);
  } finally { await f.close(); }
});

for (const pending of [false, true]) test(`a settled task releases only its existing pending final input without reattaching the child (pending: ${pending})`, async () => {
  const f = await fixture();
  try {
    const current = f.store.getContinuation();
    const receipt = { messageId: current.binding.finalNoticeId, state: 'pending', digest: 'e'.repeat(64), admittedAt: 1, checkedCut: 2 };
    await f.store.continuation({ ...current, revision: current.revision + 1, phase: 'settled', final: { kind: 'completed', reason: 'native-terminal', cut: 5, receipt } }, current.revision);
    if (pending) f.parent.inbox.nextTurn.push({ id: current.binding.finalNoticeId });
    await f.owner.restoreLive();
    assert.equal(f.state.finalReconciled.length, pending ? 1 : 0);
    assert.equal(f.state.reads.length, 0, 'completed child history must not be reopened');
    assert.equal(f.state.reattached.length, 0);
    assert.equal(f.store.getContinuation().phase, 'settled');
    assert.equal(f.state.writes, 1, 'delivery reconciliation must not reopen the closed logical task');
  } finally { await f.close(); }
});

for (const mismatch of ['creator', 'preset']) test(`restoration rejects a different persisted ${mismatch} without accepting a child`, async () => {
  const f = await fixture();
  try {
    f.state.metadata[mismatch === 'creator' ? 'parentSession' : 'agentPreset'] = 'foreign';
    await assert.rejects(f.owner.restoreLive(), /ownership|snapshot|creator|preset/i);
    assert.equal(f.state.reattached.length, 0); assert.equal(f.state.released, 0);
  } finally { await f.close(); }
});
