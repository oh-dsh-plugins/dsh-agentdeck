import assert from 'node:assert/strict';
import test from 'node:test';
import {
  childContinuationPolicy, enrollContinuation, continuationEvidence,
  decideContinuation, acknowledgeContinuation, acknowledgeFinal,
} from '../lib/host/continuation.js';

const initial = (policy) => enrollContinuation({ id: 'task-1', childId: 'child-1', parentId: 'parent-1', snapshotId: 'snapshot-1', createdAt: 100, policy: { enabled: true, ...policy } });
const event = (type, data = {}) => ({ type, data });
const ending = (code = 'SERVER', extra = {}) => event('turn/end', { reason: { kind: 'error', error: { code, message: 'provider failure', ...extra } } });
const history = (...events) => events.map((value, seq) => ({ ...value, seq }));
const receipt = (messageId, patch = {}) => ({ messageId, state: 'pending', digest: 'a'.repeat(64), checkedCut: 30, admittedAt: 29, ...patch });
const firstFailure = () => continuationEvidence(history(event('turn/start'), ending()));
const admitted = (value) => acknowledgeContinuation(value, receipt(value.attempt.messageId));
const tool = (callId = 'call-1', text = 'actual artifact content', name = 'write', args = { path: 'artifact.md', text }) => [
  event('tool/call', { callId, name, arguments: args }),
  event('tool/result', { message: { role: 'tool', toolCallId: callId, source: { kind: 'tool', callId }, content: [{ type: 'text', text }] } }),
];

const noMutation = (value) => { Object.freeze(value.binding); Object.freeze(value.policy); Object.freeze(value.progressKeys); return Object.freeze(value); };

test('legacy child continuation is opt-in with a finite budget and rejects malformed settings', () => {
  assert.deepEqual(childContinuationPolicy(), { enabled: false, maxContinuations: 1 });
  assert.deepEqual(childContinuationPolicy({ maxContinuations: 0 }), { enabled: false, maxContinuations: 0 });
  for (const maxContinuations of [-1, Infinity, NaN, 0.5, Number.MAX_SAFE_INTEGER + 1, '1']) assert.throws(() => childContinuationPolicy({ maxContinuations }), /finite/);
  assert.throws(() => childContinuationPolicy({ enabled: 'true' }), /boolean/);
});

test('a newly enrolled task fixes the same child, parent, snapshot and final identity', () => {
  const current = noMutation(initial());
  const decision = decideContinuation(current, firstFailure(), 200);
  assert.equal(decision.kind, 'continue');
  assert.equal(decision.value.phase, 'reserved');
  assert.equal(decision.value.continuations, 1);
  assert.deepEqual(decision.value.binding, current.binding);
  assert.equal(decision.value.snapshotId, current.snapshotId);
  assert.deepEqual(initial().binding, current.binding);
  assert.equal(current.continuations, 0);
});

for (const code of ['SERVER', 'STREAM_CLOSED', 'TIMEOUT', 'TRANSPORT', 'RATE_LIMIT']) {
  test(`trusted native ${code} ending can reserve a continuation`, () => {
    const evidence = continuationEvidence(history(event('turn/start'), ending(code)));
    assert.equal(decideContinuation(initial(), evidence, 200).kind, 'continue');
  });
}

for (const code of ['AUTH', 'FORBIDDEN', 'QUOTA', 'ACCOUNT_QUOTA', 'INVALID_CONFIG', 'MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'MODEL_UNSUPPORTED', 'CONTEXT_WINDOW_EXCEEDED', 'UNKNOWN', 'WORKSPACE_UNAVAILABLE', 'STORAGE_UNAVAILABLE', 'HTTP_503']) {
  test(`${code} cannot become recoverable by error-message wording`, () => {
    const evidence = continuationEvidence(history(event('turn/start'), ending(code, { message: 'temporary retryable network server timeout' })));
    const result = decideContinuation(initial(), evidence, 200);
    assert.equal(result.kind, 'finalize');
    assert.equal(result.value.final.reason, 'not-recoverable');
  });
}

for (const kind of ['completed', 'aborted', 'max-tokens', 'refusal']) {
  test(`${kind} does not trigger error recovery`, () => {
    const evidence = continuationEvidence(history(event('turn/start'), event('turn/end', { reason: { kind } })));
    assert.equal(decideContinuation(initial(), evidence, 200).kind, 'finalize');
  });
}

test('zero and explicit disable produce final settlement without a reserved input', () => {
  for (const policy of [{ maxContinuations: 0 }, { enabled: false }]) {
    const result = decideContinuation(initial(policy), firstFailure(), 200);
    assert.equal(result.kind, 'finalize');
    assert.equal(result.value.final.reason, 'disabled');
    assert.equal(result.value.attempt, undefined);
  }
});

test('rate limits preserve their durable not-before time without a tight retry', () => {
  const evidence = continuationEvidence(history(event('turn/start'), ending('RATE_LIMIT', { status: 429, providerRetryAfterMs: 2500.2 })));
  const first = decideContinuation(initial(), evidence, 200);
  assert.equal(first.value.attempt.notBefore, 2701);
  const replay = decideContinuation(first.value, evidence, 1000);
  assert.equal(replay.kind, 'reconcile');
  assert.equal(replay.value.attempt.messageId, first.value.attempt.messageId);
  assert.equal(replay.value.attempt.notBefore, 2701);
  for (const providerRetryAfterMs of [NaN, Infinity, -1, '200', Number.MAX_SAFE_INTEGER]) {
    const bad = continuationEvidence(history(event('turn/start'), ending('RATE_LIMIT', { providerRetryAfterMs })));
    assert.equal(decideContinuation(initial(), bad, 200).value.final.reason, 'invalid-retry-delay');
  }
});

test('an inconsistent hard HTTP failure cannot be masked by a temporary code', () => {
  for (const status of [400, 401, 402, 403, 413]) {
    const evidence = continuationEvidence(history(event('turn/start'), ending('SERVER', { status })));
    assert.equal(decideContinuation(initial(), evidence, 200).kind, 'finalize');
  }
});

test('duplicate reviews and receipt reattachment preserve a single reserved message', () => {
  const first = decideContinuation(initial(), firstFailure(), 200);
  const replay = decideContinuation(first.value, firstFailure(), 200);
  assert.equal(replay.kind, 'reconcile');
  assert.equal(replay.value, first.value);
  const accepted = admitted(first.value);
  assert.equal(accepted.phase, 'continuing');
  assert.equal(accepted.continuations, 1);
  const sameCut = decideContinuation(accepted, firstFailure(), 300);
  assert.equal(sameCut.kind, 'reconcile');
  assert.equal(sameCut.value.attempt.messageId, first.value.attempt.messageId);
});

test('new turns, extra prose and successful tools alone do not replenish an episode', () => {
  const first = admitted(decideContinuation(initial(), firstFailure(), 200).value);
  const events = history(event('turn/start'), ending(), event('turn/start'), event('assistant/message', { content: [{ type: 'text', text: 'I made progress' }] }), ...tool(), ending());
  const next = decideContinuation(first, continuationEvidence(events), 300);
  assert.equal(next.kind, 'finalize');
  assert.equal(next.value.final.reason, 'episode-exhausted');
  assert.equal(next.value.continuations, 1);
  assert.equal(next.value.episode, 0);
});

test('an owner-verified successful work checkpoint replenishes once, not for repeated output', () => {
  const first = admitted(decideContinuation(initial(), firstFailure(), 200).value);
  const events = history(event('turn/start'), ending(), event('turn/start'), ...tool(), ending());
  const next = decideContinuation(first, continuationEvidence(events, 0, 4), 300);
  assert.equal(next.kind, 'continue');
  assert.equal(next.value.episode, 1);
  assert.equal(next.value.continuations, 1);
  assert.notEqual(next.value.attempt.messageId, first.attempt.messageId);
  const accepted = admitted(next.value);
  const repeated = history(...events, event('turn/start'), ...tool('call-2'), ending());
  const exhausted = decideContinuation(accepted, continuationEvidence(repeated, 0, 8), 400);
  assert.equal(exhausted.kind, 'finalize');
  assert.equal(exhausted.value.final.reason, 'episode-exhausted');
  assert.equal(exhausted.value.episode, 1);
  assert.equal(exhausted.value.progressKeys.length, 1);
});

test('pending or failed tool effects prohibit automatic resumption', () => {
  const pending = history(event('turn/start'), tool()[0], ending());
  assert.equal(decideContinuation(initial(), continuationEvidence(pending), 200).value.final.reason, 'unknown-effects');
  const failed = tool();
  failed[1].data.message.isError = true;
  failed[1].data.error = { name: 'Error', code: 'EXECUTION_FAILED' };
  assert.equal(decideContinuation(initial(), continuationEvidence(history(event('turn/start'), ...failed, ending())), 200).value.final.reason, 'unknown-effects');
});

test('unmatched and duplicate tool receipts never count as work checkpoints', () => {
  const orphan = history(event('turn/start'), tool()[1], ending());
  assert.equal(continuationEvidence(orphan).unknownEffects, true);
  assert.throws(() => continuationEvidence(orphan, 0, 1), /checkpoint/);
  const repeated = history(event('turn/start'), ...tool(), ...tool(), ending());
  assert.equal(continuationEvidence(repeated).unknownEffects, true);
  assert.throws(() => continuationEvidence(history(event('turn/start'), ending()), 0, 1), /checkpoint/);
});

test('partial, compacted or unfinished histories cannot authorize a decision', () => {
  assert.throws(() => continuationEvidence([{ ...ending(), seq: 5 }]), /complete contiguous/);
  assert.throws(() => continuationEvidence(history(event('turn/start'))), /incomplete/);
  assert.throws(() => continuationEvidence(history(ending(), event('turn/start'))), /incomplete/);
  assert.throws(() => continuationEvidence(history(ending()), 2), /boundary/);
  assert.throws(() => decideContinuation({ ...initial(), checkpointCut: 5 }, firstFailure(), 200), /Stale/);
});

test('receipt identity, payload and cancellation cannot be silently rewritten', () => {
  const current = decideContinuation(initial(), firstFailure(), 200).value;
  assert.throws(() => acknowledgeContinuation(current, receipt('other')), /does not match/);
  const canceled = acknowledgeContinuation(current, receipt(current.attempt.messageId, { state: 'canceled' }));
  assert.throws(() => acknowledgeContinuation(canceled, receipt(current.attempt.messageId)), /revived/);
  assert.throws(() => acknowledgeContinuation(canceled, receipt(current.attempt.messageId, { state: 'canceled', digest: 'b'.repeat(64) })), /digest/);
  assert.throws(() => acknowledgeContinuation(current, receipt(current.attempt.messageId, { checkedCut: 29 })), /Invalid native/);
});

test('extra metadata after a final checkpoint cannot manufacture a later consumed ending', () => {
  const events = history(event('turn/start'), ending('AUTH'));
  const finalizing = decideContinuation(initial(), continuationEvidence(events), 200).value;
  events.push({ seq: events.length, type: 'model/selection', data: {} });
  const duplicate = decideContinuation(finalizing, continuationEvidence(events), 300);
  assert.equal(duplicate.kind, 'finalize');
  assert.equal(duplicate.value, finalizing);
  assert.equal(duplicate.value.continuations, 0);
});

test('final acknowledgement closes one logical task and never reenrolls a historical result', () => {
  const finalizing = decideContinuation(initial(), continuationEvidence(history(event('turn/start'), event('turn/end', { reason: { kind: 'completed' } }))), 200).value;
  assert.throws(() => acknowledgeFinal(finalizing, receipt('other')), /does not match/);
  const finalReceipt = receipt(finalizing.binding.finalNoticeId, { state: 'canceled' });
  const settled = acknowledgeFinal(finalizing, finalReceipt);
  assert.equal(settled.phase, 'settled');
  assert.equal(acknowledgeFinal(settled, finalReceipt), settled);
  assert.equal(decideContinuation(settled, firstFailure(), 300).kind, 'closed');
  assert.equal(decideContinuation({ ...initial(), phase: 'cancelled' }, firstFailure(), 300).kind, 'closed');
});
