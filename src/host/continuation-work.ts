import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { HostContext } from './types.js';
import { AgentDeckStore, WriteOutcomeUnknownError } from './store.js';
import { record } from './contracts.js';
import type { ContinuationRecord } from './continuation.js';
import type { LogicalSettlementReview, VerifiedWorkCheckpoint } from './continuation-coordinator.js';

export interface ContinuationWorkRecord {
  id: string; logicalKey: string; childId: string; snapshotId: string; callId: string; name: string;
  key: string; before: string | null; after: string;
}
interface WorkEvents {
  on(name: 'fs/text-mutated', handler: (target: unknown, outcome: unknown, actor: unknown) => void): () => boolean;
}
function workEvents(value: unknown): value is WorkEvents { return record(value) && typeof value.on === 'function'; }
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const identity = (...parts: (string | null)[]) => hash(JSON.stringify(parts));
// Conservative artifact progress: whitespace-only changes and unavailable large
// bases are not semantic evidence. No file contents or backend keys are persisted.
const maxBasis = 1_048_576;
const substantive = (text: string) => text.replace(/\s/gu, '');

/** Independent native mutation facts; no model-facing report can manufacture them. */
export class ContinuationWork {
  private readonly owners = new Map<string, ContinuationRecord>();
  private readonly pending = new Map<string, Promise<void>>();
  private readonly failures = new Map<string, unknown>();
  private remove?: () => boolean;
  private closed = false;
  constructor(private readonly ctx: HostContext, private readonly store: AgentDeckStore) {
    for (const value of store.pendingContinuations()) this.track(value);
  }
  track(value: ContinuationRecord): void { this.owners.set(value.binding.childId, value); }
  mount(): boolean {
    if (this.closed) throw new Error('Committed-work owner is disposed.');
    if (this.remove) return true;
    const fs: unknown = this.ctx.get('fs');
    if (!record(fs) || fs.textMutationEventsVersion !== 1) return false;
    const events: unknown = this.ctx;
    if (!workEvents(events)) throw new Error('Native committed-work event ownership is unavailable.');
    this.remove = events.on('fs/text-mutated', (target, outcome, actor) => { this.capture(target, outcome, actor); });
    return true;
  }
  capture(target: unknown, outcome: unknown, actor: unknown): void {
    if (this.closed || !record(actor) || !record(actor.agent) || typeof actor.agent.id !== 'string') return;
    const owner = this.owners.get(actor.agent.id);
    if (!owner) return;
    try {
      const current = this.store.getContinuation(owner.id);
      if (!current || ['settled', 'cancelled'].includes(current.phase)) return;
      if (!record(target) || typeof target.targetKey !== 'string' || !target.targetKey
        || !record(outcome) || !Object.isFrozen(outcome) || typeof outcome.version !== 'string' || !outcome.version
        || typeof outcome.after !== 'string' || typeof actor.callId !== 'string' || !actor.callId || typeof actor.name !== 'string' || !actor.name) return;
      const before = outcome.before;
      if (before !== null && typeof before !== 'string') return;
      if (before === null && outcome.operation !== 'create') return; // Unknown overwrite basis is not a create.
      if (outcome.after.length > maxBasis || (typeof before === 'string' && before.length > maxBasis)) return;
      const next = substantive(outcome.after);
      if (!next || next === (before === null ? '' : substantive(before))) return;
      const afterHash = hash(next), beforeHash = before === null ? null : hash(substantive(before));
      if (afterHash === beforeHash) return;
      const key = identity('native-text-artifact', target.targetKey, afterHash);
      const value: ContinuationWorkRecord = {
        id: identity(owner.id, actor.callId, key, beforeHash), logicalKey: owner.id, childId: owner.binding.childId,
        snapshotId: owner.snapshotId, callId: actor.callId, name: actor.name, key, before: beforeHash, after: afterHash,
      };
      const work = (this.pending.get(owner.binding.childId) ?? Promise.resolve()).then(() => this.persist(value)).catch(error => {
        this.failures.set(owner.binding.childId, error);
      });
      this.pending.set(owner.binding.childId, work);
      void work.finally(() => { if (this.pending.get(owner.binding.childId) === work) this.pending.delete(owner.binding.childId); });
    } catch (error) { this.failures.set(owner.binding.childId, error); }
  }
  private async persist(value: ContinuationWorkRecord): Promise<void> {
    try { await this.store.work(value); }
    catch (error) {
      if (!(error instanceof WriteOutcomeUnknownError)) throw error;
      await this.store.reconcileContinuationStorage();
      if (!isDeepStrictEqual(this.store.getWork(value.id), value)) throw error;
    }
  }
  async verifiedWork(request: LogicalSettlementReview): Promise<VerifiedWorkCheckpoint | undefined> {
    request.signal.throwIfAborted();
    if (this.closed) throw new Error('Committed-work owner is disposed.');
    const child = request.child.id;
    await this.pending.get(child);
    request.signal.throwIfAborted();
    if (this.closed) throw new Error('Committed-work owner is disposed.');
    if (this.failures.has(child)) throw this.failures.get(child);
    await this.store.reconcileContinuationStorage();
    const owner = request.binding && this.store.getContinuation(request.binding.logicalKey);
    if (!owner || owner.binding.childId !== child || owner.parentId !== request.parent.id
      || !isDeepStrictEqual(owner.binding, request.binding) || ['settled', 'cancelled'].includes(owner.phase)) return;
    const proofs = this.store.works(owner.id).filter(value => value.childId === child && value.snapshotId === owner.snapshotId && !owner.progressKeys.includes(value.key));
    if (!proofs.length) return;
    const events = request.child.session.snapshotEvents();
    const calls = new Map<string, { name: string; duplicate: boolean }>();
    for (const event of events.slice(owner.resultStartSeq)) {
      if (event.type !== 'tool/call') continue;
      const value: unknown = event.data;
      if (!record(value) || typeof value.callId !== 'string' || typeof value.name !== 'string') continue;
      const previous = calls.get(value.callId);
      calls.set(value.callId, { name: value.name, duplicate: previous !== undefined });
    }
    let checkpoint: VerifiedWorkCheckpoint | undefined;
    for (const event of events.slice(owner.resultStartSeq)) {
      if (event.type !== 'tool/result' || event.seq <= owner.progressSeq) continue;
      const value: unknown = event.data;
      if (!record(value) || value.error !== undefined || !record(value.message)) continue;
      const message = value.message;
      if (message.role !== 'tool' || message.isError === true || !record(message.source) || message.source.kind !== 'tool'
        || typeof message.toolCallId !== 'string' || message.source.callId !== message.toolCallId) continue;
      const call = calls.get(message.toolCallId);
      if (!call || call.duplicate) continue;
      const proof = proofs.find(item => item.callId === message.toolCallId && item.name === call.name);
      if (proof) checkpoint = { seq: event.seq, key: proof.key };
    }
    return checkpoint;
  }
  stop(): void { this.closed = true; this.remove?.(); this.remove = undefined; }
  async dispose(): Promise<void> { this.stop(); await Promise.allSettled([...this.pending.values()]); }
}
