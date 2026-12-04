import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {openGraph as open} from './support/graph-dom.mjs';

// 225 instructions: #0 feeds 60 consumers (#1-#60), the rest are fillers and one unknown opcode (#100).
function bigCircuit(count = 225) {
  const instructions = [{op: 'add', a: '%x', b: '0x01', output: '%base'}];
  for (let i = 1; i <= 60; i++) instructions.push({op: 'add', a: '%base', b: '0x01', output: `%c${i}`});
  for (let i = 61; i < count; i++) {
    instructions.push(i === 100 ? {op: 'mystery_op'} : {op: i % 2 ? 'mul' : 'neg', ...(i % 2 ? {a: '%x', b: '%x'} : {a: '%x'}), output: `%f${i}`});
  }
  return {version: {major: 3, minor: 1}, do_communications_commitment: false,
    inputs: [{name: '%x', type: 'Scalar<BLS12-381>'}], outputs: [], instructions};
}

// jsdom has no layout engine. Give the viewport and its CSS sizing element independent dimensions.
function resizeList({get, window}, horizontal, width, height) {
  const list = get('list');
  Object.defineProperties(list, {clientWidth: {configurable: true, value: width}, clientHeight: {configurable: true, value: height}});
  get('list-unit').getBoundingClientRect = () => ({width: 90, height: 20});
  get('list-track').style.flexDirection = horizontal ? 'row' : 'column';
  window.dispatchEvent(new window.Event('resize'));
}

test('a keyboard-only user reaches #224 of 225 and the second page shows it as current', () => {
  const graph = open(bigCircuit());
  const {get, press, type, window, dom} = graph;
  resizeList(graph, false, 180, 100);
  assert.equal(get('list').querySelectorAll('button').length, 8);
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
  assert.match(window.document.querySelector('.lane[data-side="out"] .lane-more').textContent, /Showing 1–40 of 60/);
  assert.equal(get('lanes').querySelector('.lane[data-side="out"] .lane-count').textContent, '60');
  window.document.querySelector('[aria-label="Next consumers"]').click();
  assert.equal(consumers().length, 20);
  assert.equal(window.document.querySelector('[aria-label="Next consumers"]').disabled, true);
  assert.equal(window.document.activeElement, consumers()[0]);
  const late = consumers().find(button => button.textContent.startsWith('#55 '));
  assert.ok(late, 'consumer #55 was beyond the first 40');
  late.click();
  assert.match(get('heading').textContent, /#55\s/);
  assert.equal(window.document.activeElement, get('heading'));
  dom.window.close();
});

test('lane limits reset when a different instruction is selected', () => {
  const {get, window, dom} = open(bigCircuit(), 0);
  window.document.querySelector('[aria-label="Next consumers"]').click();
  get('next').click();
  get('previous').click();
  assert.equal(window.document.querySelectorAll('.lane[data-side="out"] button.node').length, 40);
  dom.window.close();
});

test('opcode and decode-status filters, with match navigation', () => {
  const {get, type, dom} = open(bigCircuit(), 0);
  type('opcode-filter', 'neg');
  assert.equal(get('list-count').textContent, '81 / 225');
  assert.equal(get('list').querySelector('button').getAttribute('aria-setsize'), '81');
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
  const {get, window, press, dom} = open(bigCircuit(), 0);
  assert.equal(get('page-prev').disabled, true);
  get('page-next').click();
  assert.equal(get('page-status').textContent, '201–225 of 225');
  assert.equal(get('page-next').disabled, true);
  assert.equal(window.document.activeElement, get('list'));
  assert.equal(get('list').getAttribute('aria-activedescendant'), 'instruction-200');
  assert.match(get('heading').textContent, /#0\s/, 'paging browses the list without changing the inspected instruction');
  press('list', 'Enter');
  assert.match(get('heading').textContent, /#200\s/);
  get('page-prev').click();
  assert.equal(get('page-status').textContent, '1–200 of 225');
  dom.window.close();
});

test('scrolling a 4,096-row graph in either orientation mounts only the viewport and preserves keyboard focus', () => {
  const graph = open(bigCircuit(4096), 3077);
  const {get, window, dom, press} = graph;
  const list = get('list'), options = () => [...list.querySelectorAll('[role="option"]')];
  const active = () => get(list.getAttribute('aria-activedescendant'));
  list.focus();
  resizeList(graph, false, 180, 100);
  assert.equal(list.getAttribute('aria-orientation'), 'vertical');
  assert.equal(active().dataset.index, '3077', 'a restored selection survives the first measured layout');
  assert.equal(active().getAttribute('aria-selected'), 'true');
  assert.equal(active().getAttribute('aria-posinset'), '3078');
  assert.equal(active().getAttribute('aria-setsize'), '4096');
  assert.equal(list.scrollTop, 3078 * 20 - 100);
  assert.equal(options().length, 11, 'five visible rows and three overscan rows on either side');
  list.scrollTop = 2000 * 20;
  list.dispatchEvent(new window.Event('scroll'));
  assert.equal(active().dataset.index, '2000');
  assert.equal(get('instruction-3077'), null);
  assert.match(get('heading').textContent, /#3077\s/, 'scrolling leaves inspection in place');
  const overlap = get('instruction-2004');
  list.scrollTop += 20;
  list.dispatchEvent(new window.Event('scroll'));
  assert.equal(get('instruction-2004'), overlap, 'overlapping rows keep their DOM nodes');
  press('list', 'PageDown');
  assert.equal(active().dataset.index, '2006');
  assert.equal(window.document.activeElement, list);
  resizeList(graph, true, 225, 40);
  assert.equal(list.getAttribute('aria-orientation'), 'horizontal');
  assert.equal(active().dataset.index, '2006');
  assert.equal(list.scrollLeft, 2007 * 90 - 225);
  assert.ok(options().length <= 9, 'three visible columns plus overscan');
  list.scrollLeft = 3333 * 90;
  list.dispatchEvent(new window.Event('scroll'));
  assert.equal(active().dataset.index, '3333');
  press('list', 'ArrowRight');
  assert.equal(active().dataset.index, '3334');
  press('list', 'End');
  assert.equal(active().dataset.index, '4095');
  assert.equal(active().getAttribute('aria-selected'), 'true');
  press('list', 'Home');
  assert.equal(active().dataset.index, '0');
  assert.equal(window.document.activeElement, list);
  dom.window.close();
});

test('high fan-in and fan-out page independently and bound both cards and connectors on every page', () => {
  const producers = Array.from({length: 86}, (_, i) => ({op: 'neg', a: '%x', output: '%p' + i}));
  const consumers = Array.from({length: 93}, (_, i) => ({op: 'neg', a: '%hash', output: '%c' + i}));
  const circuit = {version: {major: 3, minor: 1}, do_communications_commitment: false,
    inputs: [{name: '%x', type: 'Scalar<BLS12-381>'}], outputs: [], instructions: [
      ...producers, {op: 'transient_hash', inputs: producers.map(row => row.output), output: '%hash'}, ...consumers,
    ]};
  const {get, window, dom} = open(circuit, 86);
  const board = get('lanes'), control = label => board.querySelector(`[aria-label="${label}"]`);
  const check = (incoming, outgoing) => {
    assert.equal(board.querySelectorAll('.lane[data-side="in"] .node').length, incoming);
    assert.equal(board.querySelectorAll('.lane[data-side="out"] .node').length, outgoing);
    assert.equal(board.querySelectorAll('.selected').length, 1);
    assert.equal(board.querySelectorAll('svg .connection').length, incoming + outgoing);
  };
  check(40, 40);
  control('Next producers').click();
  control('Next consumers').click();
  check(40, 40);
  control('Next consumers').click();
  check(40, 13);
  assert.match(board.querySelector('.lane[data-side="out"] .lane-more').textContent, /81–93 of 93/);
  assert.equal(control('Next consumers').disabled, true);
  control('Next producers').click();
  check(6, 13);
  assert.match(window.document.activeElement.textContent, /^#80\s/);
  control('Previous consumers').click();
  check(6, 40);
  control('Next consumers').click();
  [...board.querySelectorAll('.lane[data-side="out"] button.node')].at(-1).click();
  assert.match(get('heading').textContent, /#179\s/);
  assert.equal(window.document.activeElement, get('heading'));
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
