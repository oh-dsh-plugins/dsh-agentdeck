// Test-only external-storage acknowledgement barrier. All data operations still
// use the selected runtime's public JsonStorageBackend and real atomic writes.
import { existsSync, watch, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { storageBackendServiceKey } from '@deepseek-ai/dsh-storage';
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json';

export const inject = ['storage'];
export function apply(ctx, config) {
  const actual = new JsonStorageBackend(config.root);
  const lifetime = new AbortController();
  const held = new Set();
  const barriers = config.barriers ?? [config];
  async function hold(value, cut) {
    const gate = Promise.withResolvers();
    const check = () => { if (existsSync(cut.release)) gate.resolve(); };
    const watcher = watch(dirname(cut.release), check);
    const abort = () => gate.reject(new Error('Acceptance storage barrier disposed.'));
    lifetime.signal.addEventListener('abort', abort, { once: true });
    try {
      // The parent test may terminate only this task-owned runtime at the held cut.
      writeFileSync(`${cut.entered}.pid`, String(process.pid));
      writeFileSync(cut.entered, JSON.stringify(value));
      check();
      await gate.promise;
    } finally { watcher.close(); lifetime.signal.removeEventListener('abort', abort); }
  }
  const backend = {
    kv: {
      async open(descriptor) {
        const unit = await actual.kv.open(descriptor);
        if (descriptor.name !== 'dsh_agentdeck') return unit;
        return {
          loadAll: () => unit.loadAll(),
          async putRecord(table, key, value) {
            await unit.putRecord(table, key, value);
            if (table === 'continuations' && config.observed) writeFileSync(config.observed, JSON.stringify(value));
            const cut = table === 'continuations' && barriers.find(item => !held.has(item.entered) && !existsSync(item.entered) && value.phase === item.phase);
            if (cut) {
              held.add(cut.entered);
              await hold(value, cut);
              if (cut.rejectAfterRelease) {
                writeFileSync(`${cut.entered}.rejected`, 'after-durable-write', { flag: 'wx' });
                throw new Error('Deterministic acknowledgement loss after the real durable write.');
              }
            }
          },
          deleteRecord: (table, key) => unit.deleteRecord(table, key),
          deleteRecords: (table, keys) => unit.deleteRecords(table, keys),
          backupRecord: (table, key) => unit.backupRecord(table, key),
          setGlobal: value => unit.setGlobal(value),
          close: () => unit.close(),
        };
      },
    },
    async close() { lifetime.abort(); await actual.close(); },
  };
  const unregister = ctx.get('storage').backend.register('agentdeck-acceptance-json', backend);
  ctx.provide(storageBackendServiceKey('agentdeck-acceptance-json'), backend);
  ctx.effect(() => async () => { lifetime.abort(); unregister(); await actual.close(); });
}
