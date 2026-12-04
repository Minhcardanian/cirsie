import {test, after} from 'node:test';
import {strict as assert} from 'node:assert';
import {copyFile, mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createHost} from './support/vscode-host.mjs';
import {openGraph} from './support/graph-dom.mjs';

const host = createHost();
after(() => host.restore());
const {execute} = host;
const directory = await mkdtemp(path.join(tmpdir(), 'cirsie-editor-'));
const fixture = async name => {
  const file = path.join(directory, name);
  await copyFile(path.join('tests/fixtures', name), file);
  return host.uri(file);
};

// A read-only TextDocument over a file, enough for hover and definition lookups.
async function documentFor(uri) {
  const lines = (await readFile(uri.fsPath, 'utf8')).split('\n');
  return {
    uri, isDirty: false,
    getText: range => lines[range.start.line].slice(range.start.character, range.end.character),
    getWordRangeAtPosition(position, pattern) {
      const line = lines[position.line];
      for (const match of line.matchAll(new RegExp(pattern.source, 'g'))) {
        if (position.character >= match.index && position.character <= match.index + match[0].length) {
          return {start: {line: position.line, character: match.index}, end: {line: position.line, character: match.index + match[0].length}};
        }
      }
    },
  };
}
const positionOf = async (uri, text, occurrence = 0) => {
  const lines = (await readFile(uri.fsPath, 'utf8')).split('\n');
  let seen = 0;
  for (let line = 0; line < lines.length; line++) {
    let from = 0, at;
    while ((at = lines[line].indexOf(text, from)) >= 0) {
      if (seen++ === occurrence) return {line, character: at + 1};
      from = at + 1;
    }
  }
  throw Error(`${text} not found`);
};

test('lint findings appear in the Problems panel on the instruction or input they name', async () => {
  await host.activate();
  const uri = await fixture('synthetic-3.1-lint.zkir');
  await execute('zkirExplorer.openFile', uri);
  const problems = host.problems.get(uri.toString());
  assert.deepEqual(problems.map(problem => [problem.code, problem.severity, problem.range.start.line]), [
    ['unused_input', 1, 5], ['unconstrained_input', 1, 6], ['unconstrained_witness', 1, 10],
    ['no_effect', 2, 12], ['unused_result', 2, 13],
  ]);
  assert.ok(problems.every(problem => problem.source === 'Cirsie'));

  const lint = host.root().find(row => row.label === 'Lint');
  assert.equal(lint.description, '3 warnings · 2 notes');
  const rows = host.tree.getChildren(lint);
  assert.equal(rows.length, 5);
  const witness = rows.find(row => row.tooltip === 'unconstrained_witness');
  await execute(witness.command.command, ...witness.command.arguments);
  host.receive({type: 'ready'});
  const shown = host.lastLoad();
  assert.equal(shown.selected, 0);
  assert.equal(shown.circuit.lint.counts.warning, 3);
  assert.equal(shown.circuit.instructions[0].findings[0].code, 'unconstrained_witness');
});

test('bundled examples stay out of the Problems panel and a clean circuit reports no findings', async () => {
  await host.activate();
  await execute('zkirExplorer.complexExample');
  assert.equal(host.problems.size, 0);
  assert.equal(host.root().find(row => row.label === 'Lint').description, 'No findings');
});

test('hover names the producer and readers, and go to definition jumps to it', async () => {
  await host.activate();
  const uri = await fixture('synthetic-3.1-lint.zkir');
  await execute('zkirExplorer.openFile', uri);
  const document = await documentFor(uri);

  const hover = host.hoverProvider.provideHover(document, await positionOf(uri, '%dead.5', 1));
  assert.match(hover.contents.value, /\*\*%dead\.5\*\* · defined by \[#2 add\]\(command:zkirExplorer\.inspect\?/);
  assert.match(hover.contents.value, /Read by \[#3 mul\]/);
  assert.match(hover.contents.value, /\$\(warning\) #2 add feeds 1 instruction, but none of them reach/);
  assert.deepEqual(hover.contents.isTrusted, {enabledCommands: ['zkirExplorer.inspect']});

  const input = host.hoverProvider.provideHover(document, await positionOf(uri, '%unused.1'));
  assert.match(input.contents.value, /circuit input 1 · `Scalar<BLS12-381>`/);
  assert.match(input.contents.value, /Not read by any instruction/);

  const target = host.definitionProvider.provideDefinition(document, await positionOf(uri, '%sq.4', 1));
  assert.equal(target.range.start.line, 11);
  const inputTarget = host.definitionProvider.provideDefinition(document, await positionOf(uri, '%used.0', 1));
  assert.equal(inputTarget.range.start.line, 4);

  assert.equal(host.hoverProvider.provideHover({...document, isDirty: true}, await positionOf(uri, '%sq.4', 1)), undefined);
  const other = {...document, uri: host.uri('/elsewhere.zkir')};
  assert.equal(host.hoverProvider.provideHover(other, await positionOf(uri, '%sq.4', 1)), undefined);
});

test('changing a watched artifact on disk reloads it quietly', async () => {
  await host.activate();
  const uri = await fixture('synthetic-3.1-lint.zkir');
  await execute('zkirExplorer.openFile', uri);
  const watcher = host.watchers.findLast(entry => !entry.disposed);
  assert.equal(watcher.pattern.pattern, 'synthetic-3.1-lint.zkir');
  assert.equal(watcher.pattern.base.fsPath, directory);

  const fixed = JSON.parse(await readFile(uri.fsPath, 'utf8'));
  fixed.inputs.splice(1, 2);
  fixed.instructions = [fixed.instructions[1], fixed.instructions[4]];
  await writeFile(uri.fsPath, JSON.stringify(fixed));
  const infos = host.infos.length;
  for (const listener of watcher.listeners) listener();
  const deadline = Date.now() + 15000;
  while (host.problems.get(uri.toString())?.length !== 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(host.root().find(row => row.label === 'Lint').description, 'No findings');
  assert.deepEqual(host.problems.get(uri.toString()), []);
  assert.equal(host.infos.length, infos, 'an automatic reload shows no message');
});

test('the graph shows a lint summary, marks rows and filters to findings', () => {
  const circuit = JSON.parse(JSON.stringify({version: {major: 3, minor: 1}, do_communications_commitment: false,
    inputs: [{name: '%a', type: 'Scalar<BLS12-381>'}, {name: '%b', type: 'Scalar<BLS12-381>'}], outputs: [],
    instructions: [{op: 'mul', output: '%sq', a: '%a', b: '%a'}, {op: 'add', output: '%dead', a: '%sq', b: '0x01'},
      {op: 'constrain_bits', val: '%sq', bits: 8}]}));
  const {get, type, window, dom} = openGraph(circuit);
  const chip = get('lint-chip');
  assert.equal(chip.hidden, false);
  assert.equal(chip.textContent, '1 lint warning · 1 note');
  assert.equal(chip.dataset.state, 'warning');
  assert.equal(get('lint-panel').hidden, true);
  chip.click();
  assert.equal(get('lint-panel').hidden, false);
  assert.equal(chip.getAttribute('aria-expanded'), 'true');
  assert.equal(window.document.activeElement, get('lint-panel-title'));
  const entries = [...get('lint-list').querySelectorAll('li')].map(entry => entry.textContent);
  assert.deepEqual(entries, ['WarningInput %b is never read. Check whether the circuit should use it.',
    'NoteThe result of #1 add is never read.']);
  get('lint-list').querySelector('button').click();
  assert.equal(get('lint-panel').hidden, true);
  assert.match(get('heading').textContent, /#1\s/);
  assert.equal(get('lint-note').hidden, false);
  assert.match(get('lint-note').textContent, /Lint note The result of #1 add is never read\./);

  const marked = get('list').querySelector('[data-index="1"]');
  assert.match(marked.getAttribute('aria-label'), /, lint note$/);
  assert.equal(get('lint-option').hidden, false);
  type('status-filter', 'lint');
  assert.deepEqual([...get('list').querySelectorAll('button')].map(button => button.dataset.index), ['1']);
  dom.window.close();
});

test('the graph says when lint is clear or could not run', () => {
  const clean = openGraph({version: {major: 3, minor: 1}, do_communications_commitment: false,
    inputs: [{name: '%a', type: 'Scalar<BLS12-381>'}], outputs: [], instructions: [{op: 'constrain_bits', val: '%a', bits: 8}]});
  assert.equal(clean.get('lint-chip').textContent, 'Lint clear');
  assert.equal(clean.get('lint-chip').getAttribute('aria-disabled'), 'true');
  assert.equal(clean.get('lint-chip').disabled, false, 'a clear chip stays focusable');
  clean.get('lint-chip').click();
  assert.equal(clean.get('lint-panel').hidden, true);
  assert.equal(clean.get('lint-chip-detail').textContent, 'Every value reaches a constraint, assertion, impact or output.');
  assert.equal(clean.get('lint-option').hidden, true);
  assert.equal(clean.get('lint-note').hidden, true);
  clean.dom.window.close();
  const partial = openGraph({version: {major: 3, minor: 1}, do_communications_commitment: false,
    inputs: [], outputs: [], instructions: [{op: 'mystery_op'}]});
  assert.equal(partial.get('lint-chip').textContent, 'Lint not run');
  assert.equal(partial.get('lint-chip').dataset.state, 'skipped');
  partial.dom.window.close();
});
