import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import * as nativeAgent from '@deepseek-ai/dsh-agent';
import type { SessionEvent } from '@deepseek-ai/dsh-session';
import { AgentDeckStore, WriteOutcomeUnknownError } from './store.js';
import {
  acknowledgeContinuation, acknowledgeFinal, cancelContinuation, continuationEvidence, decideContinuation, finalizeContinuation,
  type ContinuationBinding, type ContinuationReceipt, type ContinuationRecord,
} from './continuation.js';

// These are the public contract's minimal structural fields, not imports from a
// patched installation. The native adapter must verify capability before use.
export interface LogicalSettlementReview {
  binding?: ContinuationBinding;
  parent: { id: string };
  child: { id: string; session: { snapshotEvents(): readonly SessionEvent[] } };
  result: { stopReason: string };
  signal: AbortSignal;
  setFinalReport(report: string): void;
  continuationReceipt(messageId: string, content: { type: 'text'; text: string }[], signal: AbortSignal): Promise<NativeContinuationReceipt | { state: 'absent'; checkedCut: number }>;
  commitContinuation(messageId: string, content: { type: 'text'; text: string }[], onCommitted: (receipt: NativeContinuationReceipt) => Promise<void>, signal: AbortSignal): Promise<NativeContinuationReceipt | undefined>;
}
export type NativeContinuationReceipt = Omit<ContinuationReceipt, 'messageId'>;
export interface LogicalFinalCommit {
  binding: ContinuationBinding; parentId: string; result: { stopReason: string };
  receipt: NativeContinuationReceipt; signal: AbortSignal;
}
export interface LogicalOwnerClose { binding: ContinuationBinding; parentId: string; signal: AbortSignal }
export interface VerifiedWorkCheckpoint { seq: number; key: string }
export interface ContinuationCoordinatorOptions {
  now?: () => number;
  waitUntil?: (time: number, signal: AbortSignal) => Promise<void>;
  /** Return a successful tool-result sequence only after verifying substantive committed task work. */
  verifiedWork?: (request: LogicalSettlementReview) => Promise<VerifiedWorkCheckpoint | undefined>;
}

export class ContinuationCoordinator {
  private readonly operations = new Map<string, Promise<unknown>>();
  private readonly reviews = new Map<string, Set<AbortController>>();
  private disposed = false;
  private readonly now: () => number;
  constructor(private readonly store: AgentDeckStore, private readonly options: ContinuationCoordinatorOptions = {}) {
    this.now = options.now ?? Date.now;
  }
  /** Serialize durable task operations; explicit controls use manual() to preempt waiting reviews. */
  serialize<T>(id: string, operation: () => Promise<T>): Promise<T> {
    if (this.disposed) return Promise.reject(new Error('Continuation owner is disposed.'));
    const pending = (this.operations.get(id) ?? Promise.resolve()).catch(() => {}).then(operation);
    this.operations.set(id, pending);
    void pending.then(() => {}, () => {}).finally(() => { if (this.operations.get(id) === pending) this.operations.delete(id); });
    return pending;
  }
  manual<T>(id: string, operation: () => Promise<T>): Promise<T> {
    for (const controller of this.reviews.get(id) ?? []) controller.abort(new Error('Explicit control superseded automatic continuation.'));
    return this.serialize(id, operation);
  }
  /** An explicit native creator-tree close is durable cancellation, not a final-notice acknowledgement. */
  async ownerClosed(request: LogicalOwnerClose): Promise<void> {
    await this.manual(request.binding.logicalKey, async () => {
      request.signal.throwIfAborted();
      const current = await this.owned(request.binding, request.parentId);
      request.signal.throwIfAborted();
      await this.persist(current, cancelContinuation(current));
    });
  }
  private async owned(binding: ContinuationBinding | undefined, parentId: string, childId?: string): Promise<ContinuationRecord> {
    if (!binding) throw new Error('Automatic continuation requires enrolled logical ownership.');
    await this.store.reconcileContinuationStorage();
    const current = this.store.getContinuation(binding.logicalKey);
    if (!current || !isDeepStrictEqual(current.binding, binding) || current.parentId !== parentId || (childId !== undefined && childId !== binding.childId)) {
      throw new Error('Logical settlement ownership does not match the exact enrolled child and creator.');
    }
    return current;
  }
  private async persist(previous: ContinuationRecord, next: ContinuationRecord): Promise<ContinuationRecord> {
    if (previous === next) return previous;
    try { await this.store.continuation(next, previous.revision); }
    catch (error) {
      if (!(error instanceof WriteOutcomeUnknownError)) throw error;
      await this.store.reconcileContinuationStorage();
      const actual = this.store.getContinuation(next.id);
      if (!isDeepStrictEqual(actual, next)) throw error;
      return actual!;
    }
    return next;
  }
  private reportFinal(request: LogicalSettlementReview, current: ContinuationRecord, error?: Record<string, unknown>): void {
    if (current.final?.kind !== 'error') return;
    const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code) ? error.code : 'UNKNOWN';
    const status = typeof error?.status === 'number' && Number.isInteger(error.status) && error.status >= 100 && error.status <= 599 ? ` (HTTP ${error.status})` : '';
    request.setFinalReport([
      `Automatic recovery stopped: ${current.final.reason}.`,
      `Final error: ${code}${status}.`,
      `Recovery attempts: ${current.continuations} in failure episode ${current.episode} (limit: ${current.policy.maxContinuations}).`,
      `Committed work: ${current.progressKeys.length} verified substantive text checkpoint(s). This counter does not establish completion of other task outputs.`,
      'Remaining work: completion of the original task is unconfirmed. Inspect the preserved child work and resolve the final error before explicit continuation; do not repeat operations whose effects are unknown.',
    ].join('\n'));
  }
  private async waitUntil(time: number, signal: AbortSignal): Promise<void> {
    if (this.options.waitUntil) return this.options.waitUntil(time, signal);
    for (;;) {
      signal.throwIfAborted();
      const remaining = time - this.now();
      if (remaining <= 0) return;
      await delay(Math.min(remaining, 2_147_483_647), undefined, { signal });
    }
  }
  /** Reconcile durable admission while native restoration still holds the child unpublished. */
  reconcileRestored(binding: ContinuationBinding, parentId: string, session: LogicalSettlementReview['child']['session'], receipts: Pick<LogicalSettlementReview, 'continuationReceipt'>, signal: AbortSignal): Promise<void> {
    return this.serialize(binding.logicalKey, async () => {
      signal.throwIfAborted();
      const current = await this.owned(binding, parentId, binding.childId);
      if (current.phase === 'settled' || current.phase === 'cancelled') throw new Error('Closed logical tasks cannot be restored as pending work.');
      const events = session.snapshotEvents();
      if (current.resultStartSeq > events.length || events.some((event, index) => event.seq !== index)) throw new Error('Restoration requires the complete owned native log.');
      const attempt = current.attempt;
      if (!attempt) return;
      const receipt = await receipts.continuationReceipt(attempt.messageId, [{ type: 'text', text: attempt.content }], signal);
      signal.throwIfAborted();
      if (receipt.state === 'absent') {
        if (attempt.receipt) throw new Error('Native history is missing a durably acknowledged continuation input.');
        return; // No insertion here; native settlement review owns any later admission.
      }
      if (receipt.checkedCut > session.snapshotEvents().length) throw new Error('Native receipt exceeds the restored complete log.');
      if (current.phase !== 'reserved' && current.phase !== 'continuing') {
        if (receipt.state === 'pending') throw new Error('A pending native input contradicts logical finalization; restoration remains parked.');
        return;
      }
      await this.persist(current, acknowledgeContinuation(current, { ...receipt, messageId: attempt.messageId }));
      signal.throwIfAborted();
    });
  }
  review(request: LogicalSettlementReview): Promise<void> {
    const key = request.binding?.logicalKey;
    if (!key) return Promise.reject(new Error('Missing logical settlement binding.'));
    const controller = new AbortController();
    const reviews = this.reviews.get(key) ?? new Set<AbortController>();
    reviews.add(controller); this.reviews.set(key, reviews);
    request = { ...request, signal: AbortSignal.any([request.signal, controller.signal]) };
    return this.serialize(key, async () => {
      request.signal.throwIfAborted();
      let current = await this.owned(request.binding, request.parent.id, request.child.id);
      if (current.phase === 'settled' || current.phase === 'cancelled') throw new Error('Closed logical tasks cannot acquire a new automatic execution.');
      const events = request.child.session.snapshotEvents();
      if (current.resultStartSeq > events.length || events.some((event, index) => event.seq !== index)) throw new Error('Logical settlement requires the complete owned native log.');
      if (typeof nativeAgent.foldConsumedWork !== 'function') throw new Error('Native consumed-work accounting is unavailable.');
      const { end, droppedUnrun } = nativeAgent.foldConsumedWork(events.slice(current.resultStartSeq));
      let outcome: string;
      switch (end?.data.reason.kind) {
        case 'completed': case undefined: outcome = droppedUnrun ? 'aborted' : 'completed'; break;
        case 'blocked': outcome = 'refusal'; break;
        case 'aborted': case 'interrupted': outcome = 'aborted'; break;
        case 'max-tokens': outcome = 'max-tokens'; break;
        default: outcome = 'error';
      }
      if (outcome !== request.result.stopReason) throw new Error('Native execution outcome and owned terminal event disagree.');
      // Cancellation may remove accepted input before any turn opens. Refusal and
      // interrupted turns also use different native event/result vocabulary.
      // They settle, never reserve another model input.
      if (end?.data.reason.kind !== 'error') {
        if (current.phase !== 'finalizing' || current.final?.kind !== outcome || current.final.cut !== events.length) {
          const reason = current.attempt && !current.attempt.receipt ? 'superseded-before-admission' : 'native-terminal';
          current = await this.persist(current, finalizeContinuation(current, outcome, reason, events.length));
        }
        this.reportFinal(request, current);
        request.signal.throwIfAborted();
        return;
      }
      const checkpoint = await this.options.verifiedWork?.(request);
      request.signal.throwIfAborted();
      const evidence = continuationEvidence(events, current.resultStartSeq, checkpoint?.seq);
      if (checkpoint) {
        if (!/^[a-f0-9]{64}$/.test(checkpoint.key)) throw new Error('Verified work requires a stable committed-content identity.');
        evidence.progressKey = checkpoint.key;
      }
      evidence.terminal = { kind: 'error', error: { ...end.data.reason.error } };
      evidence.terminalSeq = end.seq;
      const decision = decideContinuation(current, evidence, this.now());
      current = await this.persist(current, decision.value);
      request.signal.throwIfAborted();
      if (decision.kind === 'finalize') {
        this.reportFinal(request, current, evidence.terminal.error);
        return;
      }
      if (decision.kind === 'closed' || !current.attempt) throw new Error('Logical continuation reservation is unavailable.');
      const attempt = current.attempt;
      const content: { type: 'text'; text: string }[] = [{ type: 'text', text: attempt.content }];
      const existing = await request.continuationReceipt(attempt.messageId, content, request.signal);
      if (existing.state === 'absent' && (evidence.terminalSeq >= attempt.reviewCut || request.result.stopReason !== 'error')) {
        current = await this.persist(current, finalizeContinuation(current, request.result.stopReason, 'superseded-before-admission', evidence.cut));
        this.reportFinal(request, current, evidence.terminal.error);
        return;
      }
      if (existing.state === 'absent') await this.waitUntil(attempt.notBefore, request.signal);
      request.signal.throwIfAborted();
      const accepted = await request.commitContinuation(attempt.messageId, content, async receipt => {
        request.signal.throwIfAborted();
        const latest = await this.owned(request.binding, request.parent.id, request.child.id);
        await this.persist(latest, acknowledgeContinuation(latest, { ...receipt, messageId: attempt.messageId }));
      }, request.signal);
      if (accepted?.state === 'canceled') {
        const latest = await this.owned(request.binding, request.parent.id, request.child.id);
        const final = await this.persist(latest, finalizeContinuation(latest, request.result.stopReason, 'continuation-input-canceled', Math.max(evidence.cut, latest.checkpointCut)));
        this.reportFinal(request, final, evidence.terminal.error);
      } else if (accepted === undefined) {
        request.signal.throwIfAborted();
        const latest = await this.owned(request.binding, request.parent.id, request.child.id);
        const final = await this.persist(latest, finalizeContinuation(latest, request.result.stopReason, 'superseded-before-admission', Math.max(evidence.cut, latest.checkpointCut)));
        this.reportFinal(request, final, evidence.terminal.error);
      }
    }).finally(() => {
      reviews.delete(controller);
      if (reviews.size === 0 && this.reviews.get(key) === reviews) this.reviews.delete(key);
    });
  }
  finalCommitted(request: LogicalFinalCommit): Promise<void> {
    // Native manual delivery may wait for this envelope after the child resource
    // is released. Its acknowledgement must not sit behind that same control.
    // Native finalization already excludes execution review; CAS still guards storage.
    return this.serialize(`final:${request.binding.logicalKey}`, async () => {
      request.signal.throwIfAborted();
      let current = await this.owned(request.binding, request.parentId);
      if (request.result.stopReason === 'aborted' && current.phase !== 'settled' && current.phase !== 'cancelled' && current.final?.kind !== 'aborted') {
        // Native interruption can bypass a superseded review; only its trusted abort outcome closes that pending checkpoint.
        const cancelled = finalizeContinuation(current, 'aborted', 'native-cancellation', current.checkpointCut);
        await this.persist(current, cancelled);
        current = cancelled;
      }
      if (!current.final || current.final.kind !== request.result.stopReason) throw new Error('Final native outcome does not match the durable logical settlement.');
      await this.persist(current, acknowledgeFinal(current, { ...request.receipt, messageId: current.binding.finalNoticeId }));
      request.signal.throwIfAborted();
    });
  }
  async drain(): Promise<void> { await Promise.allSettled([...this.operations.values()]); }
  /** The adapter removes its native registration before joining this owner. */
  async dispose(): Promise<void> {
    this.disposed = true;
    for (const controllers of this.reviews.values()) for (const controller of controllers) controller.abort(new Error('Continuation owner disposed.'));
    await this.drain();
  }
}
