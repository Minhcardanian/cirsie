import {test, after} from 'node:test';
import {strict as assert} from 'node:assert';
import {copyFile, mkdir, mkdtemp, readFile, unlink, writeFile} from 'node:fs/promises';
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
  assert.equal(host.shown.uri.toString(), uri.toString());
  assert.equal(host.shown.options.selection.start.line, 10);
  await execute('zkirExplorer.graph');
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
  const watcher = host.watchers.findLast(entry => !entry.disposed && entry.pattern.pattern === 'synthetic-3.1-lint.zkir');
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

test('workspace config creation, changes and deletion refresh active, accepted and unmatched entries', async () => {
  await host.activate();
  const root = await mkdtemp(path.join(tmpdir(), 'cirsie-editor-config-'));
  const build = path.join(root, 'build');
  await mkdir(build);
  const policy = host.uri(path.join(root, '.cirsie.json'));
  const artifact = host.uri(path.join(build, 'candidate.zkir'));
  await copyFile('tests/fixtures/synthetic-3.1-lint.zkir', artifact.fsPath);
  host.folders = [{uri: host.uri(root)}];
  try {
    await execute('zkirExplorer.openFile', artifact);
    const watcher = host.watchers.findLast(entry => !entry.disposed && entry.pattern.pattern === '.cirsie.json');
    assert.equal(watcher.pattern.base.fsPath, root, 'the containing workspace supplies the config');
    const accepted = {code: 'unused_input', input: '%unused.1', reason: 'Kept for circuit compatibility'};
    const stale = {code: 'unused_result', instruction: 99, reason: 'Legacy result'};
    const fire = async (event, check) => {
      assert.ok(watcher[event].length, 'the config event has a listener');
      for (const listener of watcher[event]) listener(policy);
      const deadline = Date.now() + 15000;
      while (!check() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
      assert.ok(check());
    };
    await writeFile(policy.fsPath, JSON.stringify({ignore: [accepted, stale]}));
    await fire('created', () => host.problems.get(artifact.toString())?.length === 4);
    const lint = host.root().find(row => row.label === 'Lint');
    assert.match(lint.description, /1 accepted/);
    const entries = host.tree.getChildren(lint);
    assert.ok(entries.some(row => row.description === `Accepted · ${accepted.reason}` && row.tooltip.includes(accepted.reason)));
    assert.equal(host.problems.get(policy.toString()).length, 1);
    assert.match(host.problems.get(policy.toString())[0].message, /candidate\.zkir/);
    assert.match(host.problems.get(policy.toString())[0].message, /unused_result/);
    assert.ok(!host.problems.get(artifact.toString()).some(d => d.code === 'unused_input'));

    await writeFile(policy.fsPath, '{');
    await fire('listeners', () => host.problems.get(policy.toString())?.some(d => d.code === 'invalid_config'));
    assert.equal(host.problems.get(artifact.toString()).length, 5, 'invalid config restores every original finding');

    await unlink(policy.fsPath);
    await fire('deleted', () => !host.problems.has(policy.toString()));
    assert.equal(host.problems.get(artifact.toString()).length, 5);
    host.autoReload = false;
    host.configChanged({affectsConfiguration: key => key === 'zkirExplorer.autoReload'});
    assert.equal(watcher.disposed, true);
  } finally {
    host.folders = [];
    host.autoReload = true;
  }
});

test('a standalone candidate uses its adjacent config in the comparison and graph', async () => {
  await host.activate();
  await execute('zkirExplorer.examples');
  const root = await mkdtemp(path.join(tmpdir(), 'cirsie-candidate-config-'));
  const artifact = host.uri(path.join(root, 'candidate.zkir'));
  await copyFile('tests/fixtures/synthetic-3.1-lint.zkir', artifact.fsPath);
  const codes = ['unused_input', 'unconstrained_input', 'unconstrained_witness', 'no_effect', 'unused_result'];
  const ignore = codes.map(code => ({code, reason: 'Intentional in the review fixture'}));
  await writeFile(path.join(root, '.cirsie.json'), JSON.stringify({ignore}));
  await execute('zkirExplorer.compare', artifact);
  const exported = host.uri(path.join(root, 'report.json'));
  await execute('zkirExplorer.exportJson', exported);
  const report = JSON.parse(host.exported.get(exported.path));
  assert.equal(report.comparison.lint.newFindings.length, 5, 'version 1 retains the structural results');
  assert.deepEqual(report.comparison.lint.newActiveFindings, []);
  assert.deepEqual(report.candidate.lint.accepted.map(finding => finding.code).sort(), codes.sort());
  assert.equal(report.baseline.lint.accepted?.length ?? 0, 0);
  await execute('zkirExplorer.inspect', {side: 'candidate', index: 0});
  host.receive({type: 'ready'});
  const data = host.lastLoad();
  assert.equal(data.circuit.lint.acceptedCount, 5);
  const graph = openGraph(JSON.parse(await readFile(artifact.fsPath, 'utf8')));
  graph.window.dispatchEvent(new graph.window.MessageEvent('message', {data}));
  assert.equal(graph.get('lint-chip').textContent, '5 accepted');
  assert.equal(graph.get('lint-chip').getAttribute('aria-disabled'), 'true');
  assert.match(graph.get('lint-chip-detail').textContent, /read the reasons/);
  graph.dom.window.close();
});

test('sidebar and graph open the current approximate Compact selection, and Problems retains the artifact span', async () => {
  await host.activate();
  const root = await mkdtemp(path.join(tmpdir(), 'cirsie-source-nav-'));
  const source = host.uri(path.join(root, 'arithmetic.compact'));
  const artifact = host.uri(path.join(root, 'sumTerms.zkir'));
  const body = 'export circuit sumTerms(used: Field, unused: Field, loose: Field): Field { return used; }';
  await writeFile(source.fsPath, body);
  await copyFile('tests/fixtures/synthetic-3.1-lint.zkir', artifact.fsPath);
  host.folders = [{uri: host.uri(root)}];
  host.sourceFiles = [source];
  try {
    await execute('zkirExplorer.openFile', artifact);
    const problems = host.problems.get(artifact.toString());
    const input = problems.find(entry => entry.code === 'unused_input');
    assert.equal(input.range.start.line, 5);
    assert.equal(input.relatedInformation[0].location.uri.toString(), source.toString());
    assert.match(input.relatedInformation[0].message, /Approximate Compact source.*Matched parameter unused/);
    const lint = host.root().find(row => row.label === 'Lint');
    const treeFinding = host.tree.getChildren(lint).find(item => item.label.includes('%unused.1'));
    assert.match(treeFinding.description, /Approximate Compact source/);
    host.openDocuments.push({uri: source, getText: () => '// unsaved line before the parameter\n' + body});
    await execute(treeFinding.command.command, ...treeFinding.command.arguments);
    assert.equal(host.shown.uri.toString(), source.toString());
    assert.equal(host.shown.options.selection.start.line, 1);
    assert.equal(host.shown.options.selection.start.character, body.indexOf('unused'));
    await execute('zkirExplorer.graph');
    await host.receive({type: 'ready'});
    const shown = host.lastLoad();
    const dom = openGraph(JSON.parse(await readFile(artifact.fsPath, 'utf8')));
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {data: shown}));
    dom.get('lint-chip').click();
    const jump = dom.get('lint-list').querySelector('button');
    assert.match(jump.getAttribute('aria-label'), /approximate Compact source/i);
    jump.click();
    const action = dom.messages.at(-1);
    assert.equal(action.type, 'openFinding');
    assert.equal(action.uri, undefined);
    await host.receive(action);
    assert.equal(host.shown.options.selection.start.line, 1);
    dom.dom.window.close();
    assert.equal(host.sourceSearches.length, 1, 'one file discovery serves all findings and clicks');
    const doc = host.openDocuments.find(doc => doc.uri.toString() === source.toString());
    doc.version = 2;
    host.documentEdited({document: doc});
    const related = host.problems.get(artifact.toString())[0].relatedInformation[0];
    assert.equal(related.location.range.start.line, 1, 'unsaved edits update the native Problems link');
    assert.equal(host.sourceSearches.length, 1, 'buffer edits do not re-search the workspace');
  } finally { host.folders = []; host.sourceFiles = []; host.openDocuments.length = 0; }
});

test('equally ranked Compact matches require a choice and stale graph actions are ignored', async () => {
  await host.activate();
  const root = await mkdtemp(path.join(tmpdir(), 'cirsie-source-ties-'));
  const artifact = host.uri(path.join(root, 'sumTerms.zkir'));
  await copyFile('tests/fixtures/synthetic-3.1-lint.zkir', artifact.fsPath);
  const sources = ['a','b'].map(name => host.uri(path.join(root, name + '.compact')));
  for (const file of sources) await writeFile(file.fsPath, 'export circuit sumTerms(unused: Field): [] {}');
  host.folders = [{uri: host.uri(root)}]; host.sourceFiles = sources.slice().reverse();
  const pick = host.quickPick;
  try {
    await execute('zkirExplorer.openFile', artifact);
    await execute('zkirExplorer.graph');
    await host.receive({type:'ready'});
    const old = host.lastLoad().circuit.lint;
    assert.match(old.findings[0].sourceLabel, /Choose/);
    assert.equal(host.problems.get(artifact.toString())[0].relatedInformation.length, 2);
    host.quickPick = async choices => choices.find(item => item.label.includes('b.compact'));
    await host.receive({type:'openFinding', side:'baseline', findingIndex:0, revision:old.revision});
    assert.equal(host.shown.uri.toString(), sources[1].toString());
    await execute('zkirExplorer.openFile', artifact);
    host.shown = undefined;
    await host.receive({type:'openFinding', side:'baseline', findingIndex:0, revision:old.revision});
    assert.equal(host.shown, undefined);
  } finally { host.folders = []; host.sourceFiles = []; host.quickPick = pick; }
});

test('Remote workspace navigation retains the URI authority, scopes matches and bounds discovery', async () => {
  await host.activate();
  const root = await mkdtemp(path.join(tmpdir(), 'cirsie-source-remote-'));
  const remote = (name, authority = 'ssh-remote+first') => host.uri(path.join(root, name), 'vscode-remote', authority);
  const artifact = remote('sumTerms.zkir'), source = remote('source.compact'), other = remote('source.compact', 'ssh-remote+second');
  await copyFile('tests/fixtures/synthetic-3.1-lint.zkir', artifact.fsPath);
  await writeFile(source.fsPath, 'export circuit sumTerms(unused: Field): [] {}');
  host.folders = [{uri: remote('', 'ssh-remote+second')}, {uri: remote('')}];
  host.sourceFiles = [other, source];
  try {
    await execute('zkirExplorer.openFile', artifact);
    const input = () => host.problems.get(artifact.toString())[0];
    assert.equal(host.sourceSearches[0].base.uri.authority, 'ssh-remote+first');
    assert.deepEqual(input().relatedInformation.map(info => info.location.uri.toString()), [source.toString()]);
    await execute('zkirExplorer.openFinding', {side: 'baseline', findingIndex: 0});
    assert.equal(host.shown.uri.toString(), source.toString());
    const treeEntries = () => host.tree.getChildren(host.root().find(row => row.label === 'Lint'));
    assert.ok(treeEntries().some(row => row.description.includes('circuit declaration only')));
    host.sourceFiles = Array.from({length: 41}, (_, i) => remote(i + '.compact'));
    await execute('zkirExplorer.openFile', artifact);
    assert.equal(input().relatedInformation, undefined);
    await execute('zkirExplorer.openFinding', {side: 'baseline', findingIndex: 0});
    assert.equal(host.shown.uri.toString(), artifact.toString());
    assert.deepEqual(host.shown.options.selection, input().range);
    assert.match(host.status, /exceeds 40 Compact files/);
  } finally { host.folders = []; host.sourceFiles = []; }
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
  const entries = [...get('lint-list').querySelectorAll('.finding-message')].map(entry => entry.textContent);
  assert.deepEqual(entries, ['Input %b is never read. Check whether the circuit should use it.',
    'The result of #1 add is never read.']);
  const buttons = [...get('lint-list').querySelectorAll('button')];
  assert.equal(buttons[0].textContent, 'Show finding in ZKIR');
  buttons.find(button => button.textContent === 'Show instruction #1').click();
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
