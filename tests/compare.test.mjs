import {test} from 'node:test';import {strict as assert} from 'node:assert';import {compareInstructions} from '../src/compare.js';
test('insertion leaves later identical instructions aligned',()=>{const a=[{op:'add'},{op:'assert'}],b=[{op:'mul'},...a];const result=compareInstructions(a,b);assert.equal(result.method,'sequence');assert.deepEqual(result.changes,[{beforeIndex:null,afterIndex:0}]);});
test('reports removal and handles large circuits with bounded memory',()=>{assert.deepEqual(compareInstructions([{op:'a'},{op:'b'}],[{op:'b'}]).changes,[{beforeIndex:0,afterIndex:null}]);assert.equal(compareInstructions([{op:'a'}],[{op:'b'}],1).method,'positional')});

test('matches object values independent of field order and preserves array order', () => {
  const before = [{op: 'add', meta: {a: 1, b: 2}}, {op: 'list', operands: ['%a', '%b']}];
  const after = [{meta: {b: 2, a: 1}, op: 'add'}, {op: 'list', operands: ['%b', '%a']}];
  assert.deepEqual(compareInstructions(before, after).matches, [{beforeIndex: 0, afterIndex: 0}]);
  const fallback = compareInstructions(before, after, 1);
  assert.equal(fallback.fallback, true);
  assert.deepEqual(fallback.changes, [{beforeIndex: 1, afterIndex: 1}]);
});

const unique = (count, offset = 0) => Array.from({length: count}, (_, i) => ({op: 'add', a: '%x', b: '0x' + (i + offset).toString(16)}));

test('a front insertion into 1,500 instructions is one addition, not 1,500 differences', () => {
  const before = unique(1500), after = [{op: 'mul'}, ...before];
  const result = compareInstructions(before, after);
  assert.equal(result.fallback, false);
  assert.equal(result.approximate, false);
  assert.equal(result.matches.length, 1500);
  assert.deepEqual(result.changes, [{beforeIndex: null, afterIndex: 0}]);
});

test('scattered edits in large artifacts align exactly around unique anchors', () => {
  const before = unique(3000), after = before.slice();
  for (const index of [100, 1500, 2900]) after[index] = {op: 'neg', a: '%x', tag: index};
  const result = compareInstructions(before, after);
  assert.equal(result.method, 'anchored');
  assert.equal(result.approximate, false);
  assert.equal(result.matches.length, 2997);
  assert.deepEqual(result.changes.filter(change => change.afterIndex === null).map(change => change.beforeIndex), [100, 1500, 2900]);
  assert.deepEqual(result.changes.filter(change => change.beforeIndex === null).map(change => change.afterIndex), [100, 1500, 2900]);
});

test('large unrelated artifacts stay bounded and are marked approximate', () => {
  const started = performance.now();
  const result = compareInstructions(unique(20000), unique(20000, 1e6));
  assert.ok(performance.now() - started < 2000, 'bounded work');
  assert.equal(result.method, 'positional');
  assert.equal(result.approximate, true);
  assert.equal(result.changes.length, 20000);
});

test('repeated instructions align deterministically', () => {
  const repeated = Array.from({length: 2000}, (_, i) => ({op: i % 3 ? 'add' : 'mul'}));
  const shifted = [{op: 'neg'}, ...repeated.slice(0, 1000), {op: 'neg'}, ...repeated.slice(1000)];
  const first = compareInstructions(repeated, shifted), second = compareInstructions(repeated, shifted);
  assert.deepEqual(first, second);
  assert.equal(first.matches.length, 2000);
  assert.equal(first.changes.length, 2);
});

// Property check: every result is a valid alignment, and within the budget it is a longest one.
test('alignments are valid and optimal within the budget on random inputs', () => {
  let seed = 7;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const sequence = length => Array.from({length}, () => ({op: 'op' + Math.floor(random() * 6)}));
  const lcsLength = (a, b) => {
    const table = Array.from({length: a.length + 1}, () => new Array(b.length + 1).fill(0));
    for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) {
      table[i][j] = a[i].op === b[j].op ? 1 + table[i + 1][j + 1] : Math.max(table[i + 1][j], table[i][j + 1]);
    }
    return table[0][0];
  };
  for (let round = 0; round < 300; round++) {
    const a = sequence(Math.floor(random() * 30)), b = sequence(Math.floor(random() * 30));
    for (const budget of [2_000_000, 40]) {
      const {matches, changes, approximate} = compareInstructions(a, b, budget);
      let lastA = -1, lastB = -1;
      for (const {beforeIndex, afterIndex} of matches) {
        assert.ok(beforeIndex > lastA && afterIndex > lastB, 'matches increase on both sides');
        assert.equal(a[beforeIndex].op, b[afterIndex].op);
        lastA = beforeIndex; lastB = afterIndex;
      }
      const seenA = new Set(), seenB = new Set();
      for (const {beforeIndex, afterIndex} of [...matches, ...changes]) {
        if (beforeIndex !== null) { assert.ok(!seenA.has(beforeIndex)); seenA.add(beforeIndex); }
        if (afterIndex !== null) { assert.ok(!seenB.has(afterIndex)); seenB.add(afterIndex); }
      }
      assert.equal(seenA.size, a.length, 'every baseline instruction is accounted for');
      assert.equal(seenB.size, b.length, 'every candidate instruction is accounted for');
      if (budget === 2_000_000) {
        assert.equal(approximate, false);
        assert.equal(matches.length, lcsLength(a, b), 'exact alignment is a longest common subsequence');
      }
    }
  }
});
