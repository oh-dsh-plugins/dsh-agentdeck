import { record } from './contracts.js';

const statuses = ['completed', 'partial', 'failed', 'cancelled'];
export interface ParsedReport {
  value?: Record<string, unknown>;
  format: 'legacy-json' | 'agentdeck-result-v1' | 'none';
  valid: boolean;
  reason: 'valid' | 'missing-report' | 'invalid-json' | 'invalid-report' | 'multiple-reports' | 'nonterminal-report' | 'incomplete-report' | 'conflicting-status';
}
const validStatus = (value: Record<string, unknown>) => typeof value.status === 'string' && statuses.includes(value.status);

/** Scan already-valid JSON before duplicate root keys disappear into last-value semantics. */
function duplicateReportKeys(source: string): boolean {
  const keys = new Set<string>();
  let depth = 0;
  let keyExpected = false;
  for (let index = 0; index < source.length; index++) {
    const character = source[index];
    if (character === '"') {
      const start = index++;
      for (; index < source.length && source[index] !== '"'; index++) if (source[index] === '\\') index++;
      if (depth === 1 && keyExpected) {
        const key: string = JSON.parse(source.slice(start, index + 1));
        if (keys.has(key)) return true;
        keys.add(key);
        keyExpected = false;
      }
    } else if (character === '{' || character === '[') {
      if (++depth === 1) keyExpected = true;
    } else if (character === '}' || character === ']') depth--;
    else if (character === ',' && depth === 1) keyExpected = true;
  }
  return false;
}

/** A report is a self-reported outcome, never independent verification of its claims. */
export function parseCompletionReport(source: string): ParsedReport {
  // Preserve the historical whole-object contract, including its permissive fields.
  const candidate = source.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    const value: unknown = JSON.parse(candidate);
    if (record(value)) return { value, format: 'legacy-json', valid: validStatus(value), reason: validStatus(value) ? 'valid' : 'invalid-report' };
  } catch { /* Only an explicit terminal versioned fence may follow readable prose. */ }

  const lines = source.split(/\r?\n/);
  let fence: { character: string; length: number; report: boolean; start: number } | undefined;
  const reports: { body: string; end: number }[] = [];
  const claims: string[] = [];
  let count = 0;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
      if (close && close[1][0] === fence.character && close[1].length >= fence.length) {
        if (fence.report) reports.push({ body: lines.slice(fence.start + 1, index).join('\n'), end: index });
        fence = undefined;
      }
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (open) {
      const report = open[2].trim() === 'agentdeck-result-v1';
      if (report) count++;
      fence = { character: open[1][0], length: open[1].length, report, start: index };
      continue;
    }
    const claim = /^STATUS:\s*(DONE|INCOMPLETE|BLOCKED)\s*$/.exec(line);
    if (claim) claims.push(claim[1]);
  }
  const result = (reason: ParsedReport['reason']): ParsedReport => ({ format: count ? 'agentdeck-result-v1' : 'none', valid: false, reason });
  if (!count) return result('missing-report');
  if (count !== 1) return result('multiple-reports');
  if (reports.length !== 1) return result('incomplete-report');
  if (lines.slice(reports[0].end + 1).join('\n').trim()) return result('nonterminal-report');
  let value: unknown;
  try { value = JSON.parse(reports[0].body); } catch { return result('invalid-json'); }
  if (!record(value) || duplicateReportKeys(reports[0].body) || !validStatus(value) || typeof value.summary !== 'string' || !value.summary.trim()
    || !Array.isArray(value.evidence) || !Object.hasOwn(value, 'coverage')
    || !(value.coverage === null || typeof value.coverage === 'string' || record(value.coverage))
    || !Array.isArray(value.artifacts) || !Array.isArray(value.limitations)) return result('invalid-report');
  const agrees = (claim: string) => claim === 'DONE' ? value.status === 'completed'
    : claim === 'INCOMPLETE' ? value.status === 'partial' || value.status === 'cancelled'
    : value.status === 'failed' || value.status === 'partial';
  if (new Set(claims).size > 1 || claims.some(claim => !agrees(claim))) return result('conflicting-status');
  return { value, format: 'agentdeck-result-v1', valid: true, reason: 'valid' };
}
