import assert from 'node:assert/strict';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import Storage, { StorageError, storageBackendServiceKey } from '@deepseek-ai/dsh-storage';
import * as Domains from '@deepseek-ai/dsh-storage-domain';
import { AgentDeckStore, WriteOutcomeUnknownError } from '../lib/host/store.js';
import { enrollContinuation, decideContinuation, acknowledgeContinuation, acknowledgeFinal } from '../lib/host/continuation.js';

const initial = (id = 'task-1') => enrollContinuation({ id, childId: `${id}-child`, parentId: 'parent-1', snapshotId: 'snapshot-1', createdAt: 100, policy: { enabled: true } });
const failure = { cut: 2, terminalSeq: 1, progressSeq: -1, unknownEffects: false, terminal: { kind: 'error', error: { code: 'SERVER' } } };
const reserved = (value) => decideContinuation(value, failure, 200).value;
const receipt = messageId => ({ messageId, state: 'pending', digest: 'a'.repeat(64), checkedCut: 10, admittedAt: 9 });

// The real DomainFacility owns validation, commit ordering and quarantine. Only
// its backend is injected so both sides of an uncertain durable cut are exact.
async function fixture() {
  const root = new Context();
  const medium = new Map();
  const control = { fail: undefined, writes: 0, opens: 0, held: undefined, entered: undefined };
  let active = false;
  await root.plugin(Storage);
  const backend = {
    kv: {
      async open(descriptor) {
        assert.equal(active, false, 'domain must close before reopening');
        active = true; control.opens += 1;
        let closed = false;
        return {
          async loadAll() { return { tables: Object.fromEntries(descriptor.tables.map(name => [name, Object.fromEntries(medium.get(name) ?? [])])), global: null }; },
          async putRecord(table, key, value) {
            assert.equal(closed, false); control.writes += 1;
            const mode = control.fail; control.fail = undefined;
            control.entered?.();
            await control.held;
            if (mode === 'before') throw new StorageError('unknown-state', 'injected before durability');
            if (!medium.has(table)) medium.set(table, new Map());
            medium.get(table).set(key, structuredClone(value));
            if (mode === 'after') throw new StorageError('unknown-state', 'injected after durability');
          },
          async deleteRecord(table, key) { medium.get(table)?.delete(key); },
          async deleteRecords(table, keys) { for (const key of keys) medium.get(table)?.delete(key); },
          async setGlobal() { throw new Error('This fixture has no global slot'); },
          async close() { if (closed) return; closed = true; active = false; },
        };
      },
    },
    async close() { assert.equal(active, false); },
  };
  root.get('storage').backend.register('continuation-fixture', backend);
  root.provide(storageBackendServiceKey('continuation-fixture'), backend);
  await root.plugin(Domains, { backend: 'continuation-fixture' });
  let store = await AgentDeckStore.open(root);
  return { control, medium, get store() { return store; },
    async reopen() { await store.close(); store = await AgentDeckStore.open(root); },
    async close() { await store.close(); await root.fiber.dispose(); },
  };
}

test('logical checkpoints survive real domain reopen without rewriting role snapshots', async () => {
  const f = await fixture();
  try {
    const first = initial();
    await f.store.continuation(first);
    await f.store.continuation(reserved(first), 0);
    assert.equal(f.store.snapshots().length, 0);
    assert.equal(f.store.runs().length, 0);
    await f.reopen();
    assert.deepEqual(f.store.getContinuation(first.id), reserved(first));
    assert.deepEqual(f.store.pendingContinuations('parent-1').map(value => value.id), [first.id]);
    assert.equal(f.store.pendingContinuations('unrelated-parent').length, 0);
  } finally { await f.close(); }
});

test('a pending checkpoint is not published until its durable backend write completes', async () => {
  const f = await fixture();
  try {
    const first = initial();
    let release, entered;
    f.control.held = new Promise(resolve => { release = resolve; });
    const inWrite = new Promise(resolve => { entered = resolve; });
    f.control.entered = entered;
    const pending = f.store.continuation(first);
    await inWrite;
    assert.equal(f.store.getContinuation(first.id), undefined);
    release(); await pending;
    assert.deepEqual(f.store.getContinuation(first.id), first);
  } finally { await f.close(); }
});

test('duplicate callbacks do not write twice, and concurrent stale revisions cannot overwrite', async () => {
  const f = await fixture();
  try {
    const first = initial();
    await f.store.continuation(first);
    const next = reserved(first);
    await Promise.all([f.store.continuation(next, 0), f.store.continuation(structuredClone(next), 0)]);
    assert.equal(f.control.writes, 2);
    const candidates = [
      { ...next, revision: 2, phase: 'continuing' },
      { ...next, revision: 2, phase: 'cancelled' },
    ];
    const outcomes = await Promise.allSettled(candidates.map(value => f.store.continuation(value, 1)));
    assert.equal(outcomes.filter(value => value.status === 'fulfilled').length, 1);
    assert.equal(outcomes.filter(value => value.status === 'rejected').length, 1);
    assert.equal(f.store.getContinuation(first.id).revision, 2);
  } finally { await f.close(); }
});

for (const mode of ['before', 'after']) {
  test(`uncertain ${mode}-durability write is reconciled by reopen, never blindly retried`, async () => {
    const f = await fixture();
    try {
      const first = initial();
      await f.store.continuation(first);
      f.control.fail = mode;
      const target = reserved(first);
      await assert.rejects(f.store.continuation(target, 0), WriteOutcomeUnknownError);
      assert.throws(() => f.store.getContinuation(first.id), /reopen/);
      assert.throws(() => f.store.runs(), /reopen/);
      await assert.rejects(f.store.continuation(target, 0), /reopen/);
      const writes = f.control.writes;
      await f.store.reconcileContinuationStorage();
      assert.equal(f.control.writes, writes, 'refresh must not retry the mutation');
      assert.equal(f.control.opens, 2);
      assert.equal(f.store.getContinuation(first.id).revision, mode === 'after' ? 1 : 0);
      if (mode === 'after') {
        await f.store.continuation(target, 0);
        assert.equal(f.control.writes, writes, 'a durable identical checkpoint is already committed');
      }
    } finally { await f.close(); }
  });
}

test('task identities, original policy and closed tasks cannot be replaced by a new enrollment', async () => {
  const f = await fixture();
  try {
    const first = initial();
    await f.store.continuation(first);
    for (const patch of [
      { parentId: 'other' }, { snapshotId: 'other' }, { binding: { ...first.binding, childId: 'other' } },
      { policy: { enabled: true, maxContinuations: 4 } },
    ]) await assert.rejects(f.store.continuation({ ...first, ...patch, revision: 1 }, 0), /identity/);
    const next = { ...first, revision: 1, phase: 'cancelled' };
    await f.store.continuation(next, 0);
    await assert.rejects(f.store.continuation({ ...first, revision: 2 }, 1), /reenrolled/);
    await f.reopen();
    assert.equal(f.store.pendingContinuations().length, 0);
    assert.equal(f.store.getContinuation(first.id).phase, 'cancelled');
  } finally { await f.close(); }
});

test('committed-work facts survive real domain reopen without rebinding or duplicate writes', async () => {
  const f = await fixture();
  try {
    const owner = initial(); await f.store.continuation(owner);
    const value = { id: '1'.repeat(64), key: '2'.repeat(64), logicalKey: owner.id, childId: owner.binding.childId, snapshotId: owner.snapshotId, callId: 'write-call', name: 'write', before: null, after: '3'.repeat(64) };
    await Promise.all([f.store.work(value), f.store.work(structuredClone(value))]);
    assert.equal(f.control.writes, 2);
    await f.reopen(); assert.deepEqual(f.store.getWork(value.id), value);
    assert.deepEqual(f.store.works(owner.id), [value]);
    await assert.rejects(f.store.work({ ...value, after: '4'.repeat(64) }), /cannot change/);
    await assert.rejects(f.store.work({ ...value, id: '5'.repeat(64), snapshotId: 'foreign' }), /exact enrolled/);
    await f.store.continuation({ ...owner, revision: 1, phase: 'cancelled' }, 0);
    await assert.rejects(f.store.work({ ...value, id: '6'.repeat(64) }), /unclosed/);
  } finally { await f.close(); }
});

for (const mode of ['before', 'after']) test(`committed-work unknown ${mode}-durability quarantines the whole real domain`, async () => {
  const f = await fixture();
  try {
    const owner = initial(); await f.store.continuation(owner);
    const value = { id: '1'.repeat(64), key: '2'.repeat(64), logicalKey: owner.id, childId: owner.binding.childId, snapshotId: owner.snapshotId, callId: 'write-call', name: 'write', before: null, after: '3'.repeat(64) };
    f.control.fail = mode;
    await assert.rejects(f.store.work(value), WriteOutcomeUnknownError);
    assert.throws(() => f.store.getWork(value.id), /reopen/);
    assert.throws(() => f.store.pendingContinuations(), /reopen/);
    const writes = f.control.writes; await f.store.reconcileContinuationStorage();
    assert.equal(f.control.writes, writes);
    assert.deepEqual(f.store.getWork(value.id), mode === 'after' ? value : undefined);
  } finally { await f.close(); }
});

test('final admission and continuation admission remain separate durable facts', async () => {
  const f = await fixture();
  try {
    const first = initial();
    await f.store.continuation(first);
    const next = reserved(first);
    await f.store.continuation(next, 0);
    const accepted = acknowledgeContinuation(next, receipt(next.attempt.messageId));
    await f.store.continuation(accepted, 1);
    const finalizing = decideContinuation(accepted, { ...failure, cut: 12 }, 300).value;
    await f.store.continuation(finalizing, 2);
    const settled = acknowledgeFinal(finalizing, receipt(finalizing.binding.finalNoticeId));
    await f.store.continuation(settled, 3);
    await f.reopen();
    assert.equal(f.store.getContinuation(first.id).phase, 'settled');
    assert.equal(f.store.getContinuation(first.id).final.receipt.state, 'pending');
    assert.equal(f.store.pendingContinuations().length, 0);
  } finally { await f.close(); }
});
