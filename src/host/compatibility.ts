import { getDshRuntimeVersion } from '@deepseek-ai/dsh-app-boot';
import type { HostContext, RuntimeAgent } from './types.js';

export const supportedHosts = { '0.2.3-alpha.3': 'live-policy', '0.2.3-alpha.4': 'live-policy' } as const;
export type SupportedHostVersion = keyof typeof supportedHosts;
export type HostFamily = 'session-policy' | 'live-policy';

/** Interpret saved receipts without admitting these releases as current runtimes. */
export function historicalHostFamily(version: string): HostFamily | undefined {
  if (/^0\.2\.2-rc\.[1-5]$/.test(version)) return 'session-policy';
  if (version === '0.2.3-alpha.2' || version === '0.2.3-alpha.3') return 'live-policy';
  return undefined;
}

export function hostCompatibility(version = getDshRuntimeVersion()): { version: SupportedHostVersion; family: HostFamily } {
  if (!Object.hasOwn(supportedHosts, version)) {
    throw new Error(`[AGENTDECK_UNSUPPORTED_DSH] DSH ${version} has no verified AgentDeck adapter.`);
  }
  const supported = version as SupportedHostVersion;
  return { version: supported, family: supportedHosts[supported] };
}

export class WorkspaceCompatibilityError extends Error {
  constructor(readonly code: 'AGENTDECK_WORKSPACE_MISMATCH' | 'AGENTDECK_WORKSPACE_UNVERIFIED', message: string) {
    super(`[${code}] ${message}`);
  }
}

export async function delegationWorkspace(ctx: HostContext, family: HostFamily, parent: RuntimeAgent,
  requested: string | undefined, signal: AbortSignal): Promise<{ cwd: string; nativeCwd?: string; expectedWorkspace?: string }> {
  const directories = ctx.get('workingDirectory');
  if (!directories) throw new Error('AgentDeck requires the native workingDirectory service.');
  const inherited = await directories.ensure(parent, signal);
  const cwd = await canonicalWorkspace(ctx, inherited, inherited, signal);
  if (requested !== undefined) await requireInheritedWorkspace(ctx, inherited, requested, signal, cwd);
  return { cwd, expectedWorkspace: cwd };
}

async function canonicalWorkspace(ctx: HostContext, path: string, cwd: string, signal?: AbortSignal): Promise<string> {
  const fs = ctx.get('fs');
  if (!fs) throw new WorkspaceCompatibilityError('AGENTDECK_WORKSPACE_UNVERIFIED', 'Native filesystem service is unavailable.');
  return fs.processPath(await fs.resolve(path, { cwd, signal }));
}

export async function requireInheritedWorkspace(ctx: HostContext, cwd: string, requested: string, signal?: AbortSignal,
  inherited?: string): Promise<string> {
  const expected = inherited ?? await canonicalWorkspace(ctx, cwd, cwd, signal);
  if (await canonicalWorkspace(ctx, requested, cwd, signal) !== expected) {
    throw new WorkspaceCompatibilityError('AGENTDECK_WORKSPACE_MISMATCH',
      `This DSH version delegates in the calling Session's workspace (${cwd}). Select a Session in the intended workspace before delegating.`);
  }
  return expected;
}
