import assert from 'node:assert/strict';
import test from 'node:test';
import { completeMatrix, upgradeMatrix } from '../scripts/upgrade-matrix.mjs';

test('four hosts require twelve distinct forward reopens on the same archive', () => {
  const hosts = ['0.3.0-rc.3', '0.3.0-rc.4', '0.3.0-rc.5', '0.4.0-alpha.1'];
  const [a, b, c, d] = hosts;
  const evidence = { status: 'passed', sha256: 'archive' };
  const results = hosts.map(version => ({ version, ...evidence }));
  const rows = upgradeMatrix(hosts).map(row => ({ ...row, ...evidence }));
  assert.deepEqual(rows.map(({ from, to, persistence }) => [from, to, persistence]), [
    [a,b,'jsonl'], [a,b,'sqlite'], [a,c,'jsonl'], [a,c,'sqlite'], [a,d,'jsonl'], [a,d,'sqlite'],
    [b,c,'jsonl'], [b,c,'sqlite'], [b,d,'jsonl'], [b,d,'sqlite'], [c,d,'jsonl'], [c,d,'sqlite'],
  ]);
  const accepted = (checks, runs = results) => completeMatrix(hosts, runs, checks, 'archive');
  assert.ok(accepted(rows));
  assert.ok(!accepted(rows.slice(0, 2)));
  assert.ok(!accepted(rows, results.slice(0, 2)));
  assert.ok(!accepted(rows, results.with(3, results[1])));
  for (const [i, row] of rows.entries()) {
    assert.ok(!accepted(rows.filter(other => other !== row)));
    assert.ok(!accepted(rows.with(i, rows[(i + 1) % rows.length])));
    assert.ok(!accepted(rows.with(i, { ...row, sha256: 'other' })));
    assert.ok(!accepted(rows.with(i, { ...row, status: 'unverified' })));
  }
});
