import type { Context } from '@deepseek-ai/cordis';
import * as sessionRuntime from '@deepseek-ai/dsh-session';
import { isDeepStrictEqual } from 'node:util';
import { isAbsolute } from 'node:path';
import { directoryHistory } from './host/workspace.js';
import { storeSpec } from './host/store.js';
import { historicalHostFamily } from './host/compatibility.js';
import { record } from './host/contracts.js';

export interface MigrationPreflightOptions {
  /** Complete stored IDs from an independent source-side inventory, including unreadable Sessions. */
  inventorySessionIds: (signal?: AbortSignal) => Promise<readonly string[]>;
  signal?: AbortSignal;
}

// Stock notices and relays use a fresh randomUUID. Adapted AgentDeck final
// deliveries reserve a separate stable ID and must never enter this path.
const nativeMessageId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface NativeInboxLineage {
  isSameTree(id: string): boolean;
  isDirectChild(id: string): boolean;
}

interface StoredSession {
  header: sessionRuntime.SessionHeader;
  inheritedEventCount: number;
  events: readonly sessionRuntime.SessionEvent[];
}

function nativeTreeRoot(id: string, headers: ReadonlyMap<string, sessionRuntime.SessionHeader>): string | undefined {
  const visited = new Set<string>();
  let header = headers.get(id);
  while (header && !visited.has(header.id)) {
    if (header.origin !== 'subagent') return header.parentSession === undefined ? header.id : undefined;
    if (!header.parentSession) return undefined;
    visited.add(header.id);
    header = headers.get(header.parentSession);
  }
  return undefined;
}

function isOrdinaryNativeInput(id: string, source: unknown, lineage: NativeInboxLineage): boolean {
  if (!nativeMessageId.test(id) || !record(source) || typeof source.senderSessionId !== 'string') return false;
  if (source.kind === 'agent-message') {
    return Object.keys(source).length === 3 && source.form === 'relay' && lineage.isSameTree(source.senderSessionId);
  }
  return Object.keys(source).length === 5 && source.kind === 'subagent-settled' && source.form === 'notice'
    && typeof source.summary === 'string' && source.summary.length > 0
    && typeof source.stopReason === 'string'
    && ['completed', 'aborted', 'error', 'max-tokens', 'refusal'].includes(source.stopReason)
    && lineage.isDirectChild(source.senderSessionId);
}

/** Nonhuman input needs a matched claim and durable append in the receiving log. */
function ordinaryInboxClosed(events: readonly sessionRuntime.SessionEvent[], inheritedEventCount: number,
  acceptsNativeInput: (seq: number, id: string, source: unknown) => boolean): boolean {
  const queues = { 'next-turn': [] as { id: string }[], 'next-step': [] as { id: string }[] };
  const seen = new Set<string>();
  const nativeInputs = new Set<string>();
  const claimed = new Map<string, { id: string }>();
  for (const event of events) {
    // A fork does not prove delivery of a native input still pending at its cut.
    if (event.seq === inheritedEventCount && inheritedEventCount > 0 && (
      [...claimed.keys()].some(id => nativeInputs.has(id))
      || Object.values(queues).some(queue => queue.some(message => nativeInputs.has(message.id)))
    )) return false;
    if (event.type === 'user/message') {
      if (record(event.data) && typeof event.data.id === 'string' && seen.has(event.data.id)) {
        if (!isDeepStrictEqual(claimed.get(event.data.id), event.data)) return false;
        if (nativeInputs.has(event.data.id) && event.surfaceOp !== 'append') return false;
        claimed.delete(event.data.id);
      }
      continue;
    }
    if (!event.type.startsWith('agent/inbox/')) continue;
    const data: unknown = event.data;
    if (event.type !== 'agent/inbox/spliced' || !record(data)) return false;
    const { target, start, removedCount = 0, inserted, outcome } = data;
    if ((target !== 'next-turn' && target !== 'next-step') || typeof start !== 'number'
      || !Number.isSafeInteger(start) || start < 0 || typeof removedCount !== 'number'
      || !Number.isSafeInteger(removedCount) || removedCount < 0 || !Array.isArray(inserted)
      || (outcome !== undefined && outcome !== 'canceled') || (outcome === 'canceled' && removedCount === 0)
      || Object.keys(data).some(key => !['target', 'start', 'removedCount', 'inserted', 'outcome'].includes(key))) return false;
    const queue = queues[target];
    if (start > queue.length || removedCount > queue.length - start) return false;
    for (const message of inserted) {
      if (!record(message) || message.role !== 'user' || typeof message.id !== 'string' || !message.id
        || !Array.isArray(message.content)
        || Object.keys(message).some(key => !['role', 'id', 'content', 'source'].includes(key)) || seen.has(message.id)) return false;
      if (!isDeepStrictEqual(message.source, { kind: 'user' })) {
        if (!acceptsNativeInput(event.seq, message.id, message.source)) return false;
        nativeInputs.add(message.id);
      }
      seen.add(message.id);
    }
    const removed = queue.splice(start, removedCount, ...inserted);
    if (outcome === 'canceled') {
      if (removed.some(message => nativeInputs.has(message.id))) return false;
      continue;
    }
    if (removedCount > 0 && (start !== 0 || inserted.length > 0 || (target === 'next-turn' && removedCount !== 1))) return false;
    for (const message of removed) claimed.set(message.id, message);
  }
  return claimed.size === 0 && queues['next-turn'].length === 0 && queues['next-step'].length === 0;
}

export class MigrationPreflightError extends Error {
  readonly code = 'AGENTDECK_MIGRATION_UNVERIFIED';
  constructor(message: string) { super(`[AGENTDECK_MIGRATION_UNVERIFIED] ${message}`); }
}

/** Run in a compatible source environment, then again on a quiescent consistent copy.
 * This inventories data only. It never resumes an Agent, reconciles receipts, or
 * authorizes opening the source profile in a different DSH version.
 * A legacy read may import storage; use the preserved copy for that operation.
 */
export async function preflightMigration(ctx: Context, sourceVersion: string, options: MigrationPreflightOptions) {
  function refuse(message: string): never { throw new MigrationPreflightError(message); }
  // Recognizing a historical receipt does not establish a forward migration path.
  if (!/^0\.2\.2-rc\.[1-5]$/.test(sourceVersion) && !['0.2.3-alpha.2', '0.2.3-alpha.3'].includes(sourceVersion)) {
    if (historicalHostFamily(sourceVersion)) refuse(`Unsupported migration from ${sourceVersion} to 0.2.3-alpha.3; downgrades are not supported.`);
    refuse(`Unknown source runtime ${sourceVersion}.`);
  }
  const facility = ctx.get('storageDomain');
  const persistence = ctx.get('sessionPersistence' as any) as any;
  if (!facility || !persistence || typeof persistence.list !== 'function' || typeof persistence.open !== 'function') {
    refuse('Complete storageDomain and raw sessionPersistence services are required.');
  }
  const agents = ctx.get('agents');
  if (agents?.list().length) refuse('Live Agents must be stopped before checking the consistent copy.');
  const { signal, inventorySessionIds } = options ?? {};
  if (typeof inventorySessionIds !== 'function') refuse('An independent, complete stored Session inventory is required. A persistence listing can omit unreadable Sessions.');
  const listVerified = async () => {
    signal?.throwIfAborted();
    const expected = await inventorySessionIds!(signal);
    if (!Array.isArray(expected) || expected.some(id => typeof id !== 'string' || !id) || new Set(expected).size !== expected.length) {
      refuse('The independent stored Session inventory contains invalid or duplicate IDs.');
    }
    const listed = await persistence.list({ signal });
    const visibleIds = new Set<string>(listed.map((entry: any) => entry.header.id));
    if (visibleIds.size !== listed.length || expected.length !== visibleIds.size || expected.some(id => !visibleIds.has(id))) {
      refuse('The persistence listing does not match the independent stored Session inventory. Preserve the profile and investigate missing or unreadable Sessions.');
    }
    return listed;
  };
  const listed = await listVerified();
  const domain = await facility!.open(storeSpec);
  try {
    const inventory = () => Object.fromEntries(['overrides', 'snapshots', 'runs', 'continuations', 'work']
      .map(table => [table, [...domain.table(table as any).entries()]])) as Record<string, [string, any][]>;
    const before = structuredClone(inventory());
    // A settled/cancelled phase does not prove consumption of an admitted input.
    // No verified public adapter exists for the old adapted-host receipt digest.
    if (before.continuations!.length || before.work!.length) {
      refuse(`Old native receipt protocol is unverified; continuation/work records require their original owner. Records: ${[...before.continuations!, ...before.work!].map(([id]) => id).join(', ')}. Preserve the entire profile.`);
    }
    const headers = new Map<string, sessionRuntime.SessionHeader>();
    const baseline = new Map<string, StoredSession>();
    for (const entry of listed) {
      signal?.throwIfAborted();
      const id = entry.header.id;
      if (headers.has(id)) refuse(`Duplicate stored Session ${id}.`);
      const handle = await persistence.open(id, 'read', { signal });
      try {
        if (handle.id !== id || handle.header.id !== id) refuse(`Session identity conflict: ${id}.`);
        const { events } = await handle.read(0, undefined, { signal });
        if (!Array.isArray(events) || events.some((event: any, index: number) => event.seq !== index)) {
          refuse(`Session ${id} has an incomplete or non-contiguous durable log.`);
        }
        const inheritedEventCount = handle.inheritedEventCount ?? (handle.header.isSeeded === true ? undefined : 0);
        if (typeof inheritedEventCount !== 'number' || !Number.isSafeInteger(inheritedEventCount) || inheritedEventCount < 0
          || (inheritedEventCount > 0 && (handle.header.isSeeded !== true || events[inheritedEventCount]?.type !== 'session/end-seed'
            || events[inheritedEventCount].data?.inherited !== true))) {
          refuse(`Session ${id} has an unverified inherited event cut.`);
        }
        headers.set(id, handle.header);
        baseline.set(id, { header: handle.header, inheritedEventCount, events });
      } finally { await handle.close(); }
    }
    const stockInboxFormat = ['0.2.2-rc.5', '0.2.3-alpha.2', '0.2.3-alpha.3'].includes(sourceVersion);
    // Originals come before their forks. An exact prefix match against a
    // previously verified log proves ownership without relying on a fork's ID.
    const ordered = [...baseline].sort(([, a], [, b]) => a.inheritedEventCount - b.inheritedEventCount);
    const verifiedLogs: StoredSession[] = [];
    for (const [id, saved] of ordered) {
      signal?.throwIfAborted();
      const { inheritedEventCount, events } = saved;
      const root = nativeTreeRoot(id, headers);
      const isSameTree = (senderId: string) => senderId !== id && root !== undefined && nativeTreeRoot(senderId, headers) === root;
      const lineage: NativeInboxLineage = {
        isSameTree,
        isDirectChild: childId => isSameTree(childId) && headers.get(childId)?.parentSession === id,
      };
      const inheritedVerified = inheritedEventCount === 0 || verifiedLogs.some(candidate => {
        const prefix = events.slice(0, inheritedEventCount);
        return candidate.inheritedEventCount < inheritedEventCount
          && candidate.events.length >= inheritedEventCount
          && prefix.every((event, index) => isDeepStrictEqual(event, candidate.events[index]));
      });
      if (!inheritedVerified) refuse(`Session ${id} has an unverified inherited event cut.`);
      const acceptsNativeInput = (seq: number, messageId: string, source: unknown) => {
        if (!stockInboxFormat) return false;
        if (seq >= inheritedEventCount) return isOrdinaryNativeInput(messageId, source, lineage);
        return inheritedVerified;
      };
      if (!ordinaryInboxClosed(events, inheritedEventCount, acceptsNativeInput)) {
        refuse(`Session ${id} has native inbox history with pending, unverified or uncommitted input. Preserve the source profile for its original owner.`);
      }
      verifiedLogs.push(saved);
    }
    const snapshots = new Map(before.snapshots!);
    for (const [id, snapshot] of snapshots) {
      if (snapshot.id !== id || ![1, 2].includes(snapshot.policyVersion)) refuse(`Invalid snapshot identity/policy: ${id}.`);
    }
    const children = new Set<string>();
    for (const [id, run] of before.runs!) {
      const snapshot = snapshots.get(run.revision);
      if (run.id !== id || !snapshot || snapshot.role.id !== run.roleId || !headers.has(run.parentId)) refuse(`Run ${id} has a missing/conflicting snapshot or parent.`);
      if (run.phase === 'starting' || run.phase === 'uncertain') refuse(`Run ${id} has unresolved startup ownership.`);
      if (run.phase === 'accepted' && !run.childId) refuse(`Run ${id} has no accepted child identity.`);
      if (run.childId) {
        const header = headers.get(run.childId);
        if (children.has(run.childId) || !header || header.origin !== 'subagent' || header.parentSession !== run.parentId || header.agentPreset !== snapshot.presetId) {
          refuse(`Run ${id} has a missing/conflicting child or preset.`);
        }
        if (snapshot.expectedWorkspace === undefined) {
          const cut = run.workspaceCut;
          const { events } = baseline.get(run.childId)!;
          const durableCursor = events.at(-1)?.seq ?? -1;
          // Historical cold observations could include deterministic interrupted-turn closers.
          // Account for them only when interpreting the workspace cursor, never as admission evidence.
          const observedCursor = cut && cut.cursor > durableCursor && typeof sessionRuntime.interruptedTurnClosers === 'function'
            ? (sessionRuntime.interruptedTurnClosers(events).at(-1)?.seq ?? durableCursor) : durableCursor;
          if (!cut || historicalHostFamily(cut.sourceVersion) !== 'session-policy' || cut.childId !== run.childId ||
            cut.parentId !== run.parentId || cut.presetId !== snapshot.presetId || cut.snapshotId !== snapshot.id ||
            cut.createdAt !== header.createdAt || !isAbsolute(cut.cwd) || !Number.isSafeInteger(cut.cursor) ||
            cut.cursor < -1 || cut.cursor > observedCursor || cut.directoryHistory !== directoryHistory(events)) {
            refuse(`Run ${id} has no matching historical workspace receipt.`);
          }
        } else if (typeof snapshot.expectedWorkspace !== 'string' || !isAbsolute(snapshot.expectedWorkspace)) {
          refuse(`Run ${id} has an invalid expected workspace.`);
        }
        children.add(run.childId);
      }
    }
    // Detect drift rather than issue a durable clearance token. The caller still
    // owns stopping writers and keeping the checked copy closed until target open.
    if (!isDeepStrictEqual(before, inventory())) refuse('AgentDeck inventory changed during preflight.');
    const after = await listVerified();
    if (after.length !== headers.size || after.some((entry: any) => !headers.has(entry.header.id))) refuse('Stored Session inventory changed during preflight.');
    for (const id of headers.keys()) {
      const handle = await persistence.open(id, 'read', { signal });
      try {
        const { events } = await handle.read(0, undefined, { signal });
        const inheritedEventCount = handle.inheritedEventCount ?? (handle.header.isSeeded === true ? undefined : 0);
        if (handle.id !== id || !isDeepStrictEqual(baseline.get(id), { header: handle.header, inheritedEventCount, events })) {
          refuse(`Session ${id} changed during preflight.`);
        }
      } finally { await handle.close(); }
    }
    return { sourceVersion, targetVersion: '0.2.3-alpha.3', sessions: headers.size, snapshots: snapshots.size,
      runs: before.runs!.length, continuations: 0, work: 0 };
  } finally { await domain.close(); }
}
