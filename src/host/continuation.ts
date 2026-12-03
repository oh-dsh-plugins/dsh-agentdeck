import { createHash } from 'node:crypto';
import { record, type NativeEvent } from './contracts.js';

export interface ChildContinuationPolicy { enabled: boolean; maxContinuations: number }
export const defaultChildContinuation: Readonly<ChildContinuationPolicy> = Object.freeze({ enabled: false, maxContinuations: 1 });

/** Runtime recovery settings are independent of immutable role snapshots. */
export function childContinuationPolicy(value?: Partial<ChildContinuationPolicy>): ChildContinuationPolicy {
  const enabled = value?.enabled ?? defaultChildContinuation.enabled;
  const maxContinuations = value?.maxContinuations ?? defaultChildContinuation.maxContinuations;
  if (typeof enabled !== 'boolean' || !Number.isSafeInteger(maxContinuations) || maxContinuations < 0) {
    throw new Error('Child continuation requires enabled: boolean and a finite non-negative safe-integer maxContinuations.');
  }
  return { enabled, maxContinuations };
}

export interface ContinuationBinding {
  childId: string; logicalKey: string; finalNoticeId: string; coordinator: string;
}
export interface ContinuationReceipt {
  state: 'pending' | 'claimed' | 'canceled'; messageId: string; digest: string;
  checkedCut: number; admittedAt: number;
}
export interface ContinuationAttempt {
  messageId: string; content: string; reviewCut: number; notBefore: number;
  receipt?: ContinuationReceipt;
}
export interface ContinuationRecord {
  id: string; revision: number; binding: ContinuationBinding; parentId: string; snapshotId: string;
  createdAt: number; policy: ChildContinuationPolicy;
  phase: 'running' | 'reserved' | 'continuing' | 'finalizing' | 'settled' | 'cancelled';
  resultStartSeq: number; checkpointCut: number; progressSeq: number; progressKeys: string[]; episode: number; continuations: number;
  attempt?: ContinuationAttempt;
  final?: { kind: string; reason: string; cut: number; receipt?: ContinuationReceipt };
}
export interface ContinuationEvidence {
  cut: number; terminalSeq: number; progressSeq: number; progressKey?: string; unknownEffects: boolean;
  terminal: { kind: string; error?: Record<string, unknown> };
}

const recoverableCodes = new Set(['SERVER', 'STREAM_CLOSED', 'TIMEOUT', 'TRANSPORT', 'RATE_LIMIT']);
const followUp = 'Continue the existing task in this same Session after a temporary model-service failure. Keep the original scope, model, effort, directory and permissions. Use the committed work and tool receipts already present; do not repeat completed work, retry unknown-effect operations, or change configuration to bypass a refusal. If safe progress cannot be established, stop and report the precise remaining blocker.';
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) throw new Error('Continuation identities require JSON-safe committed values.');
    return encoded;
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
}
const identity = (parts: unknown[]) => createHash('sha256').update(canonical(parts)).digest('hex');

/** Only a newly enrolled task can create this record; historical reads never call it. */
export function enrollContinuation(input: {
  id: string; childId: string; parentId: string; snapshotId: string; createdAt: number;
  policy?: Partial<ChildContinuationPolicy>;
}): ContinuationRecord {
  for (const value of [input.id, input.childId, input.parentId, input.snapshotId]) {
    if (typeof value !== 'string' || !value) throw new Error('Logical continuation requires fixed task, child, parent and snapshot identities.');
  }
  if (!Number.isSafeInteger(input.createdAt) || input.createdAt < 0) throw new Error('Invalid continuation creation time.');
  return {
    id: input.id, revision: 0, parentId: input.parentId, snapshotId: input.snapshotId, createdAt: input.createdAt,
    binding: { childId: input.childId, logicalKey: input.id, finalNoticeId: `agentdeck-final-${identity([input.id, input.childId])}`, coordinator: 'agentdeck-child-continuation' },
    policy: childContinuationPolicy(input.policy), phase: 'running', resultStartSeq: 0,
    checkpointCut: 0, progressSeq: -1, progressKeys: [], episode: 0, continuations: 0,
  };
}

/**
 * Inspect the complete owned log. The owner may nominate a tool result only after
 * independently verifying substantive committed work; ordinary tool success,
 * prose and sequence movement alone never replenish an episode's budget.
 */
export function continuationEvidence(events: readonly (Pick<NativeEvent, 'type' | 'seq'> & { data: object })[], resultStartSeq = 0, committedResultSeq?: number): ContinuationEvidence {
  if (!Number.isSafeInteger(resultStartSeq) || resultStartSeq < 0 || resultStartSeq > events.length) throw new Error('Invalid continuation result boundary.');
  let terminal: ContinuationEvidence['terminal'] | undefined;
  let terminalSeq = -1;
  let progressSeq = -1;
  let progressKey: string | undefined;
  const pending = new Set<string>();
  const calls = new Map<string, Record<string, unknown>>();
  let unknownEffects = false;
  for (const [index, event] of events.entries()) {
    if (event.seq !== index || !record(event.data)) throw new Error('Continuation requires a complete contiguous owned Session log.');
    if (index < resultStartSeq) continue;
    if (event.type === 'turn/start') terminal = undefined;
    if (event.type === 'turn/end') {
      const reason = event.data.reason;
      if (!record(reason) || typeof reason.kind !== 'string') throw new Error('Continuation requires an authoritative native turn ending.');
      terminal = { kind: reason.kind, ...(record(reason.error) ? { error: reason.error } : {}) };
      terminalSeq = index;
    }
    if (event.type === 'tool/call') {
      const callId = event.data.callId;
      if (typeof callId !== 'string' || !callId || calls.has(callId)) { unknownEffects = true; continue; }
      calls.set(callId, event.data); pending.add(callId);
    }
    if (event.type === 'tool/result') {
      const message = event.data.message;
      const source = record(message) && record(message.source) ? message.source : undefined;
      const callId = record(message) ? message.toolCallId : undefined;
      if (typeof callId !== 'string' || source?.kind !== 'tool' || source.callId !== callId || !pending.delete(callId)) {
        unknownEffects = true; continue;
      }
      if (!record(message) || message.role !== 'tool' || !Array.isArray(message.content)) { unknownEffects = true; continue; }
      if (message.isError === true || event.data.error !== undefined) {
        // A failed execution may have changed the outside world before throwing.
        if (!record(event.data.error) || event.data.error.code !== 'TOOL_NOT_STARTED') unknownEffects = true;
      } else if (message.isError === undefined || message.isError === false) {
        if (message.content.length && index === committedResultSeq) {
          const call = calls.get(callId)!;
          progressSeq = index;
          progressKey = identity([call.name, call.arguments, message.content]);
        }
      } else unknownEffects = true;
    }
  }
  if (!terminal) throw new Error('A running or incomplete native turn cannot authorize logical settlement.');
  if (committedResultSeq !== undefined && progressSeq !== committedResultSeq) throw new Error('The committed-work checkpoint is not a successful owned tool result.');
  return { cut: events.length, terminalSeq, progressSeq, ...(progressKey ? { progressKey } : {}), unknownEffects: unknownEffects || pending.size > 0, terminal };
}

function temporaryFailure(error?: Record<string, unknown>): boolean {
  if (!error || typeof error.code !== 'string' || !recoverableCodes.has(error.code)) return false;
  if (error.status !== undefined) {
    if (!Number.isInteger(error.status) || typeof error.status !== 'number' || error.status < 100 || error.status > 599) return false;
    if (error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) return false;
  }
  return true;
}

export interface ContinuationDecision { kind: 'continue' | 'reconcile' | 'finalize' | 'closed'; value: ContinuationRecord }

/** Reserve at most the finite episode budget; only committed tool progress resets it. */
export function decideContinuation(current: ContinuationRecord, evidence: ContinuationEvidence, now: number): ContinuationDecision {
  if (current.phase === 'settled' || current.phase === 'cancelled') return { kind: 'closed', value: current };
  if (!Number.isSafeInteger(now) || now < 0 || evidence.cut < current.checkpointCut
    || !Number.isSafeInteger(evidence.terminalSeq) || evidence.terminalSeq < current.resultStartSeq || evidence.terminalSeq >= evidence.cut) throw new Error('Stale continuation checkpoint or invalid clock sample.');
  if (current.phase === 'finalizing' && evidence.terminalSeq < current.checkpointCut) return { kind: 'finalize', value: current };
  if (current.phase === 'reserved') return { kind: 'reconcile', value: current };
  if (current.phase === 'continuing' && current.attempt && evidence.cut <= current.attempt.reviewCut) return { kind: 'reconcile', value: current };
  const progressed = evidence.progressSeq > current.progressSeq && evidence.progressKey !== undefined && !current.progressKeys.includes(evidence.progressKey);
  const next: ContinuationRecord = {
    ...current, revision: current.revision + 1, checkpointCut: evidence.cut,
    progressSeq: progressed ? evidence.progressSeq : current.progressSeq,
    progressKeys: progressed ? [...current.progressKeys, evidence.progressKey!] : [...current.progressKeys],
    episode: current.episode + (progressed ? 1 : 0), continuations: progressed ? 0 : current.continuations,
  };
  delete next.attempt;
  delete next.final;
  let reason = evidence.terminal.kind;
  if (!current.policy.enabled || current.policy.maxContinuations === 0) reason = 'disabled';
  else if (evidence.terminal.kind !== 'error' || !temporaryFailure(evidence.terminal.error)) reason = 'not-recoverable';
  else if (evidence.unknownEffects) reason = 'unknown-effects';
  else if (next.continuations >= current.policy.maxContinuations) reason = 'episode-exhausted';
  else {
    const wait = evidence.terminal.error?.providerRetryAfterMs ?? 0;
    if (typeof wait !== 'number' || !Number.isFinite(wait) || wait < 0 || !Number.isSafeInteger(now + Math.ceil(wait))) reason = 'invalid-retry-delay';
    else {
      next.continuations += 1; next.phase = 'reserved';
      next.attempt = {
        messageId: `agentdeck-continue-${identity([current.id, next.episode, next.continuations])}`,
        content: followUp, reviewCut: evidence.cut, notBefore: now + Math.ceil(wait),
      };
      return { kind: 'continue', value: next };
    }
  }
  next.phase = 'finalizing'; next.final = { kind: evidence.terminal.kind, reason, cut: evidence.cut };
  return { kind: 'finalize', value: next };
}

/** Superseded admission never turns into another automatically invented input. */
export function finalizeContinuation(current: ContinuationRecord, kind: string, reason: string, cut: number): ContinuationRecord {
  if (current.phase === 'settled' || current.phase === 'cancelled') return current;
  if (!Number.isSafeInteger(cut) || cut < current.checkpointCut) throw new Error('Stale final continuation checkpoint.');
  return { ...current, revision: current.revision + 1, phase: 'finalizing', checkpointCut: cut, final: { kind, reason, cut } };
}

export function cancelContinuation(current: ContinuationRecord): ContinuationRecord {
  if (current.phase === 'settled' || current.phase === 'cancelled') return current;
  return { ...current, revision: current.revision + 1, phase: 'cancelled' };
}

function validateReceipt(receipt: ContinuationReceipt): void {
  if (!['pending', 'claimed', 'canceled'].includes(receipt.state) || !/^[a-f0-9]{64}$/.test(receipt.digest)
    || !Number.isSafeInteger(receipt.admittedAt) || receipt.admittedAt < 0
    || !Number.isSafeInteger(receipt.checkedCut) || receipt.checkedCut <= receipt.admittedAt) throw new Error('Invalid native input receipt.');
}

/** Receipt acknowledgement is distinct from model consumption or successful work. */
export function acknowledgeContinuation(current: ContinuationRecord, receipt: ContinuationReceipt): ContinuationRecord {
  validateReceipt(receipt);
  if (!current.attempt || receipt.messageId !== current.attempt.messageId) throw new Error('Continuation receipt does not match the reserved input.');
  if (current.attempt.receipt && current.attempt.receipt.digest !== receipt.digest) throw new Error('Continuation input digest changed.');
  if (current.phase !== 'reserved' && current.phase !== 'continuing') throw new Error('Logical task no longer admits this continuation receipt.');
  if (current.attempt.receipt?.state === 'canceled' && receipt.state !== 'canceled') throw new Error('Canceled continuation input cannot be revived.');
  if (current.attempt.receipt && receipt.checkedCut < current.attempt.receipt.checkedCut) throw new Error('Stale continuation input receipt.');
  return { ...current, revision: current.revision + 1, phase: 'continuing', attempt: { ...current.attempt, receipt: { ...receipt } } };
}

/** Final admission closes the logical task without claiming the parent read it. */
export function acknowledgeFinal(current: ContinuationRecord, receipt: ContinuationReceipt): ContinuationRecord {
  validateReceipt(receipt);
  if (!current.final || receipt.messageId !== current.binding.finalNoticeId || (current.phase !== 'finalizing' && current.phase !== 'settled')) {
    throw new Error('Final receipt does not match the logical task settlement.');
  }
  if (current.final.receipt && current.final.receipt.digest !== receipt.digest) throw new Error('Final notice digest changed.');
  if (current.phase === 'settled') return current;
  return { ...current, revision: current.revision + 1, phase: 'settled', final: { ...current.final, receipt: { ...receipt } } };
}
