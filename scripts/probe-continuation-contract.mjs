#!/usr/bin/env node
// This public-surface prerequisite is necessary, not proof of recovery behavior.
import SubagentRuntime from '@deepseek-ai/dsh-subagent';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { NativeDelegationFailure, settlementStartService } from '../lib/host/native.js';

const args = process.argv.slice(2);
if (args.length > 1 || args.some(arg => arg !== '--report')) throw new Error('Use no argument for a strict check, or --report for CI compatibility reporting.');
const report = args.includes('--report');

try {
  const service = settlementStartService(SubagentRuntime.prototype);
  // Resolve only from the already selected native closure, never another installed SDK.
  const native = createRequire(import.meta.resolve('@deepseek-ai/dsh-subagent'));
  const { FileSystem } = await import(pathToFileURL(native.resolve('@deepseek-ai/dsh-fs')).href);
  if (FileSystem.prototype.textMutationEventsVersion !== 1) throw new NativeDelegationFailure('Authoritative completed-work events are unavailable.', true, 'AGENTDECK_CONTINUATION_DEPENDENCY');
  console.log(JSON.stringify({ status: 'supported', nativeContinuationContract: service.settlementContinuationVersion, textMutationEventsVersion: 1, required: true, behavioralAcceptance: 'separate' }));
} catch (error) {
  const unavailable = error instanceof NativeDelegationFailure && error.code === 'AGENTDECK_CONTINUATION_DEPENDENCY';
  if (unavailable) console.log(JSON.stringify({ status: 'unsupported', code: error.code, reason: error.message, required: true, behavioralAcceptance: 'not-run' }));
  console.error(`${error.code ?? 'AGENTDECK_CONTINUATION_PROBE_FAILED'}: ${error.message}`);
  process.exitCode = report && unavailable ? 0 : 1;
}
