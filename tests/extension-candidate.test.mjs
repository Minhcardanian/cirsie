import {test, after} from 'node:test';
import {strict as assert} from 'node:assert';
import {mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createHost} from './support/vscode-host.mjs';

const host = createHost();
after(() => host.restore());
const {execute} = host;
const directory = await mkdtemp(path.join(tmpdir(), 'cirsie-'));
const write = async (name, value) => {
  const file = path.join(directory, name);
  await writeFile(file, typeof value === 'string' ? value : JSON.stringify(value));
  return host.uri(file);
};
const circuit = (instructions, extra = {}) => ({version: {major: 3, minor: 1}, do_communications_commitment: false,
  inputs: [{name: '%x', type: 'Scalar<BLS12-381>'}], outputs: [], instructions, ...extra});

test('the candidate mul opens from the change list, returns to baseline and exports the same pair', async () => {
  await host.activate();
  await execute('zkirExplorer.examples');
  host.receive({type: 'ready'});
  assert.equal(host.contexts.get('zkirExplorer.hasBaseline'), true);
  await execute('zkirExplorer.compare', host.example('changed.zkir'));
  assert.equal(host.contexts.get('zkirExplorer.hasCandidate'), true);
  assert.match(host.documents.at(-1).content, /Instructions: 4 → 5/);

  const candidate = host.root().find(row => row.kind === 'candidate');
  assert.match(candidate.label, /^Candidate: changed\.zkir · ZKIR 3\.1/);
  const changes = host.child(candidate, 'Changes');
  const rows = host.tree.getChildren(changes);
  const mul = rows.find(row => /^\+ #\d+ mul$/.test(row.label));
  assert.ok(mul, rows.map(row => row.label).join(', '));
  assert.equal(mul.collapsibleState, 0, 'an added instruction exposes only its candidate side');
  await execute(mul.command.command, ...mul.command.arguments);
  let shown = host.lastLoad();
  assert.equal(shown.side, 'candidate');
  assert.equal(shown.circuit.instructions[shown.selected].raw.op, 'mul');
  assert.equal(shown.circuit.instructions[shown.selected].change, 'added');
  assert.equal(shown.sides.candidate.name, 'changed.zkir');

  const mulIndex = shown.selected;
  host.receive({type: 'selected', index: mulIndex});
  host.receive({type: 'side', side: 'baseline'});
  shown = host.lastLoad();
  assert.equal(shown.side, 'baseline');
  assert.equal(shown.name, 'baseline.zkir');
  assert.equal(shown.selected, 0, 'the baseline keeps its own selection');
  host.receive({type: 'selected', index: 2});
  host.receive({type: 'side', side: 'candidate'});
  assert.equal(host.lastLoad().selected, mulIndex, 'the candidate keeps its own selection');
  host.receive({type: 'side', side: 'baseline'});
  assert.equal(host.lastLoad().selected, 2);

  const target = host.uri('/export/pair.json');
  host.saveDialog = async () => target;
  await execute('zkirExplorer.exportJson');
  const exported = JSON.parse(host.exported.get(target.path));
  assert.equal(exported.baseline.artifact.name, 'baseline.zkir');
  assert.equal(exported.candidate.artifact.name, 'changed.zkir');
});

test('a report and an export keep their pair while another comparison loads', async () => {
  await host.activate();
  await execute('zkirExplorer.examples');
  await execute('zkirExplorer.compare', host.example('changed.zkir'));
  const first = host.documents.at(-1);
  const target = host.uri('/export/first.md');
  host.saveDialog = async () => {
    await execute('zkirExplorer.compare', host.example('branching.zkir'));
    return target;
  };
  await execute('zkirExplorer.exportMarkdown');
  assert.equal(host.exported.get(target.path), first.content, 'export captured the pair selected before the dialog');
  const second = host.documents.at(-1);
  assert.notEqual(second.uri.toString(), first.uri.toString());
  assert.match(host.provider.provideTextDocumentContent(first.uri), /Instructions: 4 → 5/,
    'the earlier report document still shows its own comparison');
  assert.match(second.content, /Instructions: 4 → 22/);
});

test('removed and added rows expose one side, positional rows expose both', async () => {
  await host.activate();
  const before = await write('before.zkir', circuit([
    {op: 'add', a: '%x', b: '0x01', output: '%a'}, {op: 'neg', a: '%x', output: '%b'}]));
  const afterFile = await write('after.zkir', circuit([
    {op: 'add', a: '%x', b: '0x01', output: '%a'}, {op: 'mul', a: '%x', b: '%x', output: '%c'}]));
  await execute('zkirExplorer.openFile', before);
  await execute('zkirExplorer.compare', afterFile);
  const rows = host.tree.getChildren(host.child(host.root().find(row => row.kind === 'candidate'), 'Changes'));
  const removed = rows.find(row => row.label.startsWith('−'));
  const added = rows.find(row => row.label.startsWith('+'));
  assert.deepEqual(removed.command.arguments, [1]);
  assert.deepEqual(added.command.arguments, [{side: 'candidate', index: 1}]);

  // Two large, entirely different artifacts exceed the alignment budget and are compared by position.
  const many = offset => circuit(Array.from({length: 1500}, (_, i) =>
    ({op: 'add', a: '%x', b: '0x' + (i + offset).toString(16), output: '%o' + i})));
  await execute('zkirExplorer.openFile', await write('large-a.zkir', many(0)));
  await execute('zkirExplorer.compare', await write('large-b.zkir', many(100000)));
  const changes = host.child(host.root().find(row => row.kind === 'candidate'), 'Changes');
  const pageRows = host.tree.getChildren(changes);
  const firstPage = host.tree.getChildren(pageRows[0]);
  const positional = firstPage[0];
  assert.equal(positional.kind, 'change');
  const sides = host.tree.getChildren(positional);
  assert.deepEqual(sides.map(row => row.command.arguments[0]), [0, {side: 'candidate', index: 0}]);
});

test('candidate diagnostics are listed and navigate to the candidate side', async () => {
  await host.activate();
  await execute('zkirExplorer.examples');
  host.receive({type: 'ready'});
  const broken = await write('broken.zkir', circuit([
    {op: 'add', a: '%x', b: '0x01', output: '%a'}, {op: 'future_op'}]));
  await execute('zkirExplorer.compare', broken);
  const candidate = host.root().find(row => row.kind === 'candidate');
  const diagnostics = host.child(candidate, 'Diagnostics');
  assert.match(diagnostics.description, /1 · partial/);
  const [warning] = host.tree.getChildren(diagnostics);
  assert.match(warning.label, /Instruction 1/);
  assert.deepEqual(warning.command.arguments, [{side: 'candidate', index: 1}]);
  await execute(warning.command.command, ...warning.command.arguments);
  const shown = host.lastLoad();
  assert.equal(shown.side, 'candidate');
  assert.equal(shown.selected, 1);
  assert.equal(shown.circuit.warningCount, 1);
  assert.equal(shown.circuit.instructions[1].partial, true);
});

test('replacing the baseline clears the comparison with a visible notice', async () => {
  await host.activate();
  await execute('zkirExplorer.examples');
  await execute('zkirExplorer.compare', host.example('changed.zkir'));
  await execute('zkirExplorer.complexExample');
  assert.equal(host.contexts.get('zkirExplorer.hasCandidate'), false);
  assert.ok(!host.root().some(row => row.kind === 'candidate'));
  assert.equal(host.root().at(-1).label, 'Comparison cleared because the baseline was replaced.');
  assert.ok(host.infos.includes('Comparison cleared because the baseline was replaced.'));
});

test('the instruction limit setting refuses a larger circuit and opens it once raised', async () => {
  await host.activate();
  const branching = host.example('branching.zkir');
  host.settings.maxInstructions = 10;
  try {
    await execute('zkirExplorer.openFile', branching);
    assert.match(host.errors.at(-1), /22 instructions, above the instruction limit \(10\)\..*Raise zkirExplorer\.maxArtifactBytes and zkirExplorer\.maxInstructions/);
    host.settings.maxInstructions = 22;
    assert.equal(await execute('zkirExplorer.openFile', branching), true);
    assert.match(host.root()[0].label, /^branching\.zkir/);
  } finally {
    host.settings.maxInstructions = 20_000;
  }
});

test('a failed replacement keeps the previous baseline and comparison', async () => {
  await host.activate();
  await execute('zkirExplorer.examples');
  await execute('zkirExplorer.compare', host.example('changed.zkir'));
  await execute('zkirExplorer.openFile', await write('invalid.zkir', '{not json'));
  assert.match(host.errors.at(-1), /Could not open ZKIR: Invalid JSON/);
  assert.match(host.root()[0].label, /^baseline\.zkir/);
  assert.ok(host.root().some(row => row.kind === 'candidate'));
  assert.equal(host.contexts.get('zkirExplorer.hasCandidate'), true);
});

test('of two overlapping baseline loads, the later one wins', async () => {
  await host.activate();
  const slow = host.example('baseline.zkir');
  const release = host.hold(slow);
  const first = execute('zkirExplorer.openFile', slow);
  await execute('zkirExplorer.openFile', host.example('branching.zkir'));
  release();
  assert.equal(await first, false);
  assert.match(host.root()[0].label, /^branching\.zkir/);
});

test('a candidate that finishes after its baseline was replaced is discarded', async () => {
  await host.activate();
  await execute('zkirExplorer.examples');
  const slow = host.example('changed.zkir');
  const release = host.hold(slow);
  const pending = execute('zkirExplorer.compare', slow);
  await execute('zkirExplorer.complexExample');
  release();
  await pending;
  assert.ok(!host.root().some(row => row.kind === 'candidate'));
  assert.equal(host.documents.length, 0, 'no report opened for the discarded comparison');
  assert.deepEqual(host.errors, [], 'discarded, not failed');
});

test('reload rereads both files, and failures keep or clear state visibly', async () => {
  await host.activate();
  const base = circuit([{op: 'add', a: '%x', b: '0x01', output: '%a'}]);
  const baseFile = await write('reload-base.zkir', base);
  const candidateFile = await write('reload-candidate.zkir', circuit([...base.instructions, {op: 'neg', a: '%a', output: '%n'}]));
  await execute('zkirExplorer.openFile', baseFile);
  await execute('zkirExplorer.compare', candidateFile);
  host.receive?.({type: 'ready'});

  await write('reload-base.zkir', circuit([...base.instructions, {op: 'mul', a: '%a', b: '%a', output: '%m'}]));
  await execute('zkirExplorer.reload');
  assert.match(host.root()[0].description, /^2 instructions/);
  const candidate = host.root().find(row => row.kind === 'candidate');
  assert.ok(candidate, 'the candidate was compared again against the reloaded baseline');
  assert.ok(!host.root().some(row => row.label.startsWith('Comparison cleared')));

  await write('reload-candidate.zkir', '{broken');
  await execute('zkirExplorer.reload');
  assert.ok(!host.root().some(row => row.kind === 'candidate'));
  assert.equal(host.root().at(-1).label, 'Comparison cleared. Candidate reload-candidate.zkir could not be reloaded.');

  const lastGood = await readFile(baseFile.fsPath, 'utf8');
  await write('reload-base.zkir', '{broken');
  await execute('zkirExplorer.reload');
  assert.match(host.root()[0].description, /^2 instructions/, 'the last successful analysis stays');
  assert.equal(host.root().at(-1).label, 'Reload failed. Showing the last successful analysis.');
  await write('reload-base.zkir', lastGood);
});

test('clear candidate and switch side', async () => {
  await host.activate();
  await execute('zkirExplorer.examples');
  host.receive({type: 'ready'});
  await execute('zkirExplorer.switchSide');
  assert.match(host.infos.at(-1), /Open a candidate first/);
  await execute('zkirExplorer.compare', host.example('changed.zkir'));
  await execute('zkirExplorer.switchSide');
  assert.equal(host.lastLoad().side, 'candidate');
  await execute('zkirExplorer.switchSide');
  assert.equal(host.lastLoad().side, 'baseline');
  await execute('zkirExplorer.switchSide');
  await execute('zkirExplorer.clearCandidate');
  assert.equal(host.lastLoad().side, 'baseline', 'the graph falls back to the baseline');
  assert.equal(host.lastLoad().sides.candidate, undefined);
  assert.equal(host.contexts.get('zkirExplorer.hasCandidate'), false);
  assert.ok(!host.root().some(row => row.label.startsWith('Comparison cleared')));
});

test('browse changes offers a picker and opens the chosen side', async () => {
  await host.activate();
  await execute('zkirExplorer.examples');
  host.receive({type: 'ready'});
  await execute('zkirExplorer.compare', host.example('changed.zkir'));
  let offered;
  host.quickPick = async items => { offered = items; return items.find(item => item.label.includes('mul')); };
  await execute('zkirExplorer.inspectChange');
  assert.ok(offered.length >= 1);
  assert.equal(host.lastLoad().side, 'candidate');
  assert.equal(host.lastLoad().circuit.instructions[host.lastLoad().selected].raw.op, 'mul');
});

test('the webview cannot open an out-of-range or missing side', async () => {
  await host.activate();
  await execute('zkirExplorer.examples');
  host.receive({type: 'ready'});
  const count = host.posted.length;
  host.receive({type: 'side', side: 'candidate'});
  host.receive({type: 'open', side: 'baseline', index: 99});
  host.receive({type: 'open', side: 'candidate', index: 0});
  host.receive({type: 'selected', index: 99});
  assert.equal(host.posted.length, count);
});
