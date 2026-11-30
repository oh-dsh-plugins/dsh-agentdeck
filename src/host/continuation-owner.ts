import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { HostContext, RunRecord, RuntimeAgent } from './types.js';
import { record } from './contracts.js';
import { AgentDeckStore, WriteOutcomeUnknownError } from './store.js';
import { ContinuationCoordinator } from './continuation-coordinator.js';
import { ContinuationWork } from './continuation-work.js';
import { cancelContinuation, childContinuationPolicy, enrollContinuation, type ChildContinuationPolicy, type ContinuationBinding, type ContinuationRecord } from './continuation.js';
import { NativeDelegationFailure, settlementStartService } from './native.js';

interface RestorationQuery { readSession(id: string): Promise<{ session: unknown; events: unknown }> }
function isRestorationQuery(value: unknown): value is RestorationQuery { return record(value) && typeof value.readSession === 'function'; }

/** Plugin-owned strategy and checkpoints; native lifecycle still owns execution and delivery. */
export class ContinuationOwner {
  readonly policy: ChildContinuationPolicy;
  private readonly coordinator: ContinuationCoordinator;
  private readonly work: ContinuationWork;
  private remove: (() => Promise<void>) | undefined;
  private removeCreated: (() => boolean) | undefined;
  private readonly lifetime = new AbortController();
  private readonly restoring = new Map<RuntimeAgent, Promise<void>>();
  private closed = false;
  private closing: Promise<void> | undefined;
  constructor(private readonly ctx: HostContext, private readonly store: AgentDeckStore, policy?: Partial<ChildContinuationPolicy>) {
    this.policy = Object.freeze(childContinuationPolicy(policy));
    this.work = new ContinuationWork(ctx, store);
    this.coordinator = new ContinuationCoordinator(store, { verifiedWork: request => this.work.verifiedWork(request) });
  }
  mount(): boolean {
    if (this.closed) throw new Error('Continuation owner is disposed.');
    if (this.remove) return true;
    let service;
    try { service = settlementStartService(this.ctx.get('subagents')); }
    catch (error) { if (error instanceof NativeDelegationFailure) return false; throw error; }
    if (!this.work.mount()) return false;
    this.remove = service.registerSettlementCoordinator('agentdeck-child-continuation', request => this.coordinator.review(request), {
      onFinalCommitted: request => this.coordinator.finalCommitted(request),
      onOwnerClosed: request => this.coordinator.ownerClosed(request),
    });
    this.removeCreated = this.ctx.on('agent/created', async ({ agent, signal }) => {
      await this.restoreCreator(agent, signal);
      return undefined;
    });
    return true;
  }
  /** Existing live creators can be reconciled on plugin reload; offline ancestors remain offline. */
  async restoreLive(): Promise<void> {
    await this.store.reconcileContinuationStorage();
    const directory = this.ctx.get('agents');
    const live = directory?.list() ?? [];
    if (!this.store.pendingContinuations().length && !live.some(parent => this.acceptedFinals(parent).length > 0)) return;
    this.requireOwnership();
    if (!directory) throw new Error('Pending logical work requires the native live Agent registry.');
    for (const parent of live) await this.restoreCreator(parent);
  }
  private acceptedFinals(parent: RuntimeAgent): ContinuationRecord[] {
    const pending = new Set([...parent.inbox.nextTurn, ...parent.inbox.nextStep].map(message => String(message.id)));
    return this.store.settledContinuations(parent.id).filter(task => task.final?.receipt?.state === 'pending' && pending.has(task.binding.finalNoticeId));
  }
  private restoreCreator(parent: RuntimeAgent, initializationSignal?: AbortSignal): Promise<void> {
    const existing = this.restoring.get(parent);
    if (existing) return existing;
    const signal = initializationSignal === undefined ? this.lifetime.signal : AbortSignal.any([initializationSignal, this.lifetime.signal]);
    const pending = Promise.resolve().then(async () => {
      signal.throwIfAborted();
      await this.store.reconcileContinuationStorage();
      const tasks = this.store.pendingContinuations(parent.id);
      const deliveries = this.acceptedFinals(parent);
      if (!tasks.length && !deliveries.length) return;
      const directory = this.ctx.get('agents');
      if (directory?.get(parent.id) !== parent) throw new Error('Logical restoration requires the exact live creator.');
      const service = settlementStartService(this.ctx.get('subagents'));
      const ownedSnapshot = (task: ContinuationRecord) => {
        const run = this.store.getRun(task.id);
        const snapshot = this.store.snapshots().find(value => value.id === task.snapshotId);
        if (!run || !snapshot || run.parentId !== parent.id || run.revision !== task.snapshotId || run.phase === 'failed'
          || (run.childId !== undefined && run.childId !== task.binding.childId)) throw new Error('Logical restoration ownership does not match its captured startup and snapshot.');
        return snapshot;
      };
      for (const task of deliveries) {
        signal.throwIfAborted(); ownedSnapshot(task);
        const receipt = task.final?.receipt;
        if (receipt === undefined) throw new Error('A final delivery requires its durable acknowledgement.');
        await service.reconcileFinalDelivery(parent, task.binding, receipt, signal);
        signal.throwIfAborted();
      }
      if (!tasks.length) return;
      const query: unknown = this.ctx.get('sessionQuery');
      if (!isRestorationQuery(query)) throw new Error('Logical restoration requires complete native Session queries.');
      for (const task of tasks) {
        signal.throwIfAborted();
        const snapshot = ownedSnapshot(task);
        const source = await query.readSession(task.binding.childId);
        signal.throwIfAborted();
        if (!record(source.session) || source.session.parentSession !== parent.id || source.session.agentPreset !== snapshot.presetId) {
          throw new Error('Persisted child creator or preset does not match logical restoration ownership.');
        }
        if (!Array.isArray(source.events) || source.events.some((event, index) => !record(event) || event.seq !== index || typeof event.type !== 'string')) {
          throw new Error('Logical restoration requires a complete contiguous native log.');
        }
        await service.reattachSettlement(parent, {
          binding: task.binding, expectedCut: source.events.length, resultStartSeq: task.resultStartSeq, signal,
          reconcile: (session, nativeSignal, receipts) => this.coordinator.reconcileRestored(task.binding, parent.id, session, receipts, nativeSignal),
        });
        signal.throwIfAborted();
      }
    });
    this.restoring.set(parent, pending);
    const finished = () => { if (this.restoring.get(parent) === pending) this.restoring.delete(parent); };
    void pending.then(finished, finished);
    return pending;
  }
  assertStartAvailable(): void {
    if (!this.policy.enabled || this.policy.maxContinuations === 0) return;
    this.requireOwnership();
  }
  private requireOwnership(): void {
    settlementStartService(this.ctx.get('subagents'));
    if (!this.mount()) throw new NativeDelegationFailure('The host lacks authoritative completed-work events required by logical continuation.', true, 'AGENTDECK_CONTINUATION_DEPENDENCY');
  }
  async enroll(run: RunRecord): Promise<ContinuationBinding | undefined> {
    if (!this.policy.enabled || this.policy.maxContinuations === 0) return undefined;
    this.assertStartAvailable();
    const value = enrollContinuation({ id: run.id, childId: randomUUID(), parentId: run.parentId, snapshotId: run.revision, createdAt: run.createdAt, policy: this.policy });
    try { await this.store.continuation(value); }
    catch (error) {
      if (!(error instanceof WriteOutcomeUnknownError)) throw error;
      await this.store.reconcileContinuationStorage();
      if (!isDeepStrictEqual(this.store.getContinuation(run.id), value)) throw error;
    }
    this.work.track(value);
    return value.binding;
  }
  async cancelUnaccepted(id: string): Promise<void> {
    await this.coordinator.serialize(id, async () => {
      await this.store.reconcileContinuationStorage();
      const current = this.store.getContinuation(id);
      if (!current) return;
      const next = cancelContinuation(current);
      if (next !== current) await this.store.continuation(next, current.revision);
    });
  }
  manual<T>(id: string, operation: () => Promise<T>): Promise<T> {
    return this.coordinator.manual(id, async () => {
      const result = await operation();
      await this.store.reconcileContinuationStorage();
      const current = this.store.getContinuation(id);
      // Final delivery has its own acknowledgement lane: native manual delivery
      // may be waiting for it. Never reopen that task or revive an old reservation.
      if (current && ['running', 'reserved', 'continuing'].includes(current.phase)) {
        const next = { ...current, revision: current.revision + 1, phase: 'running' as const };
        delete next.attempt;
        await this.store.continuation(next, current.revision);
      }
      return result;
    });
  }
  view(id?: string) {
    const value = id === undefined ? undefined : this.store.getContinuation(id);
    return { ...(value?.policy ?? this.policy), available: this.remove !== undefined, ...(value ? { phase: value.phase, episode: value.episode, continuations: value.continuations } : {}) };
  }
  dispose(): Promise<void> {
    return this.closing ??= (async () => {
      this.closed = true;
      this.lifetime.abort(new Error('Continuation owner disposed.'));
      this.work.stop();
      await this.removeCreated?.();
      try { await this.remove?.(); } finally {
        await this.coordinator.dispose();
        await this.work.dispose();
        await Promise.allSettled([...this.restoring.values()]);
      }
      this.remove = undefined;
    })();
  }
}
