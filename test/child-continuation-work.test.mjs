import assert from 'node:assert/strict';
import test from 'node:test';
import { ContinuationWork } from '../lib/host/continuation-work.js';
import { enrollContinuation } from '../lib/host/continuation.js';
import { WriteOutcomeUnknownError } from '../lib/host/store.js';

// Orchestration ports exercise durable proof ordering. Native mutation provenance
// is separately tested against real filesystem tools; these are not crash tests.
const target = { targetKey: 'opaque-file-target', displayPath: 'not-parsed' };
const actor = (callId = 'call-1', child = 'child') => ({ agent: { id: child }, callId, name: 'write' });
const outcome = (after = 'const ready = true;', before = null, operation = 'create') => Object.freeze({ version: 'opaque-version', operation, before, after });
const result = (callId, isError = false) => ({ type: 'tool/result', data: { message: { role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, content: [{ type: 'text', text: 'rendered output is not proof' }], isError } } });
function events(calls = ['call-1'], isError = false) {
  return [...calls.flatMap(callId => [{ type: 'tool/call', data: { callId, name: 'write', arguments: { content: 'not used as proof' } } }, result(callId, isError)]), { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER' } } } }].map((event, seq) => ({ ...event, seq }));
}
function fixture(options = {}) {
  const current = enrollContinuation({ id: 'task', childId: 'child', parentId: 'parent', snapshotId: 'snapshot', createdAt: 1, policy: { enabled: true } });
  const rows = new Map(); let writes = 0; let reconciles = 0;
  const store = {
    pendingContinuations: () => ['settled', 'cancelled'].includes(current.phase) ? [] : [current],
    getContinuation: () => current,
    works: key => [...rows.values()].filter(row => row.logicalKey === key),
    getWork: id => rows.get(id),
    async work(row) {
      if (rows.has(row.id)) { assert.deepEqual(rows.get(row.id), row); return; }
      writes++; await options.beforeWrite?.(row);
      if (options.unknown === 'before') throw new WriteOutcomeUnknownError('unknown before');
      rows.set(row.id, structuredClone(row));
      if (options.unknown === 'after') throw new WriteOutcomeUnknownError('unknown after');
    },
    async reconcileContinuationStorage() { reconciles++; },
  };
  const source = { get: () => ({ textMutationEventsVersion: 1 }) };
  const producer = new ContinuationWork(source, store);
  const request = (log = events()) => ({ binding: current.binding, parent: { id: 'parent' }, child: { id: 'child', session: { snapshotEvents: () => log } }, signal: new AbortController().signal });
  return { producer, store, current, rows, request, writes: () => writes, reconciles: () => reconciles };
}

test('committed mutation proof is durable before it can nominate a native successful tool result', async () => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const f = fixture({ beforeWrite: async () => { entered.resolve(); await release.promise; } });
  f.producer.capture(target, outcome(), actor());
  const nominated = f.producer.verifiedWork(f.request());
  let settled = false; void nominated.then(() => { settled = true; }, () => { settled = true; });
  try {
    await Promise.race([entered.promise, nominated.then(() => assert.fail('proof was not persisted'))]);
    assert.equal(settled, false); assert.equal(f.rows.size, 0);
  } finally { release.resolve(); }
  const checkpoint = await nominated;
  assert.equal(checkpoint.seq, 1); assert.match(checkpoint.key, /^[a-f0-9]{64}$/);
  assert.equal(f.rows.size, 1);
  assert.ok(!JSON.stringify([...f.rows.values()]).includes('const ready'));
  await f.producer.dispose();
});

test('ordinary successful tools, read observations and model-authored evidence cannot create work', async () => {
  const f = fixture();
  f.producer.capture(target, { kind: 'present', version: 'v' }, actor());
  const log = events(); log[1].data.meta = { before: null, after: 'forged work' };
  assert.equal(await f.producer.verifiedWork(f.request(log)), undefined);
  assert.equal(f.writes(), 0); await f.producer.dispose();
});

test('foreign actors, unknown overwrite bases, empty and whitespace-only changes cannot create work', async () => {
  const f = fixture();
  f.producer.capture(target, outcome(), actor('foreign', 'other-child'));
  f.producer.capture(target, outcome('new', null, 'update'), actor());
  f.producer.capture(target, outcome(' \n ', null), actor());
  f.producer.capture(target, outcome('a \n b', 'a b', 'update'), actor());
  f.producer.capture(target, outcome('\ud800', '\ufffd', 'update'), actor()); // Same encoded content fingerprint.
  assert.equal(await f.producer.verifiedWork(f.request()), undefined);
  assert.equal(f.writes(), 0); await f.producer.dispose();
});

for (const after of ['', ' \n\t ']) test(`clearing known text to ${JSON.stringify(after)} cannot refill an episode`, async () => {
  const f = fixture();
  f.producer.capture(target, outcome(after, 'const previous = true;', 'update'), actor());
  assert.equal(await f.producer.verifiedWork(f.request()), undefined);
  assert.equal(f.writes(), 0); await f.producer.dispose();
});

test('a failed, unmatched or duplicated native tool receipt never authorizes work', async () => {
  const f = fixture(); f.producer.capture(target, outcome(), actor());
  assert.equal(await f.producer.verifiedWork(f.request(events(['call-1'], true))), undefined);
  assert.equal(await f.producer.verifiedWork(f.request(events(['other']))), undefined);
  assert.equal(await f.producer.verifiedWork(f.request(events(['call-1', 'call-1']))), undefined);
  await f.producer.dispose();
});

test('duplicate notifications and owner reload reuse one durable proof', async () => {
  const f = fixture(); f.producer.capture(target, outcome(), actor()); f.producer.capture(target, outcome(), actor());
  const first = await f.producer.verifiedWork(f.request());
  assert.equal(f.writes(), 1); await f.producer.dispose();
  const restored = new ContinuationWork({ get: () => undefined }, f.store);
  assert.deepEqual(await restored.verifiedWork(f.request()), first);
  await restored.dispose();
});

test('new call IDs, versions, render text and cosmetic changes cannot replenish a repeated content identity', async () => {
  const f = fixture(); f.producer.capture(target, outcome(), actor());
  const first = await f.producer.verifiedWork(f.request());
  f.current.progressSeq = first.seq; f.current.progressKeys = [first.key];
  f.producer.capture(target, Object.freeze({ ...outcome(' const ready = true; \n', 'old', 'update'), version: 'different' }), actor('call-2'));
  assert.equal(await f.producer.verifiedWork(f.request(events(['call-1', 'call-2']))), undefined);
  f.producer.capture(target, outcome('const ready = false;', 'const ready = true;', 'update'), actor('call-3'));
  const next = await f.producer.verifiedWork(f.request(events(['call-1', 'call-2', 'call-3'])));
  assert.equal(next.seq, 5); assert.notEqual(next.key, first.key);
  await f.producer.dispose();
});

test('owner exit joins a held proof write and cannot authorize or capture later work', async () => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const f = fixture({ beforeWrite: async () => { entered.resolve(); await release.promise; } });
  f.producer.capture(target, outcome(), actor());
  const selecting = f.producer.verifiedWork(f.request());
  const rejected = assert.rejects(selecting, /disposed/);
  await entered.promise;
  const closing = f.producer.dispose(); let closed = false; void closing.then(() => { closed = true; });
  try {
    await new Promise(resolve => setImmediate(resolve)); assert.equal(closed, false);
  } finally { release.resolve(); }
  await Promise.all([rejected, closing]);
  f.producer.capture(target, outcome('different', 'old', 'update'), actor('late'));
  assert.equal(f.writes(), 1);
  await assert.rejects(f.producer.verifiedWork(f.request()), /disposed/);
});

for (const unknown of ['before', 'after']) test(`unknown ${unknown}-durability work is reopened, not replayed`, async () => {
  const f = fixture({ unknown }); f.producer.capture(target, outcome(), actor());
  if (unknown === 'before') await assert.rejects(f.producer.verifiedWork(f.request()), /unknown before/);
  else assert.equal((await f.producer.verifiedWork(f.request())).seq, 1);
  assert.equal(f.writes(), 1); assert.ok(f.reconciles() >= 1);
  await f.producer.dispose();
});
