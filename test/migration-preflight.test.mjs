import assert from 'node:assert/strict';
import test from 'node:test';
import { preflightMigration } from '../lib/migration.js';
import { historicalHostFamily, hostCompatibility } from '../lib/host/compatibility.js';
import { directoryHistory } from '../lib/host/workspace.js';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { bounded, createNativeHarness, persistFixtureFork, ROUTE } from '../scripts/probe-native.mjs';
import { fixture as hostFixture, start, success } from '../scripts/fixture-host.mjs';

function fixture() {
  const rows = { overrides: [], snapshots: [['snapshot', { id: 'snapshot', presetId: 'preset', policyVersion: 1, expectedWorkspace: '/fixture', role: { id: 'reader' }, budget: { elasticTokens: 16000 } }]],
    runs: [['run', { id: 'run', roleId: 'reader', revision: 'snapshot', parentId: 'parent', childId: 'child', phase: 'accepted' }]], continuations: [], work: [] };
  const sessions = new Map([['parent', { header: { id: 'parent' }, events: [] }],
    ['child', { header: { id: 'child', origin: 'subagent', parentSession: 'parent', agentPreset: 'preset', createdAt: 1 }, events: [{ seq: 0, type: 'user/message', data: {} }] }]]);
  let closed = 0, handles = 0, reads = 0;
  const domain = { table(name) { return { entries: () => rows[name] }; }, async close() { closed++; } };
  const services = { storageDomain: { async open() { return domain; } }, sessionPersistence: {
    async list() { return [...sessions.values()].map(({ header }) => ({ header: structuredClone(header) })); },
    async open(id, access) {
      assert.equal(access, 'read'); handles++;
      return { id, header: structuredClone(sessions.get(id).header), inheritedEventCount: sessions.get(id).inheritedEventCount ?? 0, async read(offset, length) {
        assert.equal(offset, 0); assert.equal(length, undefined); reads++;
        return { events: structuredClone(sessions.get(id).events) };
      }, async close() { handles--; } };
    },
  } };
  const ctx = { get: key => services[key] };
  const preflight = (version = '0.2.3-alpha.2', inventorySessionIds = async () => [...sessions.keys()]) =>
    preflightMigration(ctx, version, { inventorySessionIds });
  return { rows, sessions, services, ctx, preflight, get closed() { return closed; }, get handles() { return handles; }, get reads() { return reads; } };
}

test('retired runtime versions remain valid historical sources only', () => {
  for (const version of ['0.2.2-rc.1', '0.2.2-rc.5', '0.2.3-alpha.2']) {
    assert.ok(historicalHostFamily(version));
    assert.throws(() => hostCompatibility(version), /UNSUPPORTED_DSH/);
  }
  assert.equal(historicalHostFamily('0.2.2-rc.99'), undefined);
});

test('Alpha.4 receipts remain recognizable but downgrade preflight refuses before storage access', async () => {
  const version = '0.2.3-alpha.4';
  assert.equal(historicalHostFamily(version), 'live-policy');
  const ctx = { get() { assert.fail('must not access storage'); } };
  await assert.rejects(preflightMigration(ctx, version, { inventorySessionIds: async () => assert.fail('must not inventory') }),
    /downgrades are not supported/);
});

test('preflight reads offline raw logs twice, preserves historical policy and closes every owner', async () => {
  const f = fixture(); const original = structuredClone(f.rows);
  assert.deepEqual(await f.preflight(), { sourceVersion: '0.2.3-alpha.2', targetVersion: '0.2.3-alpha.3', sessions: 2, snapshots: 1, runs: 1, continuations: 0, work: 0 });
  assert.deepEqual(f.rows, original); assert.equal(f.reads, 4); assert.equal(f.handles, 0); assert.equal(f.closed, 1);
});

for (const phase of ['running', 'settled', 'cancelled']) test(`preflight refuses ${phase} legacy ownership without guessing receipt closure`, async () => {
  const f = fixture(); f.rows.continuations.push(['old-task', { phase }]);
  await assert.rejects(f.preflight(), /receipt protocol is unverified.*old-task/);
  assert.equal(f.closed, 1); assert.equal(f.reads, 0);
});

test('preflight refuses missing services, live writers, orphan work and unresolved startup', async () => {
  for (const mutate of [f => { delete f.services.sessionPersistence; }, f => { f.services.agents = { list: () => [{}] }; },
    f => f.rows.work.push(['orphan-work', {}]), f => { f.rows.runs[0][1].phase = 'uncertain'; }]) {
    const f = fixture(); mutate(f); await assert.rejects(f.preflight(), /MIGRATION_UNVERIFIED/);
    assert.equal(f.handles, 0);
  }
});

test('preflight rejects omitted Sessions, incomplete inventories and inventory drift', async () => {
  const f = fixture();
  await assert.rejects(preflightMigration(f.ctx, '0.2.3-alpha.2'), /independent, complete/);
  await assert.rejects(f.preflight(undefined, async () => ['parent', 'child', 'unreadable']), /does not match/);
  await assert.rejects(f.preflight(undefined, async () => ['parent']), /does not match/);
  let passes = 0;
  await assert.rejects(f.preflight(undefined, async () => ++passes === 1
    ? ['child', 'parent'] : ['child', 'parent', 'unreadable']), /does not match/);
  assert.equal(f.handles, 0);
});

test('ordinary followup durably claimed and admitted by the native loop passes preflight', async () => {
  const h = await createNativeHarness();
  const id = h.parent.id;
  const persistence = h.ctx.get('sessionPersistence');
  const input = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'ordinary queued message' }] });
  let events;
  try {
    h.parent.followup(input);
    await h.parent.whenIdle();
    await persistence.flush();
    const handle = await persistence.open(id, 'read');
    try { ({ events } = await handle.read(0)); } finally { await handle.close(); }
  } finally { await h.close(); }
  assert.ok(events.some(event => event.type === 'agent/inbox/spliced' && event.data.removedCount === 1));
  assert.ok(events.some(event => event.type === 'user/message' && event.data.id === input.id));
  const f = fixture();
  f.sessions.get('parent').events = events;
  await f.preflight();
  const admission = events.findIndex(event => event.type === 'user/message' && event.data.id === input.id);
  f.sessions.get('parent').events = events.slice(0, admission);
  await assert.rejects(f.preflight(), /pending, unverified or uncommitted/);
});

test('preflight accepts an ordinary child completion durably admitted by the native parent', async t => {
  const host = await hostFixture({ childContinuation: { enabled: false } });
  const parentId = host.h.parent.id;
  const forkId = 'preflight-completed-fork';
  const f = fixture();
  let savedFork;
  try {
    const run = success(await start(host));
    assert.equal(run.phase, 'accepted');
    await host.h.waitForSettlement();
    for (const name of Object.keys(f.rows)) f.rows[name] = structuredClone([...host.domain().table(name).entries()]);
    assert.equal(f.rows.continuations.length, 0);
    assert.equal(f.rows.work.length, 0);
    const persistence = host.ctx.get('sessionPersistence');
    await persistence.flush();
    await persistFixtureFork(host.ctx, host.h.parent.session, forkId);
    f.sessions.clear();
    for (const id of [parentId, run.childId, forkId]) {
      const handle = await persistence.open(id, 'read');
      try {
        const saved = structuredClone({ header: handle.header, inheritedEventCount: handle.inheritedEventCount, events: (await handle.read(0)).events });
        if (id === forkId) savedFork = saved;
        else f.sessions.set(id, saved);
      } finally { await handle.close(); }
    }
  } finally { await host.close(); }

  const parent = f.sessions.get(parentId);
  const events = parent.events;
  const splice = events.findIndex(event => event.type === 'agent/inbox/spliced'
    && event.data.inserted.some(message => message.source.kind === 'subagent-settled'));
  assert.ok(splice >= 0, 'native parent must persist the completion notice in the inbox');
  const notice = events[splice].data.inserted.find(message => message.source.kind === 'subagent-settled');
  const admission = events.findIndex(event => event.type === 'user/message' && event.data.id === notice.id);
  assert.ok(admission > splice);
  assert.equal(events[admission].surfaceOp, 'append');
  assert.deepEqual(events[admission].data, notice);
  const child = f.sessions.get(notice.source.senderSessionId);
  assert.equal(child.header.parentSession, parentId);
  const relay = child.events.filter(event => event.type === 'agent/inbox/spliced')
    .flatMap(event => event.data.inserted).find(message => message.source.kind === 'agent-message');
  assert.deepEqual(relay?.source, { kind: 'agent-message', form: 'relay', senderSessionId: parentId });
  assert.equal((await f.preflight()).runs, 1);

  const claim = events.findIndex((event, index) => index > splice && event.type === 'agent/inbox/spliced' && event.data.removedCount > 0);
  assert.ok(claim > splice && claim < admission);
  const changeNotice = change => copy => {
    change(copy[splice].data.inserted.find(message => message.id === notice.id));
    change(copy[admission].data);
  };
  for (const [name, change] of [
    ['still queued', copy => { copy.length = splice + 1; }],
    ['claimed without durable admission', copy => { copy.length = claim + 1; }],
    ['canceled before admission', copy => { copy[claim].data.outcome = 'canceled'; copy.length = claim + 1; }],
    ['stored as a replacement', copy => { copy[admission].surfaceOp = { op: 'replace', startSeq: 0, endSeq: 0 }; }],
    ['from an unknown sender', changeNotice(message => { message.source.senderSessionId = 'unknown-child'; })],
    ['with a legacy continuation ID', changeNotice(message => { message.id = 'agentdeck-final-legacy'; })],
    ['with an unknown receipt field', changeNotice(message => { message.source.receipt = 'unknown'; })],
  ]) await t.test(`refuses a notice ${name}`, async () => {
    parent.events = structuredClone(events);
    change(parent.events);
    await assert.rejects(f.preflight(), /pending, unverified or uncommitted/);
  });
  parent.events = events;
  await t.test('refuses a relay from the receiver itself', async () => {
    const original = child.events;
    child.events = structuredClone(original);
    try {
      const inserted = child.events.filter(event => event.type === 'agent/inbox/spliced')
        .flatMap(event => event.data.inserted).find(message => message.id === relay.id);
      const admitted = child.events.find(event => event.type === 'user/message' && event.data.id === relay.id).data;
      inserted.source.senderSessionId = child.header.id;
      admitted.source.senderSessionId = child.header.id;
      await assert.rejects(f.preflight(), /pending, unverified or uncommitted/);
    } finally { child.events = original; }
  });
  await t.test('refuses a notice whose sender belongs to a different parent', async () => {
    child.header.parentSession = 'another-parent';
    try { await assert.rejects(f.preflight(), /pending, unverified or uncommitted/); }
    finally { child.header.parentSession = parentId; }
  });
  await t.test('checks a persisted fork against the original receiver’s consumed history', async () => {
    assert.equal(savedFork.inheritedEventCount, events.length);
    assert.deepEqual(savedFork.events.slice(0, savedFork.inheritedEventCount), events);
    f.sessions.set(forkId, savedFork);
    try {
      assert.equal((await f.preflight()).sessions, 3);
      const changed = structuredClone(savedFork);
      changed.events[splice].time++;
      f.sessions.set(forkId, changed);
      await assert.rejects(f.preflight(), /Session preflight-completed-fork has (?:an unverified inherited event cut|native inbox history)/);
      // A matching original history cannot discharge an inherited claim cut before admission.
      const cut = claim + 1;
      const marker = { ...savedFork.events[savedFork.inheritedEventCount], seq: cut };
      f.sessions.set(forkId, { ...savedFork, inheritedEventCount: cut, events: [
        ...events.slice(0, cut), marker, { ...events[admission], seq: cut + 1 },
      ] });
      await assert.rejects(f.preflight(), /Session preflight-completed-fork has (?:an unverified inherited event cut|native inbox history)/);
    } finally { f.sessions.delete(forkId); }
  });
});

test('preflight recognizes a consumed RC.5 completion using the historical wire shape', async () => {
  const f = fixture();
  // RC.5 evidence: a next-turn splice, a head claim, then a durable append.
  const summary = 'Background subagent agent-1 finished and will do no further work unless you send it more.';
  const notice = { content: [{ type: 'text', text: summary }, { type: 'text', text: 'Its closing message:' },
    { type: 'text', text: 'Native child completed the isolated proof.' }],
  source: { kind: 'subagent-settled', form: 'notice', summary, stopReason: 'completed', senderSessionId: 'child' },
  role: 'user', id: 'd9e8081d-c549-4688-8662-c0893af7369f' };
  f.sessions.get('parent').events = [
    { seq: 0, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [notice] } },
    { seq: 1, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
    { seq: 2, type: 'user/message', surfaceOp: 'append', data: notice },
  ];
  assert.equal((await f.preflight('0.2.2-rc.5')).runs, 1);
  await assert.rejects(f.preflight('0.2.2-rc.1'), /pending, unverified or uncommitted/);
});

test('preflight refuses a fork whose ordinary inherited prefix was changed', async () => {
  const f = fixture();
  const original = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'original prefix' }] });
  f.sessions.get('parent').events = [{ seq: 0, type: 'user/message', surfaceOp: 'append', data: original }];
  f.sessions.set('fork', {
    header: { id: 'fork', isSeeded: true }, inheritedEventCount: 1,
    events: [
      { seq: 0, type: 'user/message', surfaceOp: 'append', data: { ...original, content: [{ type: 'text', text: 'changed prefix' }] } },
      { seq: 1, type: 'session/end-seed', data: { inherited: true } },
    ],
  });
  await assert.rejects(f.preflight(), /unverified inherited event cut/);
});

test('preflight accepts a consumed native relay from a child to its root', async () => {
  const h = await createNativeHarness({ holdChild: true });
  const f = fixture();
  const parentId = h.parent.id;
  let messageId, childId;
  try {
    childId = success(await h.invoke(ROUTE)).subagentId;
    await bounded(h.adapter.childStarted.promise, 'native relay sender starts');
    const child = h.ctx.agents.get(childId);
    assert.ok(child);
    messageId = await h.ctx.subagents.sendMessage(child, parentId, [{ type: 'text', text: 'native relay' }], {
      signal: new AbortController().signal,
    });
    h.adapter.childGate.resolve();
    await h.waitForSettlement();
    const persistence = h.ctx.get('sessionPersistence');
    await persistence.flush();
    f.rows.runs = [];
    f.sessions.clear();
    for (const id of [parentId, childId]) {
      const handle = await persistence.open(id, 'read');
      try { f.sessions.set(id, structuredClone({ header: handle.header, events: (await handle.read(0)).events })); }
      finally { await handle.close(); }
    }
  } finally { await h.close(); }
  const parent = f.sessions.get(parentId);
  assert.ok(parent.events.some(event => event.type === 'user/message' && event.surfaceOp === 'append'
    && event.data.id === messageId && event.data.source.kind === 'agent-message'));
  assert.equal((await f.preflight('0.2.3-alpha.3')).sessions, 2);
  const child = f.sessions.get(childId);
  // Move only the relay history to a sibling to exercise both sides of the root check.
  const relay = parent.events.filter(event => event.type === 'agent/inbox/spliced')
    .flatMap(event => event.data.inserted).find(message => message.id === messageId);
  const sibling = { header: { id: 'sibling', origin: 'subagent', parentSession: parentId }, events: [
    { seq: 0, type: 'agent/inbox/spliced', data: { target: 'next-step', start: 0, inserted: [relay] } },
    { seq: 1, type: 'agent/inbox/spliced', data: { target: 'next-step', start: 0, removedCount: 1, inserted: [] } },
    { seq: 2, type: 'user/message', surfaceOp: 'append', data: relay },
  ] };
  f.sessions.set(sibling.header.id, sibling);
  assert.equal((await f.preflight()).sessions, 3);
  f.sessions.set('other-root', { header: { id: 'other-root' }, events: [] });
  for (const invalidParent of ['other-root', child.header.id, 'missing-root']) {
    sibling.header.parentSession = invalidParent;
    if (invalidParent === child.header.id) child.header.parentSession = sibling.header.id;
    await assert.rejects(f.preflight(), /native inbox history/);
    child.header.parentSession = parentId;
  }
});

test('preflight accepts native cancellation of ordinary input and refuses the same input while queued', async () => {
  const f = fixture();
  const input = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'cancel this queued message' }] });
  const events = f.sessions.get('parent').events;
  events.push({ seq: 0, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [input] } });
  await assert.rejects(f.preflight(), /pending, unverified or uncommitted/);
  events.push({ seq: 1, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } });
  await f.preflight();
  events[0].data.inserted = [{ ...input, source: { kind: 'subagent-settled' } }];
  await assert.rejects(f.preflight(), /pending, unverified or uncommitted/);
});

test('preflight refuses native inbox evidence even without a plugin continuation row', async () => {
  const f = fixture();
  f.sessions.get('parent').events.push({ seq: 0, type: 'agent/inbox/spliced', data: {} });
  await assert.rejects(f.preflight(), /native inbox history.*unverified/);
  assert.equal(f.handles, 0); assert.equal(f.closed, 1);
});

for (const type of ['working-directory/change', 'workspace-root/change']) {
  test(`${type} invalidates an otherwise matching historical workspace receipt`, async () => {
    const f = fixture();
    delete f.rows.snapshots[0][1].expectedWorkspace;
    const events = f.sessions.get('child').events;
    f.rows.runs[0][1].workspaceCut = { sourceVersion: '0.2.2-rc.5', childId: 'child', parentId: 'parent',
      presetId: 'preset', snapshotId: 'snapshot', createdAt: 1, cwd: '/fixture', cursor: 0,
      directoryHistory: directoryHistory(events) };
    await f.preflight('0.2.2-rc.5');
    events.push({ seq: 1, type, data: { cwd: '/other' } });
    await assert.rejects(f.preflight('0.2.2-rc.5'), /no matching historical workspace receipt/);
  });
}

test('historical workspace eligibility requires matching durable identity and directory history', async () => {
  const valid = () => {
    const f = fixture(); delete f.rows.snapshots[0][1].expectedWorkspace;
    f.rows.runs[0][1].workspaceCut = { sourceVersion: '0.2.2-rc.5', childId: 'child', parentId: 'parent',
      presetId: 'preset', snapshotId: 'snapshot', createdAt: 1, cwd: '/fixture', cursor: 0,
      directoryHistory: directoryHistory(f.sessions.get('child').events) };
    return f;
  };
  await valid().preflight('0.2.2-rc.5');
  const empty = valid();
  empty.sessions.get('child').events = [];
  Object.assign(empty.rows.runs[0][1].workspaceCut, { cursor: -1, directoryHistory: directoryHistory([]) });
  await empty.preflight('0.2.2-rc.5');
  const interrupted = valid();
  interrupted.sessions.get('child').events = [{ seq: 0, type: 'turn/start', data: { turn: 1 } }];
  interrupted.rows.runs[0][1].workspaceCut.cursor = 1;
  await interrupted.preflight('0.2.2-rc.5');
  for (const mutate of [f => { delete f.rows.runs[0][1].workspaceCut; },
    f => { f.rows.runs[0][1].workspaceCut.cursor = 1; },
    f => { f.rows.runs[0][1].workspaceCut.createdAt = 2; },
    f => { f.rows.runs[0][1].workspaceCut.directoryHistory = 'changed'; },
    f => { f.sessions.get('child').header.origin = 'root'; }]) {
    const broken = valid(); mutate(broken);
    await assert.rejects(broken.preflight('0.2.2-rc.5'), /MIGRATION_UNVERIFIED/);
  }
});

test('preflight refuses missing/conflicting references, corrupt durable logs and drift', async () => {
  for (const mutate of [f => { f.rows.snapshots = []; }, f => f.sessions.delete('parent'),
    f => { f.sessions.get('child').header.parentSession = 'another-parent'; },
    f => { f.sessions.get('child').events[0].seq = 1; },
    f => { const original = f.services.sessionPersistence.open; let calls = 0; f.services.sessionPersistence.open = async (...args) => {
      if (++calls === 3) f.sessions.get('child').events.push({ seq: 1, type: 'turn/end', data: {} });
      return original(...args);
    }; }]) {
    const f = fixture(); mutate(f); await assert.rejects(f.preflight(), /MIGRATION_UNVERIFIED/);
    assert.equal(f.handles, 0); assert.equal(f.closed, 1);
  }
});
