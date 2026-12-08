import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {readFileSync} from 'node:fs';
import {parse} from '../src/parser.js';
import {mountGraph} from './support/graph-dom.mjs';

test('the graph traces dependencies and switches from operands to raw JSON', () => {
  const {dom, window, messages, deliver, get} = mountGraph();
  assert.equal(messages[0].type, 'ready');
  const load = (name, selected) => {
    const {instructions, edges, decoder, diagnostics} = parse(readFileSync(`public/examples/${name}`, 'utf8'));
    deliver({type: 'load', name, selected, circuit: {instructions, edges, status: decoder.status, warningCount: diagnostics.length, version: '3.1'}});
  };
  load('baseline.zkir', 0);
  assert.match(get('heading').textContent, /#0\s+add/);
  assert.match(get('expression').textContent, /%tmp\.1 = %x\.0 \+ 0x01/);
  assert.match(get('operands').textContent, /0x01constant/);
  assert.match(get('definitions').textContent, /%tmp\.1/);
  assert.equal(window.document.querySelectorAll('svg .connection[marker-end]').length, 2);
  const target = [...window.document.querySelectorAll('.lane button')].find(button => button.textContent.includes('#2'));
  assert.ok(target);
  target.click();
  assert.match(get('heading').textContent, /#2\s+impact/);
  assert.match(get('operands').textContent, /%tmp\.1identifier/);
  assert.match(get('explanation').textContent, /public input/);
  assert.equal(window.document.querySelector('[aria-current="true"]').dataset.index, '2');

  get('show-raw').click();
  assert.equal(get('operand-view').hidden, true);
  assert.equal(get('raw-view').hidden, false);
  assert.equal(get('show-raw').getAttribute('aria-pressed'), 'true');
  assert.equal(JSON.parse(get('raw').textContent).op, 'impact');
  get('copy-raw').click();
  assert.equal(messages.at(-1).type, 'copyRaw');
  assert.equal(messages.at(-1).index, 2);
  deliver({type: 'copyResult', index: 2, ok: true});
  assert.equal(get('copy-status').textContent, 'Copied');

  get('search').value = '%tmp.1';
  get('search').dispatchEvent(new window.Event('input'));
  assert.equal(get('list-count').textContent, '2 / 4');
  load('branching.zkir', 3);
  assert.match(get('heading').textContent, /#3\s+add/);
  const consumers = [...window.document.querySelectorAll('.lane:last-child button')];
  assert.equal(consumers.length, 3);
  const repeated = consumers.find(button => button.textContent.includes('#10'));
  assert.ok(repeated);
  assert.deepEqual([...repeated.querySelectorAll('small')].map(label => label.textContent),
    ['a · %shared.7', 'b · %shared.7']);
  assert.equal(window.document.querySelectorAll('svg .connection').length, 5);
  deliver({type: 'load', name: 'empty.zkir', selected: 2,
    circuit: {instructions: [], edges: [], status: 'complete', warningCount: 0, version: '3.1'}});
  assert.match(get('heading').textContent, /No instructions/);
  assert.equal(get('lanes').children.length, 0);
  assert.equal(get('raw').textContent, '');
  assert.equal(get('next').disabled, true);
  assert.equal(get('inspector').hidden, true);
  dom.window.close();
});
