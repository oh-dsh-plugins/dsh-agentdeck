import assert from 'node:assert/strict';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { setImmediate } from 'node:timers/promises';
import { ContinuationCoordinator } from '../lib/host/continuation-coordinator.js';
import { acknowledgeContinuation, continuationEvidence, decideContinuation, enrollContinuation, finalizeContinuation } from '../lib/host/continuation.js';
import { WriteOutcomeUnknownError } from '../lib/host/store.js';

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
function fixture({ retryAfter = 0 } = {}) {
  const first = enrollContinuation({ id: 'task', childId: 'child', parentId: 'parent', snapshotId: 'snapshot', createdAt: 100, policy: { enabled: true } });
  // Orchestration unit double: real storage quarantine and real native barriers
  // have separate suites. No model execution or process recovery is simulated.
  const values = new Map([[first.id, structuredClone(first)]]);
  const store = {
    mode: undefined, beforeWrite: undefined, writes: 0, reopened: 0,
    getContinuation(id) { return structuredClone(values.get(id)); },
    async reconcileContinuationStorage() { this.reopened += 1; },
    async continuation(value, expectedRevision) {
      const current = values.get(value.id);
      if (isDeepStrictEqual(value, current)) return;
      assert.equal(current.revision, expectedRevision);
      assert.equal(value.revision, expectedRevision + 1);
      const mode = this.mode; this.mode = undefined;
      await this.beforeWrite?.(value);
      this.writes += 1;
      if (mode === 'before') throw new WriteOutcomeUnknownError('before durable checkpoint');
      values.set(value.id, structuredClone(value));
      if (mode === 'after') throw new WriteOutcomeUnknownError('after durable checkpoint');
    },
  };
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'step/start', data: { turn: 1, step: 1 } },
    { seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { code: 'SERVER', providerRetryAfterMs: retryAfter } } } },
  ];
  const controller = new AbortController();
  const admitted = new Map();
  const effects = { inserted: 0, consumed: 0, waited: [] };
  const request = {
    binding: first.binding, parent: { id: 'parent' }, child: { id: 'child', session: { snapshotEvents: () => events } },
    result: { stopReason: 'error' }, signal: controller.signal,
    setFinalReport(report) { effects.finalReport = report; },
    async continuationReceipt(id) { return admitted.get(id) ?? { state: 'absent', checkedCut: events.length }; },
    async commitContinuation(id, content, onCommitted, signal) {
      signal.throwIfAborted();
      assert.equal(store.getContinuation('task').attempt.messageId, id);
      assert.equal(store.getContinuation('task').continuations, 1);
      let receipt = admitted.get(id);
      if (!receipt) {
        effects.inserted += 1;
        receipt = { state: 'pending', digest: 'a'.repeat(64), admittedAt: events.length, checkedCut: events.length + 1 };
        admitted.set(id, receipt);
        events.push({ seq: events.length, type: 'agent/inbox/spliced', data: {} });
      }
      assert.equal(content[0].type, 'text');
      await onCommitted(receipt);
      signal.throwIfAborted();
      assert.equal(store.getContinuation('task').phase, 'continuing');
      if (receipt.state !== 'canceled') effects.consumed += 1;
      return receipt;
    },
  };
  const coordinator = new ContinuationCoordinator(store, { now: () => 200, waitUntil: async (time, signal) => { signal.throwIfAborted(); effects.waited.push(time); } });
  return { first, store, request, controller, effects, coordinator, events, admitted, values };
}

for (const mode of [undefined, 'before', 'after']) test(`explicit owner closure checkpoints cancellation without inventing delivery (${mode ?? 'known'})`, async () => {
  const f = fixture();
  const reserved = decideContinuation(f.first, continuationEvidence(f.events), 200).value;
  f.values.set('task', reserved); f.store.mode = mode;
  const close = () => f.coordinator.ownerClosed({ binding: f.first.binding, parentId: 'parent', signal: f.controller.signal });
  if (mode === 'before') await assert.rejects(close(), /before durable checkpoint/);
  else await close();
  const current = f.store.getContinuation('task');
  assert.equal(current.phase, mode === 'before' ? 'reserved' : 'cancelled');
  assert.equal(current.continuations, 1); assert.equal(current.episode, 0);
  assert.deepEqual(current.attempt, reserved.attempt);
  assert.equal(current.final, undefined); assert.equal(f.effects.finalReport, undefined);
  assert.equal(f.effects.inserted, 0); assert.equal(f.effects.consumed, 0);
  if (mode !== 'before') {
    await close();
    assert.equal(f.store.getContinuation('task').revision, current.revision, 'repeated closure must not write another cancellation');
  }
});

test('owner closure rejects a different creator or registration lifetime without canceling enrolled work', async () => {
  const f = fixture();
  await assert.rejects(f.coordinator.ownerClosed({ binding: f.first.binding, parentId: 'other-parent', signal: f.controller.signal }), /exact enrolled child and creator/);
  f.controller.abort(new Error('Owner registration removed'));
  await assert.rejects(f.coordinator.ownerClosed({ binding: f.first.binding, parentId: 'parent', signal: f.controller.signal }), /Owner registration removed/);
  assert.deepEqual(f.store.getContinuation('task'), f.first);
  assert.equal(f.store.writes, 0);
});

test('final recovery reporting uses durable counters and safe native error fields only, never intermediate notices', async () => {
  const f = fixture();
  await f.coordinator.review(f.request);
  assert.equal(f.effects.finalReport, undefined);
  const add = (type, data) => f.events.push({ seq: f.events.length, type, data });
  add('turn/start', { turn: 2 }); add('step/start', { turn: 2, step: 1 });
  add('turn/end', { turn: 2, reason: { kind: 'error', error: { code: 'SERVER', status: 503, message: 'credential=DO_NOT_COPY' } } });
  await f.coordinator.review(f.request);
  const report = f.effects.finalReport;
  assert.match(report, /Final error: SERVER \(HTTP 503\)/);
  assert.match(report, /Recovery attempts: 1 in failure episode 0 \(limit: 1\)/);
  assert.match(report, /Committed work: 0 verified substantive text checkpoint/);
  assert.match(report, /Remaining work:/);
  assert.doesNotMatch(report, /DO_NOT_COPY/);
  await f.coordinator.review(f.request);
  assert.equal(f.effects.finalReport, report, 'reconciliation derives the same immutable final envelope');
  assert.equal(f.effects.inserted, 1);
});

for (const state of ['pending', 'claimed', 'canceled']) test(`cold reconciliation durably acknowledges a ${state} native receipt without inserting input`, async () => {
  const f = fixture();
  const reserved = decideContinuation(f.first, continuationEvidence(f.events), 200).value;
  f.values.set('task', reserved);
  const receipt = { state, digest: 'c'.repeat(64), admittedAt: 3, checkedCut: 5 };
  f.events.push({ seq: 3, type: 'agent/inbox/spliced', data: {} }, { seq: 4, type: 'session/end-seed', data: {} });
  f.admitted.set(reserved.attempt.messageId, receipt);
  await f.coordinator.reconcileRestored(f.first.binding, 'parent', f.request.child.session, f.request, f.controller.signal);
  const restored = f.store.getContinuation('task');
  assert.equal(restored.attempt.receipt.state, state);
  assert.equal(restored.continuations, 1);
  assert.equal(f.effects.inserted, 0);
  assert.equal(f.effects.consumed, 0);
});

test('cold reconciliation parks when a durable acknowledged input is missing from native history', async () => {
  const f = fixture();
  const reserved = decideContinuation(f.first, continuationEvidence(f.events), 200).value;
  f.values.set('task', acknowledgeContinuation(reserved, { messageId: reserved.attempt.messageId, state: 'pending', digest: 'c'.repeat(64), admittedAt: 3, checkedCut: 5 }));
  await assert.rejects(f.coordinator.reconcileRestored(f.first.binding, 'parent', f.request.child.session, f.request, f.controller.signal), /missing.*acknowledged/i);
  assert.equal(f.effects.inserted, 0);
});

test('cold reconciliation cannot release a native pending input before its checkpoint is durable', async () => {
  const f = fixture();
  const reserved = decideContinuation(f.first, continuationEvidence(f.events), 200).value;
  f.values.set('task', reserved);
  f.admitted.set(reserved.attempt.messageId, { state: 'pending', digest: 'c'.repeat(64), admittedAt: 3, checkedCut: 5 });
  f.events.push({ seq: 3, type: 'agent/inbox/spliced', data: {} }, { seq: 4, type: 'session/end-seed', data: {} });
  f.store.mode = 'before';
  await assert.rejects(f.coordinator.reconcileRestored(f.first.binding, 'parent', f.request.child.session, f.request, f.controller.signal), /before durable/);
  assert.equal(f.store.getContinuation('task').attempt.receipt, undefined);
  assert.equal(f.effects.consumed, 0);
});

test('restoration metadata alone does not supersede a reserved but absent automatic input', async () => {
  const f = fixture();
  const reserved = decideContinuation(f.first, continuationEvidence(f.events), 200).value;
  f.values.set('task', reserved);
  f.events.push({ seq: f.events.length, type: 'session/end-seed', data: {} });
  await f.coordinator.review(f.request);
  assert.equal(f.store.getContinuation('task').phase, 'continuing');
  assert.equal(f.effects.inserted, 1);
  assert.equal(f.store.getContinuation('task').attempt.messageId, reserved.attempt.messageId);
  assert.equal(f.store.getContinuation('task').continuations, 1);
});

test('orchestration persists the reservation and receipt before releasing managed consumption', async () => {
  const f = fixture({ retryAfter: 2500 });
  await f.coordinator.review(f.request);
  assert.equal(f.effects.inserted, 1);
  assert.equal(f.effects.consumed, 1);
  assert.deepEqual(f.effects.waited, [2700]);
  const current = f.store.getContinuation('task');
  assert.equal(current.phase, 'continuing');
  assert.equal(current.attempt.receipt.messageId, current.attempt.messageId);
  assert.equal(current.binding.childId, 'child');
  assert.equal(current.snapshotId, 'snapshot');
});

test('a receipt-write failure parks consumption; a replacement review reconciles one insertion', async () => {
  const f = fixture();
  f.store.beforeWrite = async value => { if (value.phase === 'continuing') { f.store.mode = undefined; throw new WriteOutcomeUnknownError('receipt checkpoint unavailable'); } };
  await assert.rejects(f.coordinator.review(f.request), /unavailable/);
  assert.equal(f.effects.inserted, 1);
  assert.equal(f.effects.consumed, 0);
  const id = f.store.getContinuation('task').attempt.messageId;
  f.store.beforeWrite = undefined;
  await f.coordinator.review(f.request);
  assert.equal(f.effects.inserted, 1);
  assert.equal(f.effects.consumed, 1);
  assert.equal(f.store.getContinuation('task').attempt.messageId, id);
  assert.equal(f.store.getContinuation('task').continuations, 1);
});

test('a checkpoint committed before an uncertain acknowledgement is reconciled without another write', async () => {
  const f = fixture();
  f.store.mode = 'after';
  await f.coordinator.review(f.request);
  assert.equal(f.effects.inserted, 1);
  assert.equal(f.effects.consumed, 1);
  assert.equal(f.store.writes, 2, 'one reservation and one acceptance checkpoint');
});

test('an absent checkpoint after an uncertain write never authorizes input insertion', async () => {
  const f = fixture();
  f.store.mode = 'before';
  await assert.rejects(f.coordinator.review(f.request), /before durable/);
  assert.equal(f.effects.inserted, 0);
  assert.equal(f.effects.consumed, 0);
  assert.equal(f.store.getContinuation('task').phase, 'running');
});

test('explicit task controls and automatic review share one serialization boundary', async () => {
  const f = fixture();
  const entered = deferred(), release = deferred();
  const manual = f.coordinator.serialize('task', async () => { entered.resolve(); await release.promise; });
  await entered.promise;
  const automatic = f.coordinator.review(f.request);
  await Promise.resolve();
  assert.equal(f.effects.inserted, 0);
  f.controller.abort(new Error('manual control superseded recovery'));
  release.resolve(); await manual;
  await assert.rejects(automatic, /superseded/);
  assert.equal(f.effects.inserted, 0);
});

test('interruption during retry-after waiting does not admit a continuation', async () => {
  const f = fixture({ retryAfter: 5000 });
  const entered = deferred();
  const owner = new ContinuationCoordinator(f.store, { now: () => 200, waitUntil: async (time, signal) => {
    assert.equal(time, 5200); entered.resolve();
    await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  } });
  const pending = owner.review(f.request);
  await entered.promise; f.controller.abort(new Error('owner exited'));
  await assert.rejects(pending, /owner exited/);
  await owner.drain();
  assert.equal(f.effects.inserted, 0);
  assert.equal(f.store.getContinuation('task').phase, 'reserved');
});

test('a superseded absent reservation is finalized instead of replayed into a later turn', async () => {
  const f = fixture();
  f.request.commitContinuation = async () => { throw new Error('admission did not complete'); };
  await assert.rejects(f.coordinator.review(f.request), /did not complete/);
  f.events.push(...[
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'step/start', data: { turn: 2, step: 1 } },
    { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
  ].map((event, index) => ({ seq: f.events.length + index, ...event })));
  f.request.result.stopReason = 'completed';
  await f.coordinator.review(f.request);
  assert.equal(f.effects.inserted, 0);
  assert.equal(f.store.getContinuation('task').phase, 'finalizing');
  assert.equal(f.store.getContinuation('task').final.reason, 'superseded-before-admission');
});

test('canceled managed input is acknowledged but never revived as work', async () => {
  const f = fixture();
  const commit = f.request.commitContinuation;
  f.request.commitContinuation = async (id, content, callback, signal) => {
    f.admitted.set(id, { state: 'canceled', digest: 'a'.repeat(64), admittedAt: f.events.length, checkedCut: f.events.length + 1 });
    return commit(id, content, callback, signal);
  };
  await f.coordinator.review(f.request);
  assert.equal(f.effects.inserted, 0);
  assert.equal(f.effects.consumed, 0);
  assert.equal(f.store.getContinuation('task').final.reason, 'continuation-input-canceled');
});

test('final acknowledgement persists admission once without claiming parent consumption', async () => {
  const f = fixture();
  f.events[2].data.reason = { kind: 'completed' };
  f.request.result.stopReason = 'completed';
  await f.coordinator.review(f.request);
  const final = { binding: f.first.binding, parentId: 'parent', result: { stopReason: 'completed' }, signal: f.controller.signal,
    receipt: { state: 'pending', digest: 'b'.repeat(64), checkedCut: 11, admittedAt: 10 } };
  const entered = deferred(), release = deferred();
  f.store.beforeWrite = async value => { if (value.phase === 'settled') { entered.resolve(); await release.promise; } };
  const pending = f.coordinator.finalCommitted(final);
  await entered.promise;
  assert.equal(f.store.getContinuation('task').phase, 'finalizing');
  release.resolve(); await pending;
  const writes = f.store.writes;
  await f.coordinator.finalCommitted(final);
  assert.equal(f.store.writes, writes);
  assert.equal(f.store.getContinuation('task').final.receipt.state, 'pending');
  assert.equal(f.effects.consumed, 0);
});

test('manual control preempts an already-waiting automatic review before joining its queue', async () => {
  const f = fixture({ retryAfter: 5000 });
  const entered = deferred();
  const owner = new ContinuationCoordinator(f.store, { now: () => 200, waitUntil: async (time, signal) => {
    entered.resolve();
    await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  } });
  const automatic = owner.review(f.request);
  const rejected = assert.rejects(automatic, /superseded/);
  await entered.promise;
  let manuallyControlled = false;
  await owner.manual('task', async () => { manuallyControlled = true; f.controller.abort(new Error('native manual handoff')); });
  await rejected;
  assert.equal(manuallyControlled, true);
  assert.equal(f.effects.inserted, 0);
  assert.equal(f.store.getContinuation('task').phase, 'reserved');
});

test('owner disposal aborts delayed recovery, drains it and rejects later work', async () => {
  const f = fixture({ retryAfter: 5000 });
  const entered = deferred();
  const owner = new ContinuationCoordinator(f.store, { now: () => 200, waitUntil: async (time, signal) => {
    entered.resolve();
    await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  } });
  const automatic = owner.review(f.request);
  const rejected = assert.rejects(automatic, /disposed/);
  await entered.promise;
  await owner.dispose(); await rejected;
  await assert.rejects(owner.review(f.request), /disposed/);
  assert.equal(f.effects.inserted, 0);
  assert.equal(f.effects.consumed, 0);
});

test('final admission can unblock manual native delivery without waiting behind that same control', async () => {
  const f = fixture();
  f.events[2].data.reason = { kind: 'completed' };
  f.request.result.stopReason = 'completed';
  await f.coordinator.review(f.request);
  const entered = deferred(), delivered = deferred();
  // Native cold manual delivery waits for the existing final envelope to settle.
  const manual = f.coordinator.manual('task', async () => { entered.resolve(); await delivered.promise; });
  await entered.promise;
  const final = f.coordinator.finalCommitted({ binding: f.first.binding, parentId: 'parent', result: { stopReason: 'completed' }, signal: f.controller.signal,
    receipt: { state: 'pending', digest: 'b'.repeat(64), checkedCut: 11, admittedAt: 10 } });
  try {
    await setImmediate();
    assert.equal(f.store.getContinuation('task').phase, 'settled', 'final acknowledgement must not wait behind manual delivery that depends on it');
  } finally {
    delivered.resolve();
    await Promise.all([manual, final]);
  }
});

for (const phase of ['running', 'reserved', 'continuing', 'finalizing']) test(`native cancellation can acknowledge its sole notice after a ${phase} review is interrupted`, async () => {
  const f = fixture();
  let current = f.first;
  if (phase === 'reserved' || phase === 'continuing') current = decideContinuation(current, continuationEvidence(f.events), 200).value;
  if (phase === 'continuing') current = acknowledgeContinuation(current, { messageId: current.attempt.messageId, state: 'pending', admittedAt: 3, checkedCut: 4, digest: 'a'.repeat(64) });
  if (phase === 'finalizing') current = finalizeContinuation(current, 'error', 'not-recoverable', f.events.length);
  f.values.set('task', structuredClone(current));
  f.controller.abort(new Error('native interrupted the pending review'));
  const final = { binding: f.first.binding, parentId: 'parent', result: { stopReason: 'aborted' }, signal: new AbortController().signal,
    receipt: { state: 'pending', admittedAt: 10, checkedCut: 11, digest: 'b'.repeat(64) } };
  await f.coordinator.finalCommitted(final);
  const settled = f.store.getContinuation('task');
  assert.equal(settled.phase, 'settled');
  assert.equal(settled.final.kind, 'aborted');
  assert.equal(settled.final.reason, 'native-cancellation');
  assert.equal(settled.continuations, current.continuations);
  assert.equal(f.effects.inserted, 0);
  const writes = f.store.writes;
  await f.coordinator.finalCommitted(final);
  assert.equal(f.store.writes, writes);
});

test('a superseded prospective final checkpoint does not hide later consumed work', async () => {
  const f = fixture();
  f.events[2].data.reason.error.code = 'AUTH';
  f.store.beforeWrite = async value => { if (value.phase === 'finalizing') f.controller.abort(new Error('manual handoff superseded settlement')); };
  await assert.rejects(f.coordinator.review(f.request), /manual handoff/);
  assert.equal(f.store.getContinuation('task').phase, 'finalizing');
  f.store.beforeWrite = undefined;
  f.request.signal = new AbortController().signal;
  f.events.push(...[
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'step/start', data: { turn: 2, step: 1 } },
    { type: 'turn/end', data: { turn: 2, reason: { kind: 'error', error: { code: 'SERVER' } } } },
  ].map((event, index) => ({ seq: f.events.length + index, ...event })));
  await f.coordinator.review(f.request);
  const continued = f.store.getContinuation('task');
  assert.equal(continued.phase, 'continuing');
  assert.equal(continued.continuations, 1);
  assert.equal(continued.episode, 0, 'a new turn alone does not refill the budget');
  assert.equal(continued.final, undefined);
  assert.equal(f.effects.inserted, 1);
});

for (const scenario of [
  { name: 'pre-step refusal', stop: 'refusal', events: [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'blocked' } } },
  ] },
  { name: 'crash-orphaned interruption', stop: 'aborted', events: [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'step/start', data: { turn: 1, step: 1 } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } },
  ] },
  { name: 'accepted input cancelled before any turn', stop: 'aborted', events: [
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } },
  ] },
  { name: 'unsupported native ending', stop: 'error', events: [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'step/start', data: { turn: 1, step: 1 } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'future-ending' } } },
  ] },
]) test(`native ${scenario.name} reaches final admission without an automatic input`, async () => {
  const f = fixture();
  f.events.splice(0, f.events.length, ...scenario.events.map((event, seq) => ({ seq, ...event })));
  f.request.result.stopReason = scenario.stop;
  await f.coordinator.review(f.request);
  const finalizing = f.store.getContinuation('task');
  assert.equal(finalizing.phase, 'finalizing');
  assert.equal(finalizing.final.kind, scenario.stop);
  assert.equal(finalizing.continuations, 0);
  assert.equal(f.effects.inserted, 0);
  await f.coordinator.finalCommitted({ binding: f.first.binding, parentId: 'parent', result: f.request.result,
    receipt: { state: 'pending', admittedAt: f.events.length, checkedCut: f.events.length + 1, digest: 'a'.repeat(64) }, signal: f.controller.signal });
  assert.equal(f.store.getContinuation('task').phase, 'settled');
});

test('missing ownership and contradictory native outcomes fail closed', async () => {
  const f = fixture();
  await assert.rejects(f.coordinator.review({ ...f.request, parent: { id: 'unrelated' } }), /ownership/);
  await assert.rejects(f.coordinator.review({ ...f.request, child: { ...f.request.child, id: 'other' } }), /ownership/);
  await assert.rejects(f.coordinator.review({ ...f.request, result: { stopReason: 'completed' } }), /disagree/);
  assert.equal(f.effects.inserted, 0);
});
