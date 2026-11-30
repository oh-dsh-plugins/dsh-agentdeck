import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import test from 'node:test';

// The existing native React element-recorder pattern proves visible content, not browser layout.
const source = (await readFile(new URL('../lib/client.js', import.meta.url), 'utf8'))
  .replace('createController, definitionText,', 'ResultFacts, createController, definitionText,');
const React = { Fragment: 'fragment', createElement(type, props, ...children) {
  return typeof type === 'function' ? type({ ...props, children }) : { type, props: props || {}, children: children.flat(Infinity).filter(value => value !== null && value !== false && value !== undefined) };
} };
let registration;
vm.runInNewContext(source, { window: { __ModuleLoader__: { load(value) { registration = value; } } }, AbortController, TextEncoder, setTimeout, clearTimeout });
const plugin = registration.factory(() => React);
function content(node) { return !node || typeof node !== 'object' ? String(node ?? '') : (node.children || []).map(content).join(' '); }
function translator(language) { return key => {
  assert.ok(Object.hasOwn(plugin.dictionaries[language], key), 'Missing locale ' + language + '/' + key);
  return plugin.dictionaries[language][key];
}; }
for (const language of ['en', 'zh']) test('result facts display report claims and immutable policy in ' + language, () => {
  const t = translator(language);
  const render = result => content(plugin.ResultFacts({ result, t }));
  const legacy = render({ nativeOutcome: 'completed', report: { format: 'agentdeck-result-v1', valid: true, reason: 'valid' }, executionPolicy: { version: 1, limits: { inputTokens: 24000, outputTokens: null } } });
  for (const value of [t('nativeOutcome'), t('report.format.agentdeck-result-v1'), t('reportParsed'), t('reportSelfReportedHint'), t('policyLegacyHint'), '24000']) assert.ok(legacy.includes(value), value);
  const native = render({ report: { format: 'none', valid: false, reason: 'conflicting-status' }, executionPolicy: { version: 2, limits: null } });
  for (const value of [t('reportUnparsed'), t('report.reason.conflicting-status'), t('policyNativeHint')]) assert.ok(native.includes(value), value);
  assert.equal(native.includes(t('policyLegacyHint')), false);
  const missing = render({});
  assert.ok(missing.includes(t('policyUnknownHint')));
  assert.ok(missing.includes(t('unknown')));
});
