import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ContinuationRecord } from './continuation.js';
import type { ContinuationWorkRecord } from './continuation-work.js';
import { defineDomain } from '@deepseek-ai/dsh-storage-domain';
import { z } from 'zod';
import type { HostContext, OverrideRecord, RoleSnapshot, RunRecord } from './types.js';

const overrideSchema = z.object({ id: z.string(), text: z.string(), revision: z.string(), updatedAt: z.number() });
const snapshotBase = z.object({ id: z.string(), presetId: z.string(), role: z.record(z.string(), z.unknown()), skills: z.array(z.unknown()), model: z.record(z.string(), z.unknown()), createdAt: z.number(), scriptRevisions: z.record(z.string(), z.string()).optional(), composition: z.literal('native-minimal').optional(), webTools: z.boolean().optional(), sourceRevision: z.string().optional(), candidateId: z.string().optional(), expectedWorkspace: z.string().optional() });
const workspaceCutSchema = z.object({
  sourceVersion: z.string(), childId: z.string(), parentId: z.string(), presetId: z.string(), snapshotId: z.string(),
  createdAt: z.number().int().nonnegative(), cwd: z.string(), cursor: z.number().int().min(-1), directoryHistory: z.string(),
});
const snapshotSchema = z.discriminatedUnion('policyVersion', [
  snapshotBase.extend({ policyVersion: z.literal(1), budget: z.record(z.string(), z.unknown()) }),
  snapshotBase.extend({ policyVersion: z.literal(2) }),
]);
const runSchema = z.object({ id: z.string(), roleId: z.string(), revision: z.string(), parentId: z.string(), childId: z.string().optional(), description: z.string(), createdAt: z.number(), phase: z.enum(['starting', 'accepted', 'uncertain', 'failed']), error: z.string().optional(), model: z.record(z.string(), z.unknown()).optional(), fallback: z.object({ to: z.enum(['general', 'native']), reason: z.string() }).optional(), decision: z.object({ candidateId: z.string(), roleRevision: z.string(), source: z.enum(['default', 'recommended', 'legacy-route']), reason: z.string().optional() }).optional(), workspaceCut: workspaceCutSchema.optional() });

const safeCount = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const continuationReceiptSchema = z.object({
  state: z.enum(['pending', 'claimed', 'canceled']), messageId: z.string().min(1), digest: z.string().regex(/^[a-f0-9]{64}$/),
  checkedCut: safeCount, admittedAt: safeCount,
}).refine(value => value.checkedCut > value.admittedAt, 'Receipt must include its admitted event.');
const continuationSchema = z.object({
  id: z.string().min(1), revision: safeCount, parentId: z.string().min(1), snapshotId: z.string().min(1), createdAt: safeCount,
  binding: z.object({ childId: z.string().min(1), logicalKey: z.string().min(1), finalNoticeId: z.string().min(1), coordinator: z.string().min(1) }),
  policy: z.object({ enabled: z.boolean(), maxContinuations: safeCount }),
  phase: z.enum(['running', 'reserved', 'continuing', 'finalizing', 'settled', 'cancelled']),
  resultStartSeq: safeCount, checkpointCut: safeCount, progressSeq: z.number().int().min(-1).max(Number.MAX_SAFE_INTEGER),
  progressKeys: z.array(z.string().regex(/^[a-f0-9]{64}$/)), episode: safeCount, continuations: safeCount,
  attempt: z.object({ messageId: z.string().min(1), content: z.string(), reviewCut: safeCount, notBefore: safeCount, receipt: continuationReceiptSchema.optional() }).optional(),
  final: z.object({ kind: z.string(), reason: z.string(), cut: safeCount, receipt: continuationReceiptSchema.optional() }).optional(),
}).refine(value => value.id === value.binding.logicalKey && value.continuations <= value.policy.maxContinuations
  && value.resultStartSeq <= value.checkpointCut
  && (!['reserved', 'continuing'].includes(value.phase) || value.attempt !== undefined)
  && (!['finalizing', 'settled'].includes(value.phase) || value.final !== undefined)
  && (value.phase !== 'settled' || value.final?.receipt !== undefined), 'Invalid logical continuation checkpoint.');

const workSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/), logicalKey: z.string().min(1), childId: z.string().min(1), snapshotId: z.string().min(1),
  callId: z.string().min(1), name: z.string().min(1), key: z.string().regex(/^[a-f0-9]{64}$/),
  before: z.string().regex(/^[a-f0-9]{64}$/).nullable(), after: z.string().regex(/^[a-f0-9]{64}$/),
});

// Domain validates the public parse contract; the host and plugin may use different Zod minor typings.
export const storeSpec = defineDomain({
  name: 'dsh_agentdeck', version: 1, layout: 'per-record',
  tables: { overrides: { valueSchema: overrideSchema }, snapshots: { valueSchema: snapshotSchema }, runs: { valueSchema: runSchema }, continuations: { valueSchema: continuationSchema }, work: { valueSchema: workSchema } },
} as any);

export function textRevision(text: string): string { return createHash('sha256').update(text).digest('hex'); }

export class WriteOutcomeUnknownError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = 'WriteOutcomeUnknownError';
  }
}

/** Owns plugin data, never the active profile's composition. */
export class AgentDeckStore {
  private serial = Promise.resolve();
  private needsReopen = false;
  private constructor(private domain: any, private readonly reopen: () => Promise<any>) {}
  static async open(ctx: HostContext): Promise<AgentDeckStore> {
    const facility = ctx.get('storageDomain');
    if (!facility) throw new Error('AgentDeck requires the native storageDomain service for durable configuration and resume snapshots.');
    const domain = await (facility as any).open(storeSpec);
    return new AgentDeckStore(domain, () => (facility as any).open(storeSpec));
  }
  private table(name: 'overrides' | 'snapshots' | 'runs' | 'continuations' | 'work'): any {
    if (this.needsReopen) throw new WriteOutcomeUnknownError('AgentDeck storage must reopen before an uncertain checkpoint can be reconciled.');
    return this.domain.table(name);
  }
  getContinuation(id: string): ContinuationRecord | undefined { return this.table('continuations').get(id); }
  pendingContinuations(parentId?: string): ContinuationRecord[] {
    return [...this.table('continuations').entries()].map(([, value]: any) => value)
      .filter((value: ContinuationRecord) => value.phase !== 'settled' && value.phase !== 'cancelled' && (parentId === undefined || value.parentId === parentId));
  }
  /** Closed execution records may still own a previously admitted parent input. */
  settledContinuations(parentId?: string): ContinuationRecord[] {
    return [...this.table('continuations').entries()].map(([, value]: any) => value)
      .filter((value: ContinuationRecord) => value.phase === 'settled' && value.final?.receipt !== undefined && (parentId === undefined || value.parentId === parentId));
  }
  /** Compare and commit one checkpoint; replaying an identical durable value is a no-op. */
  async continuation(value: ContinuationRecord, expectedRevision?: number): Promise<void> {
    await this.mutate(async () => {
      const parsed = continuationSchema.parse(value);
      const current = this.getContinuation(value.id);
      if (current && isDeepStrictEqual(current, parsed)) return;
      if (current ? current.revision !== expectedRevision || value.revision !== current.revision + 1 : expectedRevision !== undefined || value.revision !== 0) {
        throw new Error('Logical continuation checkpoint changed; reconcile before another write.');
      }
      if (current && (!isDeepStrictEqual(current.binding, value.binding) || current.parentId !== value.parentId || current.snapshotId !== value.snapshotId
        || current.createdAt !== value.createdAt || current.resultStartSeq !== value.resultStartSeq || !isDeepStrictEqual(current.policy, value.policy))) {
        throw new Error('Logical continuation cannot change its owned task, route snapshot or policy identity.');
      }
      if (current && (current.phase === 'settled' || current.phase === 'cancelled')) throw new Error('A closed logical task cannot be reenrolled.');
      try { await this.table('continuations').put(value.id, parsed); }
      catch (error) {
        this.needsReopen = true;
        throw new WriteOutcomeUnknownError('Logical continuation durability is uncertain; reopen and reconcile without redelivery.', error);
      }
    });
  }
  getWork(id: string): ContinuationWorkRecord | undefined { return this.table('work').get(id); }
  works(logicalKey: string): ContinuationWorkRecord[] {
    return [...this.table('work').entries()].map(([, value]: any) => value).filter((value: ContinuationWorkRecord) => value.logicalKey === logicalKey);
  }
  /** Mutation facts are immutable and cannot be rebound to another logical task. */
  async work(value: ContinuationWorkRecord): Promise<void> {
    await this.mutate(async () => {
      const parsed = workSchema.parse(value);
      const existing = this.getWork(value.id);
      if (existing) {
        if (!isDeepStrictEqual(existing, parsed)) throw new Error('A committed-work identity cannot change its evidence.');
        return;
      }
      const owner = this.getContinuation(value.logicalKey);
      if (!owner || owner.binding.childId !== value.childId || owner.snapshotId !== value.snapshotId || ['settled', 'cancelled'].includes(owner.phase)) {
        throw new Error('Committed work requires an exact enrolled, unclosed task.');
      }
      try { await this.table('work').put(value.id, parsed); }
      catch (error) {
        this.needsReopen = true;
        throw new WriteOutcomeUnknownError('Committed-work durability is uncertain; reconcile without repeating the mutation.', error);
      }
    });
  }
  /** Refresh the durable view after uncertainty. This never retries the failed write. */
  async reconcileContinuationStorage(): Promise<void> {
    await this.mutate(async () => {
      if (!this.needsReopen) return;
      await this.domain.close();
      this.domain = await this.reopen();
      this.needsReopen = false;
    });
  }
  overrides(): OverrideRecord[] { return [...this.table('overrides').entries()].map(([, value]: any) => value).sort((a, b) => a.id.localeCompare(b.id)); }
  snapshots(): RoleSnapshot[] { return [...this.table('snapshots').entries()].map(([, value]: any) => value); }
  runs(): RunRecord[] { return [...this.table('runs').entries()].map(([, value]: any) => value).sort((a, b) => b.createdAt - a.createdAt); }
  getRun(id: string): RunRecord | undefined { return this.table('runs').get(id); }
  getOverride(id: string): OverrideRecord | undefined { return this.table('overrides').get(id); }
  async snapshot(value: RoleSnapshot): Promise<void> {
    if (!this.table('snapshots').get(value.id)) await this.table('snapshots').put(value.id, value);
  }
  async run(value: RunRecord): Promise<void> {
    await this.mutate(async () => {
      const current = this.getRun(value.id);
      if (current?.childId && !value.childId) return;
      if (current?.childId && value.childId !== current.childId) throw new Error('A startup receipt cannot change its accepted child identity.');
      if (isDeepStrictEqual(current, value)) return;
      try { await this.table('runs').put(value.id, value); }
      catch (error) {
        this.needsReopen = true;
        throw new WriteOutcomeUnknownError('Startup receipt durability is uncertain; reopen and reconcile without dispatching again.', error);
      }
    });
  }
  async save(id: string, text: string, expectedRevision?: string, validate?: () => Promise<void>): Promise<OverrideRecord> {
    return this.mutate(async () => {
      const current = this.getOverride(id);
      if (current && current.revision !== expectedRevision) throw new Error('Agent configuration changed. Reload it before saving; your draft has not been applied.');
      if (!current && expectedRevision) throw new Error('Agent override no longer exists. Reload before saving.');
      await validate?.();
      const value = { id, text, revision: textRevision(text), updatedAt: Date.now() };
      try {
        await this.table('overrides').put(id, value);
      } catch (error) {
        throw new WriteOutcomeUnknownError(error instanceof Error ? error.message : String(error), error);
      }
      return value;
    });
  }
  /** Serial with ordinary saves/resets; storage writes remain independent, not atomic. */
  async saveBatch(rows: { id: string; text: string; expectedRevision?: string }[], validate: (index: number) => Promise<void>) {
    return this.mutate(async () => {
      const results: { id: string; status: 'applied' | 'failed' | 'uncertain' | 'not-run'; revision?: string; message?: string }[] = [];
      let stopped = false;
      for (const [index, row] of rows.entries()) {
        if (stopped) { results.push({ id: row.id, status: 'not-run' }); continue; }
        let writing = false;
        try {
          const current = this.getOverride(row.id);
          if (current?.revision !== row.expectedRevision) throw new Error('Agent configuration changed. Reload it before saving; your draft has not been applied.');
          await validate(index);
          const value = { id: row.id, text: row.text, revision: textRevision(row.text), updatedAt: Date.now() };
          writing = true;
          await this.table('overrides').put(row.id, value);
          if (this.getOverride(row.id)?.text !== row.text) throw new Error('Saved configuration could not be confirmed. Refresh before another apply.');
          results.push({ id: row.id, status: 'applied', revision: value.revision });
        } catch (error) {
          results.push({ id: row.id, status: writing ? 'uncertain' : 'failed', message: error instanceof Error ? error.message : String(error) });
          stopped = true;
        }
      }
      return { status: stopped ? 'stopped' : 'completed', rows: results };
    });
  }
  async reset(id: string, expectedRevision: string, validate?: () => Promise<void>): Promise<void> {
    await this.mutate(async () => {
      const current = this.getOverride(id);
      if (!current || current.revision !== expectedRevision) throw new Error('Agent configuration changed. Reload before resetting.');
      await validate?.();
      try {
        await this.table('overrides').delete(id);
      } catch (error) {
        throw new WriteOutcomeUnknownError(error instanceof Error ? error.message : String(error), error);
      }
    });
  }
  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.serial.then(operation);
    this.serial = next.then(() => undefined, () => undefined);
    return next;
  }
  async close(): Promise<void> { await this.serial; await this.domain.close(); }
}
