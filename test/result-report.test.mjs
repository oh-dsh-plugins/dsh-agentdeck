import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCompletionReport } from '../lib/host/result-report.js';
import { executionPolicy, readRunResult } from '../lib/host/results.js';

const report = { status: 'completed', summary: 'Checked the authorized files.', evidence: ['typecheck exit 0'], coverage: { files: 2 }, artifacts: [], limitations: ['No paid model evaluation.'] };
const block = (value = report) => '```agentdeck-result-v1\n' + JSON.stringify(value) + '\n```';
const text = value => ({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: value }] } } });
const start = turn => ({ type: 'turn/start', data: { turn } });
const end = kind => ({ type: 'turn/end', data: { reason: { kind } } });
const run = { id: 'run', childId: 'child', parentId: 'parent', revision: 'snapshot', phase: 'accepted' };
const query = events => ({ events: async () => events, status: () => 'idle' });

for (const source of [JSON.stringify({ status: 'completed' }), '```json\n' + JSON.stringify(report) + '\n```', '```\n' + JSON.stringify(report) + '\n```']) {
  test('legacy completion reports retain their permissive entire-object contract: ' + source.slice(0, 20), () => {
    const parsed = parseCompletionReport(source);
    assert.equal(parsed.valid, true);
    assert.equal(parsed.format, 'legacy-json');
    assert.equal(parsed.value.status, 'completed');
  });
}

test('versioned report accepts a required human prefix and preserves evidence objects', async () => {
  const source = 'STATUS: DONE\n\n已完成检查。\n\n' + block(report) + '\n';
  const result = await readRunResult(query([start(1), text(source), end('completed')]), run);
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.report, { format: 'agentdeck-result-v1', valid: true, reason: 'valid', status: 'completed', hasEvidence: true });
  assert.equal(result.nativeOutcome, 'completed');
  assert.deepEqual(result.coverage, { files: 2 });
  assert.equal(result.rawText, source);
});

for (const [claim, status] of [['INCOMPLETE', 'partial'], ['INCOMPLETE', 'cancelled'], ['BLOCKED', 'failed'], ['BLOCKED', 'partial']]) {
  test('explicit status prefix agrees with a non-completed report: ' + claim + '/' + status, () => {
    assert.equal(parseCompletionReport('STATUS: ' + claim + '\n' + block({ ...report, status })).valid, true);
  });
}

const rejected = [
  ['plain status is not a completion report', 'STATUS: DONE\nFinished.', 'missing-report'],
  ['embedded JSON is not searched', 'Example: ' + JSON.stringify(report), 'missing-report'],
  ['a quoted report example is not a report', '````markdown\n' + block() + '\n````', 'missing-report'],
  ['a report followed by prose is not terminal', block() + '\nMore text.', 'nonterminal-report'],
  ['duplicate reports are ambiguous', block() + '\n' + block(), 'multiple-reports'],
  ['an incomplete report stays unverified', '```agentdeck-result-v1\n' + JSON.stringify(report), 'incomplete-report'],
  ['an invalid JSON payload stays unverified', '```agentdeck-result-v1\n{bad}\n```', 'invalid-json'],
  ['an incomplete v1 object is not silently treated as legacy', block({ status: 'completed' }), 'invalid-report'],
  ['a conflicting prefix stays unverified', 'STATUS: BLOCKED\n' + block(), 'conflicting-status'],
  ['contradictory human claims stay unverified', 'STATUS: DONE\nSTATUS: INCOMPLETE\n' + block(), 'conflicting-status'],
  ['unknown report status stays unverified', block({ ...report, status: 'success' }), 'invalid-report'],
];
for (const [name, source, reason] of rejected) test(name, async () => {
  const result = await readRunResult(query([start(1), text(source), end('completed')]), run);
  assert.equal(result.status, 'finished-unverified');
  assert.equal(result.report.valid, false);
  assert.equal(result.report.reason, reason);
  assert.equal(result.rawText, source);
});

for (const fields of [
  '"status":"failed","status":"completed"',
  '"status":"completed","status":"failed"',
  '"status":"completed","status":"completed"',
  String.raw`"status":"failed","st\u0061tus":"completed"`,
]) test('v1 rejects duplicate top-level status fields: ' + fields, async () => {
  const body = JSON.stringify(report).replace('"status":"completed"', fields);
  const source = '```agentdeck-result-v1\n' + body + '\n```';
  const result = await readRunResult(query([start(1), text(source), end('completed')]), run);
  assert.equal(result.status, 'finished-unverified');
  assert.deepEqual(result.report, { format: 'agentdeck-result-v1', valid: false, reason: 'invalid-report' });
  assert.equal(result.rawText, source);
});

test('v1 duplicate-field checks are scoped to decoded top-level keys, not evidence or quoted text', () => {
  const duplicateSummary = JSON.stringify(report).replace('"summary":', '"summary":"Contradictory summary","summary":');
  assert.equal(parseCompletionReport('```agentdeck-result-v1\n' + duplicateSummary + '\n```').valid, false);
  const body = JSON.stringify({ ...report, summary: 'A quoted "status":"failed" string with \\ escapes and {braces}, [arrays].', evidence: [{ status: 'failed' }, { status: 'completed' }], coverage: { status: 'checked' }, 'quoted"key,{}': 'ordinary value' });
  const parsed = parseCompletionReport('```agentdeck-result-v1\n' + body + '\n```');
  assert.equal(parsed.valid, true);
  assert.deepEqual(parsed.value, JSON.parse(body));
});

test('legacy duplicate fields keep their historical last-value behavior', () => {
  const body = '{"status":"failed","status":"completed"}';
  for (const source of [body, '```json\n' + body + '\n```']) {
    const parsed = parseCompletionReport(source);
    assert.equal(parsed.format, 'legacy-json');
    assert.equal(parsed.valid, true);
    assert.equal(parsed.value.status, 'completed');
  }
});

test('ordinary code fences do not contribute a STATUS example or duplicate report', () => {
  const source = '```text\nSTATUS: BLOCKED\n```\n' + block();
  assert.equal(parseCompletionReport(source).valid, true);
});

for (const [native, expected] of [['error', 'failed'], ['blocked', 'blocked'], ['max-tokens', 'partial'], ['aborted', 'cancelled'], ['interrupted', 'cancelled'], ['new-kind', 'finished-unverified']]) {
  test('native terminal dominates a valid v1 self-report: ' + native, async () => {
    const result = await readRunResult(query([start(1), text(block()), end(native)]), run);
    assert.equal(result.status, expected);
    assert.equal(result.report.valid, true);
    assert.equal(result.report.status, 'completed');
    assert.equal(result.nativeOutcome, native === 'new-kind' ? 'unknown' : native);
    assert.equal(result.nativeStop.kind, native, 'the exact saved kind remains available');
    assert.equal(result.diagnostics.length, native === 'new-kind' ? 1 : 0);
  });
}

test('oversized unknown native kinds stay bounded while exact stop data remains revision-paged', async () => {
  const kind = 'future-' + 'x'.repeat(1_000_000);
  const events = [start(1), text(block()), end(kind)];
  const first = await readRunResult(query(events), run, 0, 100);
  assert.equal(first.status, 'finished-unverified');
  assert.equal(first.nativeOutcome, 'unknown');
  assert.equal(first.nativeStopTruncated, true);
  assert.ok(JSON.stringify(first).length < 2500, 'an unknown kind must not bypass the bounded preview');
  let offset = 0;
  let raw = '';
  do {
    const page = await readRunResult(query(events), run, offset, 50_000, first.resultRevision, undefined, 'nativeStop');
    assert.equal(page.resultRevision, first.resultRevision);
    assert.ok(page.rawText.length <= 50_000);
    raw += page.rawText;
    offset = page.nextOffset;
  } while (offset !== undefined);
  assert.equal(JSON.parse(raw).kind, kind);
  await assert.rejects(readRunResult(query([start(1), text(block()), end(kind + 'changed')]), run, 1, 100, first.resultRevision, undefined, 'nativeStop'), /revision/);
});

test('prior turns, tool drafts and idle status cannot publish a completed v1 result', async () => {
  const previous = [start(1), text(block()), end('completed')];
  const fresh = await readRunResult(query([...previous, start(2)]), run);
  assert.equal(fresh.status, 'end-unconfirmed');
  assert.equal(fresh.nativeOutcome, null);
  assert.equal(fresh.report.valid, false);
  const draft = text(block());
  draft.data.message.content.push({ type: 'tool-call', name: 'read' });
  const failed = await readRunResult(query([start(1), draft, end('error')]), run);
  assert.equal(failed.report.valid, false);
  assert.equal(failed.provisionalText, true);
  assert.equal(failed.rawText, block());
  const idle = await readRunResult(query([text(block())]), run);
  assert.equal(idle.status, 'pending');
});

test('an unmatched start requires live activity to show running', async () => {
  const events = [start(1), text('x'.repeat(300))];
  const active = { ...query(events), status: () => 'running' };
  const running = await readRunResult(active, run, 0, 30);
  assert.equal(running.status, 'running');
  for (const status of ['idle', undefined]) {
    const inactive = { ...query(events), status: () => status };
    const reopened = await readRunResult(inactive, run, 0, 30);
    assert.equal(reopened.status, 'end-unconfirmed');
    assert.equal(reopened.nativeStop, null);
    await assert.rejects(readRunResult(inactive, run, running.nextOffset, 30, running.resultRevision), /revision/);
  }
  assert.equal((await readRunResult({ ...query([]), status: () => 'running' }, run)).status, 'running');
});

test('self-reported status and evidence presence are independent of native outcome and preview size', async () => {
  for (const source of ['{"status":"completed","rows":0}', block({ ...report, evidence: [] })]) {
    const result = await readRunResult(query([start(1), text(source), end('completed')]), run);
    assert.equal(result.status, 'completed');
    assert.equal(result.report.status, 'completed');
    assert.equal(result.report.hasEvidence, false);
    assert.equal(result.rawText, source);
  }
  const source = block({ ...report, evidence: ['x'.repeat(500)] });
  const result = await readRunResult(query([start(1), text(source), end('error')]), run, 0, 30);
  assert.equal(result.status, 'failed');
  assert.equal(result.report.status, 'completed');
  assert.equal(result.report.hasEvidence, true);
  assert.deepEqual(result.evidence, []);
  const active = await readRunResult({ ...query([start(1), text(source)]), status: () => 'running' }, run);
  assert.equal(active.report.status, undefined);
});

test('versioned reports keep whole original text and revision-bound pagination', async () => {
  const source = 'STATUS: DONE\n' + '说明'.repeat(100) + '\n' + block();
  const events = [start(1), text(source), end('completed')];
  const first = await readRunResult(query(events), run, 0, 30);
  let combined = first.rawText;
  let page = first;
  while (page.nextOffset !== undefined) {
    page = await readRunResult(query(events), run, page.nextOffset, 80, first.resultRevision);
    combined += page.rawText;
  }
  assert.equal(combined, source);
  const usage = text(source); usage.data.usage = { inputTokens: 9 };
  const same = await readRunResult(query([start(1), usage, end('completed')]), run);
  assert.equal(same.resultRevision, first.resultRevision);
  await assert.rejects(readRunResult(query([...events, start(2)]), run, first.nextOffset, 80, first.resultRevision), /revision/);
});

test('execution policy is read-only and never invents native or missing limits', () => {
  const snapshot = { policyVersion: 1, budget: { elasticTokens: 48000, safeInputTokens: 30000, targetTokens: 24000 }, model: { maxTokens: 4000 } };
  const before = JSON.stringify(snapshot);
  assert.deepEqual(executionPolicy(snapshot), { version: 1, recovery: 'legacy', limits: { inputTokens: 30000, targetTokens: 24000, outputTokens: 4000 } });
  assert.equal(JSON.stringify(snapshot), before);
  assert.deepEqual(executionPolicy({ ...snapshot, policyVersion: 2 }), { version: 2, recovery: 'native', limits: null });
  assert.deepEqual(executionPolicy(), { version: null, recovery: 'unknown', limits: null });
  assert.equal(executionPolicy({ policyVersion: 1, model: {} }).limits.inputTokens, null);
  assert.equal(executionPolicy({ ...snapshot, budget: { elasticTokens: NaN } }).limits.inputTokens, null);
});
