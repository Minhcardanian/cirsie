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
  await until(() => state().graph?.rendered?.name === 'baseline.zkir', 'the graph should render the baseline');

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
  console.log(`Cirsie packaged smoke passed on VS Code ${vscode.version}.`);
};
