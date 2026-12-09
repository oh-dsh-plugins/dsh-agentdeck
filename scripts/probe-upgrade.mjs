#!/usr/bin/env node
// Separate processes, native persistence, actual Host plugin and no paid model.
import assert from 'node:assert/strict';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fixture, success, start, ownerSave } from './fixture-host.mjs';
import { bounded, CHILD_TEXT, noticeMessages } from './probe-native.mjs';
const [phase, location, persistence, workingDirectory] = process.argv.slice(2);
const continuation = 'Continue the original authorized task after the host upgrade.';
assert.ok(phase === 'create' || phase === 'resume');
assert.ok(persistence === 'jsonl' || persistence === 'sqlite');
const directory = resolve(location), receipt = join(directory, 'receipt.json');
const expectedCwd = await realpath(workingDirectory ?? directory);
const previous = phase === 'resume' ? JSON.parse(await readFile(receipt, 'utf8')) : undefined;
const f = await fixture({ directory, resumeSessionId: previous?.parentId, holdChild: true, persistence, workingDirectory });
const persistedSessions = async () => {
  const store = f.ctx.get('sessionPersistence');
  await store.flush();
  const entries = await store.list();
  const sessions = [];
  for (const { header: { id } } of entries) {
    const reader = await store.open(id, 'read');
    try { sessions.push({ id, parentSession: reader.header.parentSession ?? null, cwd: reader.header.cwd ?? null }); }
    finally { await reader.close(); }
  }
  return sessions.sort((a, b) => a.id.localeCompare(b.id));
};
const readResult = async childId => {
  const { rawText, nativeStop, resultRevision } = success(await f.call('scene_agent_result', { childId }));
  return { rawText, nativeStop, resultRevision };
};
try {
  if (phase === 'create') {
    const run = success(await start(f));
    await bounded(f.h.adapter.childStarted.promise, 'old-host native child request');
    const child = f.ctx.agents.get(run.childId);
    const snapshot = f.domain().table('snapshots').get(run.revision);
    assert.equal(snapshot.policyVersion, 2);
    const request = f.h.adapter.requests.find(item => item.sessionId === child.id);
    const toolNames = request.tools.map(item => item.name).sort();
    assert.ok(toolNames.includes('read')); assert.ok(!toolNames.includes('write'));
    f.h.adapter.childGate.resolve(); await f.h.waitForSettlement();
    assert.equal(noticeMessages(f.h).length, 1);
    const sessions = await persistedSessions();
    assert.deepEqual(sessions, [
      { id: run.childId, parentSession: f.h.parent.id, cwd: expectedCwd },
      { id: f.h.parent.id, parentSession: null, cwd: expectedCwd },
    ].sort((a, b) => a.id.localeCompare(b.id)));
    const originalResult = await readResult(run.childId);
    assert.equal(originalResult.rawText, CHILD_TEXT);
    assert.equal(originalResult.nativeStop.kind, 'completed');
    assert.ok(originalResult.resultRevision);
    await ownerSave(f, 'reader', "schemaVersion: 1\nid: reader\ninstructions: Upgrade override sentinel applies to future tasks only.\n");
    await writeFile(receipt, JSON.stringify({ parentId: f.h.parent.id, run, snapshot, presetId: child.session.header.agentPreset, toolNames, sessions, originalResult }, null, 2), { flag: 'wx' });
  } else {
    assert.equal(f.h.parent.id, previous.parentId);
    assert.deepEqual(await persistedSessions(), previous.sessions, 'The stored parent and child must reopen with their original working directories');
    assert.deepEqual(f.domain().table('snapshots').get(previous.run.revision), previous.snapshot, 'Upgrade must not rewrite snapshots');
    const savedRun = f.domain().table('runs').get(previous.run.id);
    assert.equal(savedRun.childId, previous.run.childId);
    assert.equal(savedRun.revision, previous.run.revision);
    assert.match(f.domain().table('overrides').get('reader').text, /Upgrade override sentinel/);
    assert.deepEqual(await readResult(previous.run.childId), previous.originalResult, 'The original child result must survive the cold reopen');
    success(await f.call('scene_agent_control', { action: 'continue', childId: previous.run.childId, message: continuation }));
    await bounded(f.h.adapter.childStarted.promise, 'upgraded-host original child request');
    const child = f.ctx.agents.get(previous.run.childId);
    assert.ok(child); assert.equal(child.session.header.parentSession, previous.parentId);
    assert.equal(child.session.header.agentPreset, previous.presetId);
    const request = f.h.adapter.requests.find(item => item.sessionId === child.id);
    assert.ok(request.messages.some(message => message.role === 'user' && message.content.some(block =>
      block.type === 'text' && block.text === continuation)), 'The original child must receive the requested continuation message');
    assert.deepEqual(request.tools.map(item => item.name).sort(), previous.toolNames);
    assert.equal(request.maxTokens, undefined, 'Native output defaults remain native on cold resume');
    const prompt = request.messages.filter(item => item.role === 'system').flatMap(item => item.content).map(item => item.text ?? '').join('\n');
    assert.ok(prompt.includes(previous.snapshot.role.instructions)); assert.doesNotMatch(prompt, /Upgrade override sentinel/);
    assert.ok(f.h.starts.every(item => item.id === previous.run.childId));
    f.h.adapter.childGate.resolve(); await f.h.waitForSettlement();
    const notices = noticeMessages(f.h);
    assert.equal(notices.length, 1);
    assert.equal(notices[0].source.senderSessionId, previous.run.childId);
    const result = await readResult(previous.run.childId);
    assert.equal(result.rawText, CHILD_TEXT); assert.equal(result.nativeStop.kind, 'completed');
    assert.ok(result.resultRevision);
    assert.notEqual(result.resultRevision, previous.originalResult.resultRevision, 'Continuation must produce a new result on the original child');
  }
  console.log(JSON.stringify({ phase, persistence, host: process.env.AGENTDECK_EXPECT_DSH_VERSION, parentId: f.h.parent.id, childId: previous?.run.childId ?? f.h.starts[0].id, verified: true }));
} finally { await f.close(); }
