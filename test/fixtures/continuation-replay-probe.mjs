// Test-only request observation and complete-script assertion around public replay.
import { appendFileSync, writeFileSync } from 'node:fs';
import { installLlmReplay } from '@deepseek-ai/dsh-llm-replay';

export const inject = ['llm'];
export function apply(ctx, config) {
  ctx.on('llm/stream', (options, next) => {
    appendFileSync(config.requests, JSON.stringify({ sessionId: options.sessionId, messages: options.messages }) + '\n');
    return next();
  });
  const replay = installLlmReplay(ctx, config.replay);
  ctx.effect(() => () => {
    try { replay.assertConsumed(); writeFileSync(config.consumed, JSON.stringify({ ok: true })); }
    catch (error) { writeFileSync(config.consumed, JSON.stringify({ ok: false, error: String(error) })); throw error; }
  });
}
