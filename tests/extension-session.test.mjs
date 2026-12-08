// The extension's state changes and labels are plain functions, so they are tested without a VS Code host.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const {initialState, update, changeInfo, describeChange} = require('../extension/session.cjs');
const {reportTargets} = require('../extension/editor.cjs');

test('a new baseline clears the comparison and says why', () => {
  const compared = update(update(initialState, {type: 'baselineLoaded', baseline: {id: 'a'}}), {type: 'candidateLoaded', candidate: {id: 'b'}});
  assert.equal(compared.candidate.generation, 1);
  const replaced = update(compared, {type: 'baselineLoaded', baseline: {id: 'c'}});
  assert.equal(replaced.candidate, undefined);
  assert.equal(replaced.notice, 'Comparison cleared because the baseline was replaced.');
  assert.equal(update(compared, {type: 'baselineLoaded', baseline: {id: 'c'}, reload: true}).notice,
    'Comparison cleared because the baseline was reloaded.');
  // Report documents are keyed by generation, so a later comparison must never reuse one.
  assert.equal(update(replaced, {type: 'candidateLoaded', candidate: {}}).generation, 2);
  assert.equal(compared.notice, '');
  assert.throws(() => update(initialState, {type: 'unknown'}), /Unknown event/);
});

test('changes are described the same way in the tree, the quick pick and the graph', () => {
  const rows = opcodes => ({instructions: opcodes.map((opcode, index) => ({index, opcode}))});
  const baseline = rows(['add', 'mul']), candidate = rows(['add', 'sub']);
  assert.deepEqual(describeChange({beforeIndex: null, afterIndex: 1}, baseline, candidate),
    {label: '+ #1 sub', description: 'added in candidate', target: {side: 'candidate', index: 1}});
  assert.equal(describeChange({beforeIndex: 1, afterIndex: null}, baseline, candidate).label, '− #1 mul');
  assert.equal(describeChange({beforeIndex: 1, afterIndex: 1}, baseline, candidate).positional, true);
  const comparison = {changes: [{beforeIndex: 1, afterIndex: 1}, {beforeIndex: null, afterIndex: 2}]};
  assert.deepEqual([...changeInfo(comparison, 'candidate')], [[1, {change: 'changed', counterpart: 1}], [2, {change: 'added'}]]);
});

test('report links cover each instruction a change heading names', () => {
  assert.deepEqual(reportTargets('### Baseline #3 · Candidate #4').map(({side, index}) => [side, index]), [['baseline', 3], ['candidate', 4]]);
  assert.deepEqual(reportTargets('- Baseline #3 is mentioned in prose'), []);
});
