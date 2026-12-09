import { createScope } from '@deepseek-ai/dsh-scope';
import * as nativeSubagent from '@deepseek-ai/dsh-tool-subagent';
import { NativeToolRegistry, ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline';
import type { ToolRunContext } from '@deepseek-ai/dsh-tools';
import type { HostContext, RoleSnapshot, RuntimeAgent } from './types.js';
import { record, type TaskCommands } from './contracts.js';
import type { ContinuationBinding } from './continuation.js';
import type { LogicalSettlementReview, LogicalFinalCommit, LogicalOwnerClose, NativeContinuationReceipt } from './continuation-coordinator.js';
import { activationSession } from './sessions.js';
import { hostCompatibility, type SupportedHostVersion } from './compatibility.js';

/** Encode the enclosing call using the verified host's public input contract. */
export function nativeCallParent(version: SupportedHostVersion, outer: ToolRunContext) {
  const parent = version === '0.2.3-alpha.3' ? outer.token : {
    token: outer.token,
    environment: 'environment' in outer ? outer.environment : undefined,
  };
  // Each supported SDK declares one of these two shapes. Keep the assertion
  // at this boundary so the rest of prepare remains checked by that SDK.
  return parent as NonNullable<Parameters<ToolExecutionPipeline['prepare']>[0]['parent']>;
}

export class NativeDelegationFailure extends Error {
  readonly code: string;
  constructor(message: string, readonly noChildAccepted: boolean, code?: string) {
    super(message); this.name = 'NativeDelegationFailure'; this.code = code ?? 'AGENTDECK_NATIVE_FAILED';
  }
}

export interface LogicalReattachment {
  binding: ContinuationBinding; expectedCut: number; resultStartSeq: number; signal: AbortSignal;
  reconcile(session: LogicalSettlementReview['child']['session'], signal: AbortSignal, receipts: Pick<LogicalSettlementReview, 'continuationReceipt'>): Promise<void>;
}
export interface SettlementStartService {
  readonly settlementContinuationVersion: number;
  reattachSettlement(parent: RuntimeAgent, request: LogicalReattachment): Promise<unknown>;
  reconcileFinalDelivery(parent: RuntimeAgent, binding: ContinuationBinding, receipt: NativeContinuationReceipt, signal?: AbortSignal): Promise<unknown>;
  bindSettlementStart(token: ToolRunContext['token'], parent: NonNullable<ToolRunContext['agent']>, binding: ContinuationBinding): () => Promise<void>;
  registerSettlementCoordinator(name: string, review: (request: LogicalSettlementReview) => Promise<void>, options: { onFinalCommitted: (request: LogicalFinalCommit) => Promise<void>; onOwnerClosed: (request: LogicalOwnerClose) => Promise<void> }): () => Promise<void>;
}
function supportsSettlementStart(value: unknown): value is SettlementStartService {
  return record(value) && typeof value.settlementContinuationVersion === 'number' && value.settlementContinuationVersion >= 1
    && typeof value.bindSettlementStart === 'function' && typeof value.registerSettlementCoordinator === 'function'
    && typeof value.reattachSettlement === 'function' && typeof value.reconcileFinalDelivery === 'function';
}
export function settlementStartService(value: unknown): SettlementStartService {
  if (supportsSettlementStart(value)) return value;
  throw new NativeDelegationFailure('The host lacks durable pre-notification continuation APIs. No child was started; do not silently disable recovery or substitute a prompt workaround.', true, 'AGENTDECK_CONTINUATION_DEPENDENCY');
}

/** Each fixed capability is private; source lookup never changes the real caller. */
export class NativeDelegator implements TaskCommands {
  private readonly entries = new Map<string, Promise<{ key: object; name: string; registry: NativeToolRegistry; dispose(): Promise<void> }>>();
  private closed = false;
  constructor(private readonly ctx: HostContext, private readonly version = hostCompatibility().version) {}
  private entry(presetId?: string, maxTokens?: number): Promise<{ key: object; name: string; registry: NativeToolRegistry; dispose(): Promise<void> }> {
    const identity = `${presetId ?? 'native-inherited'}-${maxTokens ?? 'default'}`;
    let pending = this.entries.get(identity);
    if (pending) return pending;
    pending = (async () => {
      if (this.closed) throw new Error('AgentDeck is unloading.');
      const key = {};
      const scope = createScope(this.ctx, key);
      const registry = new NativeToolRegistry('AgentDeck private native startup');
      scope.ctx.tools.setRoot(registry);
      const name = `agentdeck_native_${identity.replace(/[^a-z0-9]/g, '_')}`;
      try {
        await scope.ctx.plugin(nativeSubagent, {
          provider: 'spawn', toolName: name, modelSelection: true, modelDiscovery: false,
          ...(presetId ? { agentPreset: presetId } : {}),
          ...(maxTokens === undefined ? {} : { agentOptions: { maxTokens } }),
        });
        return { key, name, registry, dispose: () => scope.dispose() };
      } catch (error) { await scope.dispose(); throw error; }
    })();
    this.entries.set(identity, pending);
    pending.catch(() => { if (this.entries.get(identity) === pending) this.entries.delete(identity); });
    return pending;
  }
  async invoke(presetId: string | undefined, args: Record<string, unknown>, outer: ToolRunContext, snapshot?: RoleSnapshot, binding?: ContinuationBinding): Promise<string> {
    if (!outer.agent) throw new NativeDelegationFailure('Native delegation requires a real calling Agent.', true);
    const logical = binding === undefined ? undefined : Object.freeze({ ...binding });
    const settlement = logical === undefined ? undefined : settlementStartService(this.ctx.subagents);
    const { pipeline, prepared } = await (async () => {
      outer.signal.throwIfAborted();
      const entry = await this.entry(presetId, snapshot?.policyVersion === 1 ? snapshot.model.maxTokens : undefined);
      if (!entry.registry.get(entry.name, entry.key)) throw new NativeDelegationFailure('Native spawn provider is unavailable; no child was started.', true, 'AGENTDECK_PROVIDER_UNAVAILABLE');
      const pipeline = new ToolExecutionPipeline(this.ctx, {
        get: name => name === entry.name && !this.closed ? entry.registry.get(entry.name, entry.key) : undefined,
      });
      const prepared = await pipeline.prepare({
        callId: `${outer.callId}:agentdeck-native` as any,
        rootCallId: outer.rootCallId, parent: nativeCallParent(this.version, outer),
        name: entry.name, arguments: args, agent: outer.agent, signal: outer.signal,
      });
      return { pipeline, prepared };
    })().catch(error => {
      if (error instanceof NativeDelegationFailure) throw error;
      throw new NativeDelegationFailure(error instanceof Error ? error.message : String(error), true);
    });
    let releaseSettlement: (() => Promise<void>) | undefined;
    if (prepared.kind === 'dispatch' && logical !== undefined) {
      try { releaseSettlement = settlement!.bindSettlementStart(prepared.exec.token, outer.agent, logical); }
      catch (error) {
        const failure = new NativeDelegationFailure(error instanceof Error ? error.message : String(error), true, 'AGENTDECK_CONTINUATION_BINDING');
        await pipeline.complete(prepared.exec, { kind: 'final-result', result: {
          isError: true, content: [{ type: 'text', text: failure.message }], error: { message: failure.message, info: { name: failure.name, code: failure.code } },
        } });
        throw failure;
      }
    }
    try {
      const beforeDispatch = prepared.kind !== 'dispatch';
      const dispatched = prepared.kind === 'dispatch' ? await pipeline.dispatch(prepared.exec) : prepared;
      // Native capacity is reserved before activation. Trust the typed tool-body
      // refusal, not text or an error emitted by the post-execute pipeline.
      const error = !beforeDispatch && dispatched.kind === 'post-result' && dispatched.result.isError
        ? dispatched.result.error : undefined;
      const refusal = error?.info?.name === 'SubagentError' && error.info.code === 'ACTIVATION_LIMIT_REACHED'
        ? new NativeDelegationFailure(error.message, true, error.info.code) : undefined;
      const result = await pipeline.complete(prepared.exec, dispatched).catch(error => {
        if (!beforeDispatch && !refusal) throw error;
        throw new NativeDelegationFailure(error instanceof Error ? error.message : String(error), true);
      });
      for (const context of result.additionalContexts ?? []) outer.deferContext(context);
      if (result.isError) {
        throw new NativeDelegationFailure(result.error.message, beforeDispatch || refusal !== undefined, result.error.info?.code);
      }
      if (refusal) throw refusal;
      if (result.concludesTurn) outer.concludeTurn();
      try {
        const childId = await activationSession(result.value, outer.agent, outer.signal, this.ctx.subagents);
        if (logical !== undefined && childId !== logical.childId) throw new Error('Native acceptance does not match the durably enrolled child identity.');
        return childId;
      } catch (error) { throw new NativeDelegationFailure(`Native child was accepted but its Session identity could not be resolved: ${error instanceof Error ? error.message : String(error)}. Reconcile the existing startup; do not repeat it.`, false); }
    } finally { await releaseSettlement?.(); }
  }
  async send(actor: RuntimeAgent, childId: string, text: string, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    return this.ctx.subagents.sendMessage(actor, childId as Parameters<HostContext['subagents']['sendMessage']>[1], [{ type: 'text', text }], { signal });
  }
  async interrupt(actor: RuntimeAgent, childId: string): Promise<void> {
    const child = this.ctx.agents.get(childId as RuntimeAgent['id']);
    this.ctx.subagents.interrupt(childId as Parameters<HostContext['subagents']['interrupt']>[0], { kind: 'ancestor', agent: actor });
    // Native interruption is a synchronous stop request, not a durable receipt.
    // Capture the exact live child before it can detach, then join its checkpoint.
    if (child !== undefined) await child.ctx.sessions.flush(child.session);
  }
  async dispose(): Promise<void> {
    this.closed = true;
    const entries = await Promise.allSettled([...this.entries.values()]);
    await Promise.all(entries.filter((entry): entry is PromiseFulfilledResult<any> => entry.status === 'fulfilled').map(entry => entry.value.dispose()));
    this.entries.clear();
  }
}
