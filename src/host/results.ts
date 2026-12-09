import { createHash } from 'node:crypto';
import type { RoleSnapshot, RunRecord } from './types.js';
import { record, type ResultQueries } from './contracts.js';
import { parseCompletionReport } from './result-report.js';

/** Project only immutable historical settings; a read must never migrate a task. */
export function executionPolicy(snapshot?: RoleSnapshot) {
  if (!snapshot) return { version: null, recovery: 'unknown', limits: null };
  if (snapshot.policyVersion === 2) return { version: 2, recovery: 'native', limits: null };
  const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
  const input = [snapshot.budget?.elasticTokens, snapshot.budget?.safeInputTokens].filter(value => value !== undefined);
  return { version: 1, recovery: 'legacy', limits: {
    inputTokens: input.length && input.every(positive) ? Math.min(...input as number[]) : null,
    targetTokens: positive(snapshot.budget?.targetTokens) ? snapshot.budget.targetTokens : null,
    outputTokens: positive(snapshot.model.maxTokens) ? snapshot.model.maxTokens : null,
  } };
}

export class ResultRevisionError extends Error {
  constructor() { super('Result revision is missing or changed. Reload the first page.'); }
}

function text(content: unknown[]): string {
  return content.flatMap(block => record(block) && block.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('\n');
}
function items(value: unknown): unknown[] { return value === undefined || value === null ? [] : Array.isArray(value) ? value : [value]; }

/** Current-turn evidence owns its result; unsupported terminal states stay unverified. */
export async function readRunResult(queries: ResultQueries, run: RunRecord, offset = 0, limit = 12_000, expectedRevision?: unknown, signal?: AbortSignal, section?: unknown): Promise<Record<string, unknown>> {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1) throw new Error('Result offset/limit must be non-negative/positive integers.');
  if (section !== undefined && section !== 'nativeStop') throw new Error('Unknown result section; use nativeStop or omit section for the report.');
  const checkRevision = offset > 0 || (section === 'nativeStop' && expectedRevision !== undefined);
  if (checkRevision && (typeof expectedRevision !== 'string' || !expectedRevision || !run.childId)) throw new ResultRevisionError();
  if (!run.childId) return { childId: null, status: run.phase, summary: run.error ?? 'Task has not published a child.', rawText: '', totalCharacters: 0 };
  const events = await queries.events(run.childId, signal);
  let finalText = '';
  let lastNonblankText = '';
  let nativeStop: unknown;
  let ended = false;
  let turnIdentity: [number | undefined, unknown] | undefined;
  const usage: Record<'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'reasoningTokens', number | null> = { inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null };
  for (const event of events) {
    if (event.type === 'turn/start') { finalText = ''; lastNonblankText = ''; nativeStop = undefined; ended = false; turnIdentity = [event.seq, event.data.turn]; }
    if (event.type === 'assistant/message') {
      const content = record(event.data.message) && Array.isArray(event.data.message.content) ? event.data.message.content : [];
      const messageText = text(content);
      if (messageText.trim()) lastNonblankText = messageText;
      // Native DSH commits tool-call messages before executing the tools.
      finalText = content.some(block => record(block) && block.type === 'tool-call') ? '' : messageText;
      if (record(event.data.usage)) for (const key of Object.keys(usage) as (keyof typeof usage)[]) {
        const value = event.data.usage[key];
        if (typeof value === 'number' && Number.isFinite(value)) usage[key] = (usage[key] ?? 0) + value;
      }
    }
    if (event.type === 'turn/end') { nativeStop = event.data.reason; ended = true; }
  }
  const provisionalText = !finalText.trim() && Boolean(lastNonblankText);
  const rawText = provisionalText ? lastNonblankText : finalText;
  const parsed = parseCompletionReport(finalText);
  const report = parsed.value;
  const validStatus = parsed.valid;
  const terminal = record(nativeStop) ? nativeStop.kind : undefined;
  const known = terminal === 'completed' || terminal === 'error' || terminal === 'aborted' || terminal === 'interrupted' || terminal === 'max-tokens' || terminal === 'blocked';
  const unknown = ended && !known;
  const status = !ended ? (queries.status(run.childId) === 'running' ? 'running' : turnIdentity ? 'end-unconfirmed' : 'pending')
    : terminal === 'aborted' || terminal === 'interrupted' ? 'cancelled' : terminal === 'max-tokens' ? 'partial'
    : terminal === 'blocked' ? 'blocked' : terminal === 'error' ? 'failed' : unknown || !validStatus ? 'finished-unverified' : report!.status;
  const diagnostics = unknown ? ['Native terminal outcome is unsupported; inspect nativeStop and evidence before accepting completion.'] : [];
  // Usage counters do not change report pagination identity.
  const resultRevision = createHash('sha256').update(JSON.stringify([
    run.childId, turnIdentity, finalText, status, nativeStop, ...(provisionalText ? [rawText] : []),
  ])).digest('hex');
  if (checkRevision && expectedRevision !== resultRevision) throw new ResultRevisionError();
  const page = (body: string) => {
    const end = Math.min(body.length, offset + Math.min(50_000, limit));
    return { rawText: body.slice(offset, end), totalCharacters: body.length, ...(end < body.length ? { nextOffset: end } : {}) };
  };
  if (section === 'nativeStop') {
    const body = nativeStop == null ? '' : JSON.stringify(nativeStop, null, 2);
    return { childId: run.childId, section, resultRevision, ...page(body) };
  }
  // Keep the structured preview bounded independently of the raw-text cursor.
  // The complete report (including oversized fields) remains available in rawText pages.
  const preview = { evidence: items(report?.evidence), coverage: report?.coverage ?? null,
    artifacts: items(report?.artifacts), limitations: items(report?.limitations) };
  const budget = Math.min(4000, Math.max(256, limit));
  const details = { evidence: [] as unknown[], coverage: null as unknown, artifacts: [] as unknown[], limitations: [] as unknown[] };
  let remaining = budget;
  const omitted: string[] = [];
  for (const key of ['limitations', 'coverage', 'artifacts', 'evidence'] as const) {
    const size = JSON.stringify(preview[key]).length;
    if (size <= remaining) {
      Object.assign(details, { [key]: preview[key] });
      remaining -= size;
    } else omitted.push(key);
  }
  if (omitted.length) details.limitations.push(`Large fields in the paged raw text: ${omitted.join(', ')}.`);
  if (!validStatus && report?.limitations === undefined) details.limitations.push('Final answer is not a validated AgentDeck completion report. Inspect the evidence before accepting completion.');
  let stop = nativeStop ?? null;
  const stopText = typeof stop === 'string' ? stop : JSON.stringify(stop);
  const nativeStopTruncated = stopText.length > budget;
  if (nativeStopTruncated) {
    if (record(nativeStop)) {
      const cause = record(nativeStop.error) ? nativeStop.error : nativeStop;
      const message = cause.message ?? nativeStop.message ?? nativeStop.error;
      stop = { kind: typeof terminal === 'string' ? terminal.slice(0, 100) : 'unknown', truncated: true,
        code: typeof cause.code === 'string' ? cause.code.slice(0, 100) : typeof cause.code === 'number' ? cause.code : undefined,
        message: (typeof message === 'string' ? message : stopText).slice(0, budget),
        source: { sessionId: run.childId, event: 'turn/end', turn: turnIdentity?.[1] } };
    } else stop = stopText.slice(0, budget);
  }
  return {
    childId: run.childId, status, summary: (typeof report?.summary === 'string' ? report.summary : finalText).slice(0, Math.min(2000, budget)),
    ...details, limitations: [...details.limitations, ...diagnostics], diagnostics, resultRevision, ...page(rawText),
    ...(provisionalText ? { provisionalText } : {}), ...(nativeStopTruncated ? { nativeStopTruncated } : {}),
    report: {
      format: parsed.format, valid: parsed.valid, reason: parsed.reason,
      ...(ended && validStatus && report ? { status: report.status, hasEvidence: preview.evidence.length > 0 } : {}),
    },
    nativeOutcome: known ? terminal : ended ? 'unknown' : null,
    usage: Object.values(usage).some(value => value !== null) ? usage : null, nativeStop: stop,
  };
}
