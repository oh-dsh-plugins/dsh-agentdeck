import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import SubagentRuntime from '@deepseek-ai/dsh-subagent';
import { settlementStartService } from '../lib/host/native.js';
import { fixture, start, success, text } from '../scripts/fixture-host.mjs';
import { noticeMessages } from '../scripts/probe-native.mjs';

function supports(value) {
  try { settlementStartService(value); return true; } catch { return false; }
}

test('actual default Host entry either binds native ownership or refuses before accepting a child', async () => {
  const f = await fixture({ childContinuation: null, holdChild: true });
  try {
    const catalog = success(await f.call('scene_agent_catalog'));
    assert.equal(catalog.runtime.childContinuation.enabled, true);
    assert.equal(catalog.runtime.childContinuation.maxContinuations, 1);
    const capable = supports(f.ctx.get('subagents'));
    assert.equal(catalog.runtime.childContinuation.available, capable);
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
    assert.equal(f.domain().table('continuations').get(run.id).phase, 'settled');
    assert.equal(noticeMessages(f.h).length, 1);
  } finally { await f.close(); }
});

test('matrix prerequisite probe cannot pass an unmodified host merely because ordinary fixtures opt out', () => {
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
