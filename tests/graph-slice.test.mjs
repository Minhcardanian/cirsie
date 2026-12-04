import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {readFileSync} from 'node:fs';
import {openGraph} from './support/graph-dom.mjs';

const branching = JSON.parse(readFileSync('public/examples/branching.zkir', 'utf8'));
const nodes = window => [...window.document.querySelectorAll('#slice-body .slice-node')].map(node => node.firstChild.textContent);
const levels = window => [...window.document.querySelectorAll('#slice-body h4')].map(heading => heading.textContent);

test('one hop stays the default and slices are opt-in', () => {
  const {get, dom} = openGraph(branching, 3);
  assert.equal(get('trace-mode').value, 'hop');
  assert.equal(get('slice').hidden, true);
  assert.equal(get('trace-board').hidden, false);
  assert.equal(get('depth-control').hidden, true);
  dom.window.close();
});

test('backward slice reaches producers, then circuit inputs, each once', () => {
  const {get, type, window, dom} = openGraph(branching, 3);
  type('trace-mode', 'backward');
  assert.equal(get('trace-board').hidden, true);
  assert.equal(get('slice').hidden, false);
  assert.match(get('slice-title').textContent, /Backward slice from #3\s+add/);
  assert.deepEqual(levels(window), ['Depth 1 · 2', 'Depth 2 · 4']);
  assert.deepEqual(nodes(window), ['#1  mul', '#2  mul', 'Circuit input %a.0', 'Circuit input %b.1',
    'Circuit input %c.2', 'Circuit input %d.3']);
  assert.match(get('slice-summary').textContent, /^6 nodes within depth 2\.$/);
  dom.window.close();
});

test('forward slice keeps shared nodes once with every link and reports what lies beyond the depth', () => {
  const {get, type, window, dom} = openGraph(branching, 3);
  type('trace-mode', 'forward');
  type('trace-depth', '1');
  assert.deepEqual(nodes(window), ['#4  mul', '#6  mul', '#10  mul']);
  const repeated = [...window.document.querySelectorAll('#slice-body .slice-node')].find(node => node.textContent.startsWith('#10'));
  assert.deepEqual([...repeated.querySelectorAll('small')].map(small => small.textContent),
    ['reads #3  add · a · %shared.7', 'reads #3  add · b · %shared.7']);
  assert.match(get('slice-summary').textContent, /3 nodes continue beyond depth 1/);
  type('trace-depth', '5');
  assert.deepEqual(levels(window), ['Depth 1 · 3', 'Depth 2 · 3', 'Depth 3 · 4', 'Depth 4 · 2']);
  const shared = [...window.document.querySelectorAll('#slice-body .slice-node')].find(node => node.textContent.startsWith('#8 '));
  assert.equal(shared.querySelectorAll('small').length, 2, '#8 reads both #5 and #7, shown once');
  assert.match(get('slice-summary').textContent, /^12 nodes within depth 5\.$/);
  dom.window.close();
});

test('inspecting a slice node keeps the slice and offers a way back', () => {
  const {get, type, window, dom} = openGraph(branching, 3);
  type('trace-mode', 'forward');
  const target = [...window.document.querySelectorAll('#slice-body button.slice-node')].find(node => node.textContent.startsWith('#5 '));
  target.click();
  assert.match(get('heading').textContent, /#5\s+add/);
  assert.match(get('slice-title').textContent, /from #3/, 'the slice root stays put');
  assert.equal(window.document.querySelector('#slice-body [aria-current="true"]').firstChild.textContent, '#5  add');
  assert.equal(get('slice-back').hidden, false);
  assert.equal(get('slice-back').textContent, 'Back to #3');
  get('slice-recenter').click();
  assert.match(get('slice-title').textContent, /from #5/);
  assert.equal(get('slice-back').hidden, true);
  type('trace-mode', 'hop');
  assert.equal(get('slice').hidden, true);
  assert.equal(get('trace-board').hidden, false);
  dom.window.close();
});

test('reloading a shorter artifact keeps the forward slice on an existing instruction', () => {
  const {get, type, window, dom} = openGraph(branching, 3);
  type('trace-mode', 'forward');
  window.dispatchEvent(new window.MessageEvent('message', {data: {type: 'load', name: 'short.zkir', selected: 3,
    circuit: {instructions: [{raw: {op: 'assert'}, operands: [], definitions: [], decoded: true}],
      edges: [], status: 'complete', warningCount: 0, version: '3.1'}}}));
  assert.match(get('slice-title').textContent, /Forward slice from #0\s+assert/);
  dom.window.close();
});

test('the node budget truncates large slices and says so', () => {
  const instructions = [{op: 'add', a: '%x', b: '0x01', output: '%root'}];
  for (let i = 1; i <= 250; i++) instructions.push({op: 'add', a: '%root', b: '0x01', output: `%c${i}`});
  const circuit = {version: {major: 3, minor: 1}, do_communications_commitment: false,
    inputs: [{name: '%x', type: 'Scalar<BLS12-381>'}], outputs: [], instructions};
  const {get, type, window, dom} = openGraph(circuit, 0);
  type('trace-mode', 'forward');
  assert.equal(window.document.querySelectorAll('#slice-body .slice-node').length, 200);
  assert.match(get('slice-summary').textContent, /At least 50 more not shown: the slice is limited to 200 nodes/);
  dom.window.close();
});

test('a partial decode is labelled on the slice and its nodes', () => {
  const circuit = {version: {major: 3, minor: 1}, do_communications_commitment: false,
    inputs: [{name: '%x', type: 'Scalar<BLS12-381>'}], outputs: [],
    instructions: [{op: 'add', a: '%x', b: '0x01', output: '%a'}, {op: 'mystery'}, {op: 'neg', a: '%a', output: '%n', extra: 1}]};
  const {get, type, window, dom} = openGraph(circuit, 0);
  type('trace-mode', 'forward');
  assert.match(get('slice-summary').textContent, /Partial decode: the slice can be missing dependencies/);
  assert.match(nodes(window)[0], /#2\s+neg · partial decode/);
  dom.window.close();
});

test('explaining a lint finding marks the actual last reader or reports an unused root input', () => {
  const circuit = {version: {major: 3, minor: 1}, do_communications_commitment: false, outputs: [],
    inputs: [{name: '%x', type: 'Scalar<BLS12-381>'}, {name: '%reserved', type: 'Scalar<BLS12-381>'}],
    instructions: [{op: 'neg', a: '%x', output: '%a'}, {op: 'neg', a: '%a', output: '%b'}]};
  const {get, dom, window} = openGraph(circuit);
  const explain = subject => {
    get('lint-chip').click();
    const item = [...get('lint-list').querySelectorAll('li')].find(li => li.querySelector('.finding-message').textContent.includes(subject));
    [...item.querySelectorAll('button')].find(button => button.textContent === 'Explain finding').click();
    assert.equal(window.document.activeElement, get('slice-title'));
  };
  explain('Input %x ');
  assert.match(get('slice-title').textContent, /%x/);
  assert.equal(get('slice-body').querySelectorAll('.finding-path').length, 2);
  assert.match(get('slice-body').querySelector('.dead-end').textContent, /#1.*no readers/);
  explain('Input %reserved ');
  assert.match(get('slice-summary').textContent, /has no reader.*stops here/);
  assert.equal(get('slice-body').children.length, 0);
  window.dispatchEvent(new window.MessageEvent('message', {data: {type: 'select', selected: 1}}));
  assert.equal(get('slice').hidden, true);
  assert.equal(get('trace-board').hidden, false);
  assert.match(get('heading').textContent, /#1/);
  dom.window.close();
});
