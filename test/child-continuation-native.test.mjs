import assert from 'node:assert/strict';
import test from 'node:test';
import { NativeDelegator, NativeDelegationFailure } from '../lib/host/native.js';

const binding = { childId: 'reserved-child', logicalKey: 'logical-task', finalNoticeId: 'final-notice', coordinator: 'agentdeck-child-continuation' };

for (const service of [
  {},
  { settlementContinuationVersion: 1 },
  { settlementContinuationVersion: 1, bindSettlementStart() {}, registerSettlementCoordinator() {} },
  { settlementContinuationVersion: 1, bindSettlementStart() {}, registerSettlementCoordinator() {}, reattachSettlement() {} },
  { settlementContinuationVersion: 0, bindSettlementStart() {}, registerSettlementCoordinator() {}, reattachSettlement() {}, reconcileFinalDelivery() {} },
]) test('bound startup rejects an incomplete native continuation dependency before tool preparation', async () => {
  let toolsRead = false;
  const ctx = { subagents: service, get tools() { toolsRead = true; throw new Error('Must not prepare or dispatch a tool.'); } };
  const native = new NativeDelegator(ctx);
  const outer = { agent: { id: 'exact-parent' }, signal: new AbortController().signal };
  await assert.rejects(native.invoke(undefined, { prompt: 'Keep this task.' }, outer, undefined, binding), error => {
    assert.ok(error instanceof NativeDelegationFailure);
    assert.equal(error.code, 'AGENTDECK_CONTINUATION_DEPENDENCY');
    assert.equal(error.noChildAccepted, true);
    return true;
  });
  assert.equal(toolsRead, false);
  await native.dispose();
});
