// Entry point: wires the views to VS Code. The state is one immutable value that changes only through
// session.update; the tree, Problems panel, graph and editor features are drawn from it.
const vscode = require('vscode');
const path = require('node:path');
const {initialState, update, analysisFor, partialSet, describeChange} = require('./session.cjs');
const {createSources} = require('./sources.cjs');
const {createTree} = require('./tree.cjs');
const {createGraphPanel} = require('./graph-panel.cjs');
const {createEditorFeatures} = require('./editor.cjs');
const {createReader} = require('./reader.cjs');

const examples = {baseline: {file: 'baseline.zkir', selection: 0}, branching: {file: 'branching.zkir', selection: 3}};
const examplePrefix = 'zkir-example:';
const reportLimit = 5;

async function activate(context) {
  const [config, keys, compactSource, trace] = await Promise.all([import('../src/config.js'), import('../src/keys.js'),
    import('../src/compact-source.js'), import('../src/trace.js')]);
  const unmatchedMessage = (entry, artifact) => `No finding in ${artifact} matches ${config.describeSelector(entry)}.`;

  const info = message => vscode.window.showInformationMessage(message);
  const needBaseline = 'Open a baseline circuit first.';
  let state = initialState;
  const getState = () => state;
  const changed = new vscode.EventEmitter();
  const dispatch = event => { state = update(state, event); };

  const exampleUri = example => vscode.Uri.joinPath(context.extensionUri, 'public', 'examples', example.file);
  const bundledUris = new Set([...Object.values(examples).map(example => exampleUri(example).toString()),
    vscode.Uri.joinPath(context.extensionUri, 'public', 'examples', 'changed.zkir').toString()]);
  const isExample = uri => bundledUris.has(uri.toString());
  function configUri(uri) {
    const folder = vscode.workspace.getWorkspaceFolder(uri)?.uri;
    if (folder) return vscode.Uri.joinPath(folder, '.cirsie.json');
    if (uri.query || uri.fragment) return undefined;
    return vscode.Uri.joinPath(uri, '..', '.cirsie.json');
  }

  const sources = createSources(vscode, {indexCompactSource: compactSource.indexCompactSource, isExample, configUri, unmatchedMessage});
  const sideUri = side => side === 'candidate' ? state.candidate.uri : state.baseline.uri;
  const openFinding = target => sources.openFinding(target, {analysisFor: side => analysisFor(state, side), uriFor: sideUri});
  const children = createTree(vscode, {getState, sources, describeProvingSize: keys.describeProvingSize, unmatchedMessage});
  const graph = createGraphPanel(vscode, {extensionUri: context.extensionUri, getState, sources, openFinding});
  const editor = createEditorFeatures(vscode, {getState, spanRange: sources.spanRange});
  const reader = createReader(vscode, {configUri, isExample, core: {...config, ...keys}});

  // Each comparison gets its own report document, so an open report always matches its artifacts.
  const reports = new Map();
  const reportUri = generation => vscode.Uri.parse(`zkir-report:/Circuit-comparison-${generation}.md`);
  const report = uri => reports.get(uri.toString())
    ?? '# Circuit comparison\n\nThis comparison is no longer available. Run Compare with Candidate again.\n';

  const diagnostics = vscode.languages.createDiagnosticCollection('cirsie');
  function publishProblems() {
    diagnostics.clear();
    for (const [uri, entries] of sources.problems(state)) diagnostics.set(uri, entries);
  }

  let watchers = [], watchedKey = '', reloadTimer;
  const autoReload = () => vscode.workspace.getConfiguration('zkirExplorer').get('autoReload') !== false;
  function queueReload() {
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => { if (state.baseline) void reload({automatic: true}); }, 400);
  }
  function watchArtifacts() {
    const files = new Map();
    for (const [uri, analysis] of autoReload() ? [[state.baseline?.uri, state.baseline], [state.candidate?.uri, state.candidate?.analysis]] : []) {
      if (!uri || isExample(uri)) continue;
      // Key generation finishes seconds after the zkir is written, so the key gets its own watcher.
      for (const [file, allEvents] of [[configUri(uri), true], [uri, false], [reader.verifierUri(uri), true]]) {
        if (!file || (!allEvents && file.scheme !== 'file')) continue;
        files.set(file.toString(), {pattern: new vscode.RelativePattern(vscode.Uri.joinPath(file, '..'), path.posix.basename(file.path)), allEvents});
      }
      const folder = vscode.workspace.getWorkspaceFolder(uri);
      if (folder && sources.hasLintEntries(analysis)) {
        files.set('sources:' + folder.uri.toString(), {pattern: new vscode.RelativePattern(folder, '**/*.compact'), allEvents: true});
      }
    }
    const key = JSON.stringify([...files.keys()]);
    if (key === watchedKey) return;
    watchedKey = key;
    if (!files.size) clearTimeout(reloadTimer);
    for (const watcher of watchers) watcher.dispose();
    watchers = [...files.values()].map(({pattern, allEvents}) => {
      const watcher = vscode.workspace.createFileSystemWatcher(pattern, !allEvents, false, !allEvents);
      watcher.onDidChange(queueReload);
      if (allEvents) {
        watcher.onDidCreate(queueReload);
        watcher.onDidDelete(queueReload);
      }
      return watcher;
    });
  }

  function refresh() {
    changed.fire();
    publishProblems();
    watchArtifacts();
    void vscode.commands.executeCommand('setContext', 'zkirExplorer.hasBaseline', Boolean(state.baseline));
    void vscode.commands.executeCommand('setContext', 'zkirExplorer.hasCandidate', Boolean(state.candidate));
  }

  // A newer request for the same side, or a new baseline under a candidate request, makes a result stale.
  const requests = {baseline: 0, candidate: 0};
  async function load(uri, {isCandidate = false, restore = false, selection = 0, reload = false} = {}) {
    const reference = state.baseline;
    dispatch({type: 'loadStarted'});
    const side = isCandidate ? 'candidate' : 'baseline';
    const request = ++requests[side];
    const current = () => request === requests[side] && (!isCandidate || reference === state.baseline);
    try {
      if (!uri) {
        const chosen = await vscode.window.showOpenDialog({canSelectMany: false,
          openLabel: isCandidate ? 'Open candidate' : 'Open baseline', filters: {'ZKIR files': ['zkir', 'json']}});
        if (!chosen || !current()) return false;
        [uri] = chosen;
      }
      const result = await vscode.window.withProgress({
        location: reload ? vscode.ProgressLocation.Window : vscode.ProgressLocation.Notification,
        title: reload ? 'Reloading ZKIR artifact' : 'Analyzing ZKIR artifact', cancellable: !reload,
      }, async (_, token) => {
        const analyzed = await reader.analyze(uri, token, isCandidate ? reference : undefined);
        if (!analyzed || token.isCancellationRequested || !current()) return;
        const catalog = await sources.discover(uri, analyzed.analysis, token);
        return token.isCancellationRequested ? undefined : {...analyzed, catalog};
      });
      if (!result || !current()) return false;
      const {catalog, ...analyzed} = result;
      if (isCandidate) {
        sources.attach(analyzed.analysis, catalog);
        dispatch({type: 'candidateLoaded', candidate: {...analyzed, uri, partialInstructions: partialSet(analyzed.analysis)}});
        reports.set(reportUri(state.generation).toString(), analyzed.markdown);
        for (const key of [...reports.keys()].slice(0, Math.max(0, reports.size - reportLimit))) reports.delete(key);
        graph.publish();
        refresh();
        return true;
      }
      const {analysis} = analyzed;
      const hadCandidate = Boolean(state.candidate);
      const baseline = {...analysis, uri, connections: trace.connections(analysis.edges), partialInstructions: partialSet(analysis)};
      sources.attach(baseline, catalog);
      dispatch({type: 'baselineLoaded', baseline, reload});
      // A reload reloads the candidate next, so only a replaced baseline needs a message.
      if (hadCandidate && !restore && !reload) info(state.notice);
      refresh();
      graph.showBaseline(restore || reload ? undefined : selection);
      if (!restore && !reload) {
        const saved = uri.toString();
        const example = Object.entries(examples).find(([, fixture]) => exampleUri(fixture).toString() === saved);
        await context.workspaceState.update('baselineUri', example ? examplePrefix + example[0] : saved);
        if (current()) await vscode.commands.executeCommand('zkirExplorerView.focus');
      }
      return current();
    } catch (error) {
      if (current()) {
        dispatch({type: 'loadFailed', message: error.message});
        const hint = /limit/.test(error.message) ? ' Raise zkirExplorer.maxArtifactBytes and zkirExplorer.maxInstructions to open it.' : '';
        vscode.window.showErrorMessage(`Could not open ZKIR${restore ? ' saved baseline' : ''}: ${error.message}${hint}`);
      }
      return false;
    }
  }

  function savedBaselineUri(saved) {
    const id = saved.startsWith(examplePrefix) ? saved.slice(examplePrefix.length) : '';
    if (Object.hasOwn(examples, id)) return exampleUri(examples[id]);
    const legacyBaseline = /\/local-zkir\.ledger-zkir-explorer-[0-9][^/]*\/public\/examples\/baseline\.zkir$/;
    return legacyBaseline.test(saved) ? exampleUri(examples.baseline) : vscode.Uri.parse(saved);
  }

  function openReportInstruction(target) {
    const {candidate} = state;
    if (!candidate || target?.generation !== candidate.generation) {
      return info('This comparison has been replaced. Open the current report to inspect its graph.');
    }
    const {side, index} = target;
    const field = side === 'baseline' ? 'beforeIndex' : side === 'candidate' ? 'afterIndex' : undefined;
    if (field && Number.isSafeInteger(index) && candidate.comparison.changes.some(change => change[field] === index)) {
      graph.open({side, index});
    }
  }

  async function compare(uri) {
    if (!state.baseline) return info(needBaseline);
    if (!await load(uri, {isCandidate: true})) return;
    try {
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(reportUri(state.candidate.generation)), {preview: true});
    } catch (error) {
      vscode.window.showErrorMessage(`Could not open the comparison report: ${error.message}`);
    }
  }

  async function reload({automatic = false} = {}) {
    if (!state.baseline) return automatic ? undefined : info(needBaseline);
    const candidateUri = state.candidate?.uri;
    if (!await load(state.baseline.uri, {reload: true})) {
      // A failed read leaves the last successful analysis in place. Say so instead of implying it is current.
      if (state.lastError) {
        dispatch({type: 'notice', notice: 'Reload failed. Showing the last successful analysis.'});
        refresh();
      }
      return;
    }
    if (candidateUri && !await load(candidateUri, {isCandidate: true, reload: true})) {
      dispatch({type: 'notice', notice: `Comparison cleared. Candidate ${path.posix.basename(candidateUri.path)} could not be reloaded.`});
      refresh();
    }
  }

  function clearCandidate() {
    if (!state.candidate) return info('There is no candidate to clear.');
    dispatch({type: 'candidateCleared'});
    graph.showBaseline();
    refresh();
  }

  function switchSide() {
    if (!state.candidate) return info('Open a candidate first.');
    const side = graph.side === 'candidate' ? 'baseline' : 'candidate';
    graph.open({side, index: graph.selected(side) ?? 0});
  }

  async function goToInstruction(argument) {
    const side = graph.side ?? 'baseline', analysis = analysisFor(state, side);
    const count = analysis?.instructions.length ?? 0;
    if (!count) return info('Open a circuit with instructions first.');
    const parse = value => /^#?(\d+)$/.exec(String(value).trim());
    const validate = value => {
      const match = parse(value);
      if (!match || Number(match[1]) >= count) return `Enter an instruction number from 0 to ${count - 1}.`;
    };
    const value = argument ?? await vscode.window.showInputBox({title: 'Go to instruction', prompt: `Enter 0–${count - 1} in the ${side} circuit.`, validateInput: validate});
    if (value === undefined || validate(value) || analysisFor(state, side) !== analysis) return;
    return graph.open({side, index: Number(parse(value)[1])});
  }

  async function explainActiveFinding(argument) {
    const side = graph.side ?? 'baseline', analysis = analysisFor(state, side);
    const entries = analysis?.lint.findings ?? [];
    if (!entries.length) return info('This circuit has no active lint findings.');
    const choice = Number.isInteger(argument) ? {index: argument}
      : await vscode.window.showQuickPick(entries.map((f, index) => ({label: f.message, description: f.code, index})),
        {placeHolder: 'Choose a finding to trace to its last reader'});
    if (!choice || analysisFor(state, side) !== analysis || !entries[choice.index]) return;
    return graph.open({side, index: entries[choice.index].instructionIndex ?? 0, findingIndex: choice.index});
  }

  async function inspectChange(argument) {
    if (argument && typeof argument === 'object') return graph.open(argument);
    const {baseline, candidate} = state;
    if (!candidate) return info('Compare a baseline and candidate first.');
    const {changes} = candidate.comparison;
    if (!changes.length) return info('The comparison has no instruction differences.');
    const choices = changes.slice(0, 1000).map(change => describeChange(change, baseline, candidate.analysis));
    const picked = await vscode.window.showQuickPick(choices, {
      placeHolder: changes.length > 1000 ? 'Showing the first 1,000 of ' + changes.length + ' changes' : 'Choose a changed instruction',
    });
    if (picked) graph.open(picked.target);
  }

  // A Uri argument skips the save dialog, for automation and keybindings.
  async function exportReport(format, destination) {
    const {baseline, candidate} = state;
    const markdown = format === 'md';
    if (!baseline || (markdown && !candidate)) {
      return info(markdown ? 'Compare a baseline and candidate first.' : needBaseline);
    }
    const filename = markdown ? 'Circuit-comparison.md' : 'Cirsie-analysis.json';
    try {
      const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
      const target = destination && typeof destination.path === 'string' ? destination : await vscode.window.showSaveDialog({
        defaultUri: folder ? vscode.Uri.joinPath(folder, filename) : undefined,
        filters: markdown ? {Markdown: ['md']} : {JSON: ['json']}, saveLabel: `Export ${filename}`,
      });
      if (!target) return;
      if ([baseline.uri, candidate?.uri].some(uri => uri?.toString() === target.toString())) {
        throw Error('Choose a file other than an imported artifact.');
      }
      const {uri: _, connections, partialInstructions, ...analysis} = baseline;
      const content = markdown ? candidate.markdown : await reader.exportJson(analysis, candidate);
      await vscode.workspace.fs.writeFile(target, Buffer.from(content, 'utf8'));
      info(`Exported ${path.posix.basename(target.path)}.`);
    } catch (error) {
      vscode.window.showErrorMessage(`Could not export the report: ${error.message}`);
    }
  }

  async function loadExample(example) {
    if (await load(exampleUri(example), {selection: example.selection})) graph.open(example.selection);
  }

  const loadedAnalyses = () => [state.baseline, state.candidate?.analysis];
  context.subscriptions.push(
    vscode.window.createTreeView('zkirExplorerView', {showCollapseAll: true,
      treeDataProvider: {onDidChangeTreeData: changed.event, getTreeItem: node => node, getChildren: children}}),
    changed,
    diagnostics,
    vscode.workspace.onDidChangeTextDocument(({document}) => {
      if (!sources.edited(document, loadedAnalyses())) return;
      publishProblems();
      changed.fire();
    }),
    vscode.workspace.onDidCloseTextDocument(document => {
      if (document.uri.path.endsWith('.compact') && loadedAnalyses().some(analysis => sources.usesBuffer(analysis, document))) queueReload();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      watchArtifacts();
      if (state.baseline && autoReload()) queueReload();
    }),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('zkirExplorer.autoReload')) watchArtifacts();
    }),
    {dispose: () => { clearTimeout(reloadTimer); for (const watcher of watchers) watcher.dispose(); }},
    vscode.languages.registerDocumentLinkProvider({scheme: 'zkir-report'}, editor.reportLinks(reportUri)),
    vscode.languages.registerHoverProvider({pattern: '**/*.zkir'}, editor.hovers),
    vscode.languages.registerDefinitionProvider({pattern: '**/*.zkir'}, editor.definitions),
    vscode.workspace.registerTextDocumentContentProvider('zkir-report', {provideTextDocumentContent: report}),
    vscode.window.registerWebviewPanelSerializer('zkirGraph', {
      async deserializeWebviewPanel(panel, saved) {
        graph.setup(panel, Number.isInteger(saved?.selected) && saved.selected >= 0 ? saved.selected : 0);
      },
    }),
    ...Object.entries({
      open: () => load(), openFile: uri => load(uri), openFinding, inspect: argument => graph.open(argument),
      goToInstruction, explainFinding: explainActiveFinding, graph: () => graph.open(), reload: () => reload(), clearCandidate,
      switchSide, openReportInstruction, inspectChange, compare, exportJson: destination => exportReport('json', destination),
      exportMarkdown: destination => exportReport('md', destination), examples: () => loadExample(examples.baseline),
      complexExample: () => loadExample(examples.branching),
    }).map(([name, run]) => vscode.commands.registerCommand('zkirExplorer.' + name, run)),
  );

  const saved = context.workspaceState.get('baselineUri');
  if (saved) await load(savedBaselineUri(saved), {restore: true});

  // Read-only state for the packaged smoke test. It exposes names and indexes, never artifact contents.
  return {
    snapshot: () => ({baseline: state.baseline?.artifact.name, candidate: state.candidate?.analysis.artifact.name,
      notice: state.notice, graph: graph.snapshot()}),
  };
}

module.exports = {activate};
