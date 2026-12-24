import { getDshRuntimeVersion } from '@deepseek-ai/dsh-app-boot';
import type { HostContext, RuntimeAgent } from './types.js';

export const supportedHosts = ['0.3.0-rc.3', '0.3.0-rc.4', '0.3.0-rc.5', '0.4.0-alpha.1'] as const;
export type SupportedHostVersion = typeof supportedHosts[number];
type HistoricalHostFamily = 'session-policy' | 'live-policy';

/** Interpret saved receipts without admitting these releases as current runtimes. */
export function historicalHostFamily(version: string): HistoricalHostFamily | undefined {
  if (/^0\.2\.2-rc\.[1-5]$/.test(version)) return 'session-policy';
  if (/^0\.2\.3-alpha\.[2-4]$/.test(version)) return 'live-policy';
  return undefined;
}

export function hostCompatibility(version = getDshRuntimeVersion()): { version: SupportedHostVersion } {
  const supported = supportedHosts.find(host => host === version);
  if (!supported) {
    throw new Error(`[AGENTDECK_UNSUPPORTED_DSH] DSH ${version} has no verified AgentDeck adapter.`);
  }
  return { version: supported };
}

/** Only macOS system aliases; never collapse a project link or a traversal. */
export function recordWorkspacePath(path: string): string {
  return process.platform === 'darwin' && /^\/(tmp|var|etc)(?:\/|$)/.test(path) && !path.split('/').includes('..')
    ? `/private${path}` : path;
}

export class WorkspaceCompatibilityError extends Error {
  constructor(readonly code: 'AGENTDECK_WORKSPACE_MISMATCH' | 'AGENTDECK_WORKSPACE_UNVERIFIED', message: string) {
    super(`[${code}] ${message}`);
  }
}

export async function delegationWorkspace(ctx: HostContext, version: SupportedHostVersion, parent: RuntimeAgent,
  requested: string | undefined, signal: AbortSignal): Promise<{ cwd: string; nativeCwd?: string; expectedWorkspace?: string }> {
  const directories = ctx.get('workingDirectory');
  if (!directories) throw new Error('AgentDeck requires the native workingDirectory service.');
  const inherited = await directories.ensure(parent, signal);
  const cwd = await canonicalWorkspace(ctx, inherited, inherited, signal);
  // Alpha.1 retains the parent's spelling when set() resolves to the same directory.
  // An inherited symlink could therefore retarget a child after validation.
  if (version === '0.4.0-alpha.1' && inherited !== cwd && recordWorkspacePath(inherited) !== cwd) {
    throw new WorkspaceCompatibilityError('AGENTDECK_WORKSPACE_MISMATCH',
      `Open the parent Session at the canonical workspace ${cwd} before delegating; this host retains the alias ${inherited}.`);
  }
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
