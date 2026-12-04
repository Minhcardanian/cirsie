// Extension-host smoke test for the packaged VSIX. Run it with `npm run test:vscode`,
// which installs the VSIX into a clean, isolated profile before loading this file.
const assert = require('node:assert/strict');
const vscode = require('vscode');

async function until(check, message, timeout = 15000) {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) assert.fail(message);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

const graphTab = () => vscode.window.tabGroups.all.flatMap(group => group.tabs)
  .find(entry => String(entry.input?.viewType).endsWith('zkirGraph'));

exports.run = async function () {
  const extension = vscode.extensions.getExtension('local-zkir.ledger-zkir-explorer');
  assert.ok(extension, 'ZKIR Explorer should be installed');
  assert.ok(!extension.extensionPath.includes('cirsie-smoke-host'), 'the installed VSIX is under test, not a development copy');
  const api = await extension.activate();
  const commands = await vscode.commands.getCommands(true);
  for (const id of ['zkirExplorer.open', 'zkirExplorer.compare', 'zkirExplorer.examples', 'zkirExplorer.reload',
    'zkirExplorer.switchSide', 'zkirExplorer.inspectChange', 'zkirExplorer.exportJson']) {
    assert.ok(commands.includes(id), `${id} should be registered after activation`);
  }
  const state = () => api.snapshot();

  // Example load renders in the webview: the webview reports its selection only after drawing it.
  await vscode.commands.executeCommand('zkirExplorer.examples');
  await until(graphTab, 'the example should open a dependency view');
  await until(() => state().graph?.rendered?.name === 'baseline.zkir', 'the graph should render the baseline', 60000);

  // Graph interaction from the host: select instruction #2 and wait for the webview to draw it.
  await vscode.commands.executeCommand('zkirExplorer.inspect', 2);
  await until(() => state().graph.rendered.index === 2, 'the webview should draw instruction #2');

  const candidate = vscode.Uri.joinPath(extension.extensionUri, 'public', 'examples', 'changed.zkir');
  await vscode.commands.executeCommand('zkirExplorer.compare', candidate);
  const document = await until(() => {
    const active = vscode.window.activeTextEditor?.document;
    return active?.uri.scheme === 'zkir-report' ? active : undefined;
  }, 'comparison should open a report editor');
  assert.equal(document.isDirty, false);
  const text = document.getText();
  assert.match(text, /Instructions: 4 → 5/);
  assert.match(text, /\| mul \| 0 \| 1 \| 1 \|/);
  assert.match(text, /Baseline SHA-256: `[0-9a-f]{64}`/);
  assert.match(text, /longest common subsequence/);
  assert.match(text, /## Signature and flags/);

  // Candidate selection: switch the graph to the candidate and wait for it to render.
  await vscode.commands.executeCommand('zkirExplorer.switchSide');
  await until(() => state().graph.rendered?.side === 'candidate' && state().graph.rendered.name === 'changed.zkir',
    'the graph should render the candidate');
  await vscode.commands.executeCommand('zkirExplorer.inspectChange', {side: 'candidate', index: 1});
  await until(() => state().graph.rendered.index === 1, 'the webview should draw candidate #1');
  assert.equal(state().graph.selected.baseline, 2, 'the baseline keeps its own selection');

  // Export to the workspace through workspace.fs.
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
  assert.ok(folder, 'the smoke run opens a workspace folder');
  const exported = vscode.Uri.joinPath(folder, 'smoke-analysis.json');
  await vscode.commands.executeCommand('zkirExplorer.exportJson', exported);
  const json = JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(exported)).toString('utf8'));
  assert.equal(json.schema_version, 1);
  assert.equal(json.candidate.artifact.name, 'changed.zkir');
  assert.equal(json.comparison.metadata.commitment.changed, false);

  // Reopening the graph after closing it opens the requested side and instruction.
  await vscode.window.tabGroups.close(graphTab());
  await until(() => !graphTab(), 'the graph tab should close');
  await vscode.commands.executeCommand('zkirExplorer.inspect', {side: 'candidate', index: 3});
  await until(() => state().graph?.rendered?.side === 'candidate' && state().graph.rendered.index === 3,
    'a reopened graph should render the requested candidate instruction');

  // Replacing the baseline clears the comparison and says so.
  await vscode.commands.executeCommand('zkirExplorer.complexExample');
  await until(() => state().baseline === 'branching.zkir', 'the complex example should load');
  assert.equal(state().candidate, undefined);
  assert.match(state().notice, /Comparison cleared/);
  await vscode.commands.executeCommand('zkirExplorer.compare', candidate);
  await until(() => /Instructions: 22 → 5/.test(vscode.window.activeTextEditor?.document.getText() ?? ''),
    'the second comparison should report 22 → 5');

  // A workspace artifact with lint findings: Problems panel, hover, definition and reload on save.
  const build = vscode.Uri.joinPath(folder, 'build');
  await vscode.workspace.fs.createDirectory(build);
  const linted = vscode.Uri.joinPath(build, 'smoke-lint.zkir');
  const circuit = {version: {major: 3, minor: 1}, do_communications_commitment: false,
    inputs: [{name: '%a.0', type: 'Scalar<BLS12-381>'}, {name: '%b.1', type: 'Scalar<BLS12-381>'}], outputs: [],
    instructions: [{op: 'mul', output: '%sq.2', a: '%a.0', b: '%a.0'}, {op: 'constrain_bits', val: '%sq.2', bits: 8}]};
  const encode = value => Buffer.from(JSON.stringify(value, null, 2), 'utf8');
  await vscode.workspace.fs.writeFile(linted, encode(circuit));
  await vscode.commands.executeCommand('zkirExplorer.openFile', linted);
  const problems = await until(() => {
    const entries = vscode.languages.getDiagnostics(linted);
    return entries.length ? entries : undefined;
  }, 'lint findings should reach the Problems panel');
  assert.deepEqual(problems.map(entry => [entry.source, entry.code]), [['Cirsie', 'unused_input']]);
  const editor = await vscode.window.showTextDocument(linted);
  const source = editor.document.getText();
  // Inside the %sq.2 that constrain_bits reads.
  const reader = editor.document.positionAt(source.indexOf('"val": "%sq.2"') + 10);
  const hovers = await vscode.commands.executeCommand('vscode.executeHoverProvider', linted, reader);
  const hoverText = hovers.flatMap(hover => hover.contents.map(part => part.value ?? String(part))).join('\n');
  assert.match(hoverText, /defined by \[#0 mul\]/);
  const targets = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', linted, reader);
  const mulLine = editor.document.positionAt(source.indexOf('"op": "mul"')).line;
  const target = targets[0].range ?? targets[0].targetRange;
  assert.ok(target.start.line <= mulLine && target.end.line >= mulLine, 'definition should cover the mul instruction');
  const policy = vscode.Uri.joinPath(folder, '.cirsie.json');
  const keep = {code: 'unused_input', input: '%b.1', reason: 'Reserved input slot'};
  const stale = {code: 'unused_result', instruction: 99, reason: 'Former calculation'};
  await vscode.workspace.fs.writeFile(policy, encode({ignore: [keep, stale]}));
  await until(() => vscode.languages.getDiagnostics(linted).length === 0 &&
    vscode.languages.getDiagnostics(policy).some(d => d.source === 'Cirsie' && /smoke-lint\.zkir/.test(d.message)),
  'creating a root config should accept the build finding and warn about its unmatched entry');
  await vscode.commands.executeCommand('zkirExplorer.exportJson', exported);
  const configured = JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(exported)).toString('utf8'));
  assert.equal(configured.baseline.lint.accepted[0].reason, keep.reason);
  assert.equal(configured.baseline.lint.unmatched[0].instruction, stale.instruction);
  await vscode.workspace.fs.writeFile(policy, encode({ignore: []}));
  await until(() => vscode.languages.getDiagnostics(linted).some(d => d.code === 'unused_input') &&
    !vscode.languages.getDiagnostics(policy).some(d => d.source === 'Cirsie'), 'editing the config should restore the finding');
  await vscode.workspace.fs.writeFile(policy, encode({ignore: [keep]}));
  await until(() => !vscode.languages.getDiagnostics(linted).some(d => d.source === 'Cirsie'), 'the updated rule should be applied');
  await vscode.workspace.fs.delete(policy);
  await until(() => vscode.languages.getDiagnostics(linted).some(d => d.code === 'unused_input'),
    'deleting the config should restore the finding');
  // Using %b.1 clears the finding once the file changes on disk.
  circuit.instructions.push({op: 'constrain_bits', val: '%b.1', bits: 8});
  await vscode.workspace.fs.writeFile(linted, encode(circuit));
  await until(() => vscode.languages.getDiagnostics(linted).length === 0, 'an edit on disk should reload and clear the finding');
  console.log(`Cirsie packaged smoke passed on VS Code ${vscode.version}.`);
};
