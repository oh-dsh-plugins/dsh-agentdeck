import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import SubagentRuntime from '@deepseek-ai/dsh-subagent';
import { LlmError, resolveRetryPolicy } from '@deepseek-ai/dsh-llm';
import * as LlmRetry from '@deepseek-ai/dsh-llm-retry';
import { settlementStartService } from '../lib/host/native.js';
import { fixture, start, success, text } from '../scripts/fixture-host.mjs';
import { bounded, deferred, noticeMessages } from '../scripts/probe-native.mjs';

function supports(value) {
  try { settlementStartService(value); return true; } catch { return false; }
}

test('default delegation uses native same-child request retries before notifying the parent', async t => {
  const retryPolicy = resolveRetryPolicy({ mode: 'normal', maxRetries: 1, backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 } });
  for (const [code, exhausted] of [['SERVER', false], ['TRANSPORT', false], ['SERVER', true]]) {
    await t.test(`${code}: ${exhausted ? 'retry exhausted' : 'retry succeeds'}`, async () => {
      const f = await fixture({ retryPolicy });
      const retryStarted = deferred();
      const finishRetry = deferred();
      try {
        await bounded(f.ctx.plugin(LlmRetry), 'native DSH retry plugin');
        const catalog = success(await f.call('scene_agent_catalog'));
        assert.equal(catalog.runtime.childContinuation.enabled, false);
        const { adapter, parent, starts, ends, events } = f.h;
        const stream = adapter.stream.bind(adapter);
        const requests = [];
        adapter.stream = async function* (options) {
          if (options.sessionId !== parent.id) {
            requests.push(options);
            if (requests.length === 1) throw new LlmError('Temporary fixture provider failure', code);
            retryStarted.resolve();
            await finishRetry.promise;
            if (exhausted) throw new LlmError('Temporary fixture provider failure', code);
          }
          yield* stream(options);
        };
        const run = success(await start(f));
        await bounded(retryStarted.promise, 'same-child native retry');
        const insertedNotices = () => events.flatMap(({ session, event }) =>
          session === parent.session && event.type === 'agent/inbox/spliced'
            ? event.data.inserted.filter(message => message.source.kind === 'subagent-settled') : []);
        assert.deepEqual(starts.map(value => value.id), [run.childId]);
        assert.deepEqual(requests.map(request => request.sessionId), [run.childId, run.childId]);
        assert.deepEqual(requests[0].messages, requests[1].messages);
        assert.equal(ends.length, 0);
        assert.equal(insertedNotices().length, 0);
        assert.equal(noticeMessages(f.h).length, 0);
        assert.equal([...f.domain().table('continuations').entries()].length, 0);
        finishRetry.resolve();
        await f.h.waitForSettlement();
        assert.equal(requests.length, 2);
        assert.equal(ends.length, 1);
        const notices = insertedNotices();
        assert.equal(notices.length, 1);
        assert.equal(notices[0].source.senderSessionId, run.childId);
        assert.equal(notices[0].source.stopReason, exhausted ? 'error' : 'completed');
        assert.equal(noticeMessages(f.h).length, 1);
      } finally {
        finishRetry.resolve();
        await f.close();
      }
    });
  }
  t.diagnostic('agentdeck behavior: native-request-retry passed');
});

test('explicit legacy recovery resumes the same child or refuses before acceptance', async () => {
  const f = await fixture({ childContinuation: { enabled: true }, holdChild: true });
  try {
    const catalog = success(await f.call('scene_agent_catalog'));
    assert.equal(catalog.runtime.childContinuation.enabled, true);
    assert.equal(catalog.runtime.childContinuation.maxContinuations, 1);
    const capable = supports(f.ctx.get('subagents'));
    assert.equal(catalog.runtime.childContinuation.available, capable);
    f.h.adapter.failNextChildRequest = true;
    const outcome = await start(f);
    if (!capable) {
      assert.equal(outcome.isError, true);
      assert.match(text(outcome), /lacks durable pre-notification continuation APIs/);
      assert.equal(f.h.starts.length, 0);
      assert.equal([...f.domain().table('runs').entries()].length, 0);
      assert.equal([...f.domain().table('continuations').entries()].length, 0);
      assert.equal(noticeMessages(f.h).length, 0);
      return;
    }
    const run = success(outcome);
    const logical = f.domain().table('continuations').get(run.id);
    assert.equal(logical.binding.childId, run.childId);
    assert.equal(logical.policy.enabled, true);
    assert.equal(noticeMessages(f.h).length, 0);
    f.h.adapter.childGate.resolve();
    await f.h.waitForSettlement();
    const settled = f.domain().table('continuations').get(run.id);
    assert.equal(settled.phase, 'settled');
    assert.equal(settled.continuations, 1);
    assert.equal(settled.final.kind, 'completed');
    assert.equal(settled.binding.childId, run.childId);
    assert.deepEqual(f.h.starts.map(value => value.id), [run.childId]);
    assert.equal(f.h.adapter.requests.filter(request => request.sessionId === run.childId).length, 2);
    assert.equal(noticeMessages(f.h).length, 1);
  } finally { await f.close(); }
});

test('standalone legacy recovery probe reports the adapted prerequisites', () => {
  const result = spawnSync(process.execPath, ['scripts/probe-continuation-contract.mjs'], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(result.error, undefined);
  if (supports(SubagentRuntime.prototype)) {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).required, true);
  } else {
    assert.equal(result.status, 1);
    assert.match(result.stderr, /AGENTDECK_CONTINUATION_DEPENDENCY/);
  }
});
