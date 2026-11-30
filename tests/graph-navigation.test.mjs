import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {openGraph as open} from './support/graph-dom.mjs';

// 225 instructions: #0 feeds 60 consumers (#1-#60), the rest are fillers and one unknown opcode (#100).
function bigCircuit() {
  const instructions = [{op: 'add', a: '%x', b: '0x01', output: '%base'}];
  for (let i = 1; i <= 60; i++) instructions.push({op: 'add', a: '%base', b: '0x01', output: `%c${i}`});
  for (let i = 61; i < 225; i++) {
    instructions.push(i === 100 ? {op: 'mystery_op'} : {op: i % 2 ? 'mul' : 'neg', ...(i % 2 ? {a: '%x', b: '%x'} : {a: '%x'}), output: `%f${i}`});
  }
  return {version: {major: 3, minor: 1}, do_communications_commitment: false,
    inputs: [{name: '%x', type: 'Scalar<BLS12-381>'}], outputs: [], instructions};
}

test('a keyboard-only user reaches #224 of 225 and the second page shows it as current', () => {
  const {get, press, type, window, dom} = open(bigCircuit());
  assert.equal(get('list').querySelectorAll('button').length, 200);
  assert.equal(get('pager').hidden, false);
  assert.equal(get('page-status').textContent, '1–200 of 225');
  assert.equal(get('list-count').textContent, '225');
  type('jump', '#224');
  press('jump', 'Enter');
  assert.match(get('heading').textContent, /#224\s/);
  assert.equal(get('page-status').textContent, '201–225 of 225');
  assert.equal(get('list').querySelector('[aria-current="true"]').dataset.index, '224');
  assert.equal(window.document.activeElement, get('heading'));
  assert.equal(get('counter').textContent, '225 / 225');
  assert.equal(get('next').disabled, true);
  dom.window.close();
});

test('jump rejects out-of-range and malformed input without moving', () => {
  const {get, press, type, dom} = open(bigCircuit(), 5);
  type('jump', '225');
  press('jump', 'Enter');
  assert.match(get('jump-status').textContent, /No instruction #225\. Valid range is 0–224/);
  type('jump', 'abc');
  get('jump-go').click();
  assert.match(get('jump-status').textContent, /Enter an instruction number/);
  assert.match(get('heading').textContent, /#5\s/);
  dom.window.close();
});

test('consumers beyond the first 40 are reachable and followable', () => {
  const {get, window, dom} = open(bigCircuit(), 0);
  const consumers = () => [...window.document.querySelectorAll('.lane[data-side="out"] button.node')];
  assert.equal(consumers().length, 40);
  assert.match(window.document.querySelector('.lane[data-side="out"] .lane-more').textContent, /Showing 40 of 60/);
  assert.equal(get('lanes').querySelector('.lane[data-side="out"] .lane-count').textContent, '60');
  window.document.querySelector('.lane[data-side="out"] .show-more').click();
  assert.equal(consumers().length, 60);
  assert.equal(window.document.querySelector('.lane[data-side="out"] .show-more'), null);
  const late = consumers().find(button => button.textContent.startsWith('#55 '));
  assert.ok(late, 'consumer #55 was beyond the first 40');
  late.click();
  assert.match(get('heading').textContent, /#55\s/);
  assert.equal(window.document.activeElement, get('heading'));
  dom.window.close();
});

test('lane limits reset when a different instruction is selected', () => {
  const {get, window, dom} = open(bigCircuit(), 0);
  window.document.querySelector('.lane[data-side="out"] .show-more').click();
  get('next').click();
  get('previous').click();
  assert.equal(window.document.querySelectorAll('.lane[data-side="out"] button.node').length, 40);
  dom.window.close();
});

test('opcode and decode-status filters, with match navigation', () => {
  const {get, type, dom} = open(bigCircuit(), 0);
  type('opcode-filter', 'neg');
  assert.equal(get('list-count').textContent, '81 / 225');
  assert.equal(get('list').querySelectorAll('button').length, 81);
  type('opcode-filter', '');
  type('status-filter', 'partial');
  assert.equal(get('list-count').textContent, '1 / 225');
  assert.equal(get('list').querySelector('button').dataset.index, '100');
  type('status-filter', 'decoded');
  assert.equal(get('list-count').textContent, '224 / 225');
  type('status-filter', '');
  type('opcode-filter', 'mul');
  const mulFirst = Number(get('list').querySelector('button').dataset.index);
  assert.equal(mulFirst, 61);
  get('next-match').click();
  assert.match(get('heading').textContent, /#61\s/, 'first match after #0');
  assert.equal(get('previous-match').disabled, true, 'no earlier match');
  get('next-match').click();
  assert.match(get('heading').textContent, /#63\s/, 'skips non-matching rows');
  assert.equal(get('previous-match').disabled, false);
  get('previous-match').click();
  assert.match(get('heading').textContent, /#61\s/);
  dom.window.close();
});

test('a selection hidden by filters shows a notice that can reveal it', () => {
  const {get, type, press, window, dom} = open(bigCircuit(), 0);
  type('opcode-filter', 'neg');
  assert.equal(get('filter-notice').hidden, false);
  assert.match(get('filter-notice-text').textContent, /#0 is hidden/);
  assert.equal(get('list').querySelector('[aria-current="true"]'), null);
  get('reveal').click();
  assert.equal(get('filter-notice').hidden, true);
  assert.equal(get('opcode-filter').value, '');
  assert.equal(get('list').querySelector('[aria-current="true"]').dataset.index, '0');
  type('opcode-filter', 'neg');
  type('jump', '3');
  press('jump', 'Enter');
  assert.equal(get('filter-notice').hidden, false, 'jumping to a filtered-out row keeps filters and says so');
  dom.window.close();
});

test('#N in search is an exact index match, zero matches is explained', () => {
  const {get, type, dom} = open(bigCircuit(), 0);
  type('search', '#22');
  assert.equal(get('list').querySelectorAll('button').length, 1);
  assert.equal(get('list').querySelector('button').dataset.index, '22');
  type('search', 'no-such-text');
  assert.equal(get('list-count').textContent, '0 / 225');
  assert.match(get('list').textContent, /No matching instructions/);
  assert.equal(get('pager').hidden, true);
  dom.window.close();
});

test('pages are reachable with the pager and boundaries disable the buttons', () => {
  const {get, dom} = open(bigCircuit(), 0);
  assert.equal(get('page-prev').disabled, true);
  get('page-next').click();
  assert.equal(get('page-status').textContent, '201–225 of 225');
  assert.equal(get('page-next').disabled, true);
  assert.equal(get('list').querySelectorAll('button').length, 25);
  get('page-prev').click();
  assert.equal(get('page-status').textContent, '1–200 of 225');
  dom.window.close();
});

test('the partial-decode selection is labelled and the empty circuit is safe', () => {
  const {get, dom} = open(bigCircuit(), 100);
  assert.match(get('warning').textContent, /Selected instruction has incomplete decoding/);
  assert.match(get('list').querySelector('[aria-current="true"]').getAttribute('aria-label'), /partial decode/);
  dom.window.close();
  const empty = open({version: {major: 3, minor: 1}, do_communications_commitment: false, inputs: [], outputs: [], instructions: []});
  assert.equal(empty.get('pager').hidden, true);
  empty.get('jump-go').click();
  assert.match(empty.get('jump-status').textContent, /No instructions/);
  assert.equal(empty.get('previous-match').disabled, true);
  empty.dom.window.close();
});

test('narrow lanes stack on one rail without connector curves and the wide layout keeps them', () => {
  const {get, window, dom} = open(bigCircuit(), 0);
  assert.equal(get('lanes').classList.contains('stacked'), false);
  assert.ok(window.document.querySelectorAll('svg .connection').length > 0);
  assert.equal(get('to-details').hidden, true);
  Object.defineProperty(get('lanes'), 'clientWidth', {configurable: true, value: 300});
  window.dispatchEvent(new window.Event('resize'));
  assert.equal(get('lanes').classList.contains('stacked'), true);
  assert.equal(window.document.querySelectorAll('svg .connection').length, 0);
  assert.equal(get('to-details').hidden, false);
  get('to-details').click();
  assert.equal(window.document.activeElement, get('details-heading'));
  const labels = [...window.document.querySelectorAll('.lane-heading')].map(node => node.textContent.replace(/\d+$/, ''));
  assert.deepEqual(labels, ['Reads from', 'Selected', 'Read by']);
  dom.window.close();
});

test('operands beyond 40 can be shown in full', () => {
  const inputs = Array.from({length: 60}, (_, i) => '%x' + i);
  const circuit = {version: {major: 3, minor: 1}, do_communications_commitment: false,
    inputs: inputs.map(name => ({name, type: 'Scalar<BLS12-381>'})), outputs: [],
    instructions: [{op: 'transient_hash', inputs, output: '%h'}]};
  const {get, window, dom} = open(circuit, 0);
  assert.equal(get('operands').querySelectorAll('tbody tr').length, 40);
  assert.match(get('operands').textContent, /Showing 40 of 60 operands/);
  get('operands').querySelector('.show-more').click();
  assert.equal(get('operands').querySelectorAll('tbody tr').length, 60);
  dom.window.close();
});
