import assert from 'node:assert/strict';
import test from 'node:test';
import {assess, budgets, verdict} from './pr-budgets.mjs';

function paired(head, control = 10, base = 10) {
  return {base: {pollDue: base}, head: {pollDue: head}, control: {pollDue: control}};
}
const read = (pairs) => assess(pairs, 'pollDue', budgets.pollDue);

test('both the relative and per-call budget must be exceeded', () => {
  assert.equal(verdict(read([paired(1.5, 1, 1)])), 'pass');
  assert.equal(verdict(read([paired(102, 100, 100)])), 'pass');
});

test('requires repeated slowdowns outside same-build noise', () => {
  const slow = read([paired(14), paired(13), paired(14)]);
  const spike = read([paired(10), paired(100), paired(10)]);
  assert.equal(verdict(slow), 'repeat');
  assert.equal(verdict(slow, slow), 'regression');
  assert.equal(verdict(spike), 'pass');
  assert.equal(verdict(slow, spike), 'unconfirmed');
});

test('a persistently noisy runner cannot certify the comparison', () => {
  const noisy = read([paired(14, 13), paired(14, 7)]);
  assert.equal(verdict(noisy), 'repeat');
  assert.equal(verdict(noisy, noisy), 'inconclusive');
  const quietCandidate = read([paired(10, 13), paired(10, 7)]);
  assert.equal(verdict(quietCandidate, quietCandidate), 'inconclusive');
});

test('pairs builds before taking medians and rejects missing or invalid values', () => {
  const stats = read([paired(7, 5, 5), paired(102, 100, 100), paired(12)]);
  assert.equal(stats.delta, 2);
  assert.equal(stats.percent, 20);
  for (const invalid of [0, NaN, Infinity, undefined]) assert.throws(() => read([paired(invalid)]));
});
