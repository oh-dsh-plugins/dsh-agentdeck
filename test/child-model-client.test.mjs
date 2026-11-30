import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import test from 'node:test';

const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
const React = { createElement(type, props, ...children) {
  assert.equal(typeof type, 'string');
  return { type, props: props || {}, children: children.flat(Infinity).filter(value => value != null && value !== false) };
} };
let registration;
vm.runInNewContext(source, { window: { __ModuleLoader__: { load(value) { registration = value; } } }, AbortController, TextEncoder, setTimeout, clearTimeout });
const plugin = registration.factory(name => { assert.equal(name, 'react'); return React; });
const contributions = [];
const disposers = [];
const locale = {
  register() { return () => {}; },
  getSnapshot() { return { active: 'en' }; },
  bind() { return key => plugin.dictionaries.en[key]; },
  subscribe() { return () => {}; },
};
plugin.apply({
  get(name) { assert.equal(name, 'locale'); return locale; },
  effect(callback) { disposers.push(callback()); },
  slots: {
    inject(name, callback) { disposers.push(callback()); },
    register(options, component) { contributions.push({ ...options, component }); return () => {}; },
  },
});
const seat = contributions.find(entry => entry.name === 'conversation.input.right');
assert.equal(seat.id, 'agentdeck-child-model');
assert.equal(seat.locale, 'agentdeck');
disposers.reverse().forEach(dispose => dispose?.());

const child = { subagent: { parentId: 'parent', childId: 'child' } };
function render(snapshot, projected, language = 'en') {
  const reads = [];
  const node = seat.component({
    useSession(select) { reads.push('session'); return select(snapshot); },
    useProjection(key) { reads.push(key); return projected; },
    t(key) { assert.ok(Object.hasOwn(plugin.dictionaries[language], key)); return plugin.dictionaries[language][key]; },
  });
  assert.deepEqual(reads, ['session', 'modelSelection']);
  return node;
}
function text(node) { return typeof node === 'object' ? (node?.children || []).map(text).join(' ') : String(node); }
function nodes(node) { return typeof node !== 'object' || !node ? [] : [node, ...node.children.flatMap(nodes)]; }

test('child model shows the committed request rather than a queued or main selection', () => {
  const node = render({ ...child, model: 'parent-model' }, {
    lastUsed: { provider: 'actual-provider', model: 'actual-model', reasoningEffort: 'high' },
    next: { provider: 'queued-provider', model: 'queued-model', reasoningEffort: 'low' },
  });
  assert.equal(text(node), 'actual-model high');
  assert.equal(node.props.title, 'actual-model · high');
  for (const element of nodes(node)) {
    assert.equal(element.type, 'span');
    assert.equal(element.props.role, undefined);
    assert.equal(element.props.tabIndex, undefined);
    assert.equal(element.props.disabled, undefined);
    assert.equal(element.props['aria-haspopup'], undefined);
    assert.equal(Object.keys(element.props).some(key => /^on[A-Z]/.test(key)), false);
  }
});

test('first request selection is shown before a committed request exists', () => {
  assert.equal(text(render(child, { lastUsed: null, next: { provider: 'p', model: 'first-model', reasoningEffort: 'minimal' } })), 'first-model minimal');
});

for (const language of ['en', 'zh']) test('omitted effort means provider default, not medium, in ' + language, () => {
  const node = render(child, { lastUsed: { provider: 'p', model: 'default-model' }, next: null }, language);
  assert.equal(text(node), 'default-model ' + plugin.dictionaries[language].childModelProviderDefault);
  assert.equal(text(node).includes('medium'), false);
});

test('main sessions stay untouched and missing child facts do not borrow a model', () => {
  const projected = { lastUsed: { model: 'child-model', reasoningEffort: 'high' } };
  assert.equal(render({ subagent: null }, projected), null);
  assert.equal(render(child, undefined), null);
  assert.equal(render(child, { lastUsed: null, next: null }), null);
});

test('session switching reads only the current child projection without retained display state', () => {
  assert.equal(text(render(child, { lastUsed: { model: 'child-one', reasoningEffort: 'high' } })), 'child-one high');
  assert.equal(render({ subagent: null }, { lastUsed: { model: 'main' } }), null);
  assert.equal(render(child, undefined), null);
  assert.equal(text(render(child, { lastUsed: { model: 'child-two', reasoningEffort: 'low' } })), 'child-two low');
});
