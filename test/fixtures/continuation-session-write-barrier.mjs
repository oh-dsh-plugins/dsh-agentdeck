// Test-only acknowledgement hold at the public native durability checkpoint.
// Real SessionPersistence still handles all writes; no private log codec is copied.
import { appendFileSync, existsSync, readFileSync, watch, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const inject = ['sessions', 'tools'];
export function apply(ctx, config) {
  const lifetime = new AbortController();
  let cancellation;
  const trace = value => appendFileSync(config.trace, JSON.stringify(value) + '\n');
  ctx.on('tools/execute', async (exec, next) => {
    if (exec.name === 'scene_agent_control' && exec.arguments.action === 'interrupt') {
      writeFileSync(config.controlStarted, JSON.stringify({ childId: exec.arguments.childId }));
    }
    return next();
  });
  ctx.on('session/event', (session, event) => {
    if (!existsSync(config.armed) || !existsSync(config.checkpoint)) return;
    const child = JSON.parse(readFileSync(config.checkpoint, 'utf8')).binding.childId;
    if (session.id === child && event.type === 'agent/inbox/spliced' && event.data.outcome === 'canceled') {
      cancellation = { childId: child, seq: event.seq };
      trace({ kind: 'cancellation-observed', ...cancellation });
    }
  });
  ctx.on('session/flush', async session => {
    if (!cancellation || session.id !== cancellation.childId || existsSync(config.entered)) return;
    const gate = Promise.withResolvers();
    const check = () => { if (existsSync(config.release)) gate.resolve(); };
    const watcher = watch(dirname(config.release), check);
    const abort = () => gate.reject(new Error('Acceptance cancellation checkpoint disposed.'));
    lifetime.signal.addEventListener('abort', abort, { once: true });
    try {
      writeFileSync(config.entered, JSON.stringify(cancellation));
      trace({ kind: 'durability-checkpoint-entered', ...cancellation });
      check(); await gate.promise;
    } finally { watcher.close(); lifetime.signal.removeEventListener('abort', abort); }
  });
  ctx.effect(() => () => lifetime.abort());
}
