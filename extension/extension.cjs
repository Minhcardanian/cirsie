const vscode = require('vscode');
const path = require('node:path');
const crypto = require('node:crypto');
const {Worker} = require('node:worker_threads');
const settings = require('../package.json').contributes.configuration.properties;
const byteSetting = settings['zkirExplorer.maxArtifactBytes'], instructionSetting = settings['zkirExplorer.maxInstructions'];

const pageSize = 200;
const examples = {
  baseline: {file: 'baseline.zkir', selection: 0},
  branching: {file: 'branching.zkir', selection: 3},
};
const examplePrefix = 'zkir-example:';

function runWorker(input, token) {
  if (token?.isCancellationRequested) return Promise.resolve(undefined);
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'analyze.cjs'), {workerData: input});
    const cancellation = token?.onCancellationRequested(() => {
      resolve(undefined);
      void worker.terminate();
    });
    worker.once('message', result => {
      if (result.error) reject(Error(result.error));
      else resolve(result);
    });
    worker.once('error', reject);
    worker.once('exit', code => {
      cancellation?.dispose();
      if (code !== 0) reject(Error(`Analysis worker exited with code ${code}.`));
    });
  });
}

async function activate(context) {
  const {describeSelector, parseConfigBytes, maxConfigBytes} = await import('../src/config.js');
  const changed = new vscode.EventEmitter();
  let baseline, candidateResult, graph;
  let baselineRequest = 0, comparisonRequest = 0;
  // Each comparison gets its own immutable report document, so an open report always matches its artifacts.
  const session = {generation: 0, notice: '', lastError: ''};
  const reports = new Map();
  const reportUri = generation => vscode.Uri.parse(`zkir-report:/Circuit-comparison-${generation}.md`);
  const shortHash = analysis => analysis.artifact.sha256.slice(0, 8);
  const partialSet = analysis => new Set(analysis.diagnostics
    .map(diagnostic => diagnostic.instructionIndex).filter(Number.isInteger));
  function lintNode(lint, kind, newCount = 0) {
    if (!lint) return item('Lint', 'Unavailable');
    const details = [];
    if (lint.status === 'skipped') details.push('Not run · partial decode');
    else if (lint.findings.length) details.push(`${lint.counts.warning} warnings · ${lint.counts.info} notes`);
    if (lint.accepted?.length) details.push(`${lint.accepted.length} accepted`);
    if (lint.unmatched?.length) details.push(`${lint.unmatched.length} unmatched`);
    if (lint.configError) details.push('Config error');
    if (newCount) details.push(`${newCount} new`);
    return item('Lint', details.join(' · ') || 'No findings',
      lint.findings.length || lint.accepted?.length || lint.unmatched?.length || lint.configError ? kind : undefined);
  }

  function unmatchedMessage(entry, artifact) {
    return `No finding in ${artifact} matches ${describeSelector(entry)}.`;
  }

  // Compact source files are searched once per loaded artifact. A lookup only returns
  // a location inside the matching exported circuit; file contents stay in the host.
  const sourceCatalogs = new WeakMap();
  let sourceRevision = 0;
  const sourceFileLimit = 40, sourceByteLimit = 256 * 1024;
  const {indexCompactSource} = await import('../src/compact-source.js');
  const {readVerifierKey, describeProvingSize} = await import('../src/keys.js');
  const hasLintEntries = analysis => Boolean(analysis?.lint?.findings.length || analysis?.lint?.accepted?.length);
  function bufferLookup(circuit, document) {
    const text = document.getText();
    return Buffer.byteLength(text, 'utf8') <= sourceByteLimit ? indexCompactSource(text, circuit) : null;
  }
  function refreshSourceBuffer(catalog, document) {
    const file = catalog?.files.find(entry => entry.uri.toString() === document.uri.toString());
    if (!file || (file.buffer === document && file.version === document.version)) return false;
    file.lookup = bufferLookup(catalog.circuit, document);
    file.buffer = document;
    file.version = document.version;
    catalog.matches = new WeakMap();
    return true;
  }
  function onSourceEdit({document}) {
    if (!document.uri.path.endsWith('.compact')) return;
    let dirty = false;
    for (const analysis of [baseline, candidateResult?.analysis]) {
      if (refreshSourceBuffer(sourceCatalogs.get(analysis), document)) dirty = true;
    }
    if (dirty) {
      publishProblems();
      changed.fire();
    }
  }
  async function discoverSources(uri, analysis, token) {
    const catalog = {revision: ++sourceRevision, files: [], matches: new WeakMap(),
      circuit: path.posix.parse(uri.path).name};
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (!folder || isExample(uri) || !hasLintEntries(analysis)) return catalog;
    try {
      const pattern = new vscode.RelativePattern(folder, '**/*.compact');
      const exclusions = ['**/node_modules/**', '**/.git/**', '**/.vscode-test/**'];
      for (const nested of vscode.workspace.workspaceFolders ?? []) {
        if (nested.uri.scheme !== folder.uri.scheme || nested.uri.authority !== folder.uri.authority) continue;
        const relative = path.posix.relative(folder.uri.path, nested.uri.path);
        if (!relative || relative.startsWith('../') || relative === '..') continue;
        const escaped = relative.replace(/[?*{},[\]]/g, char => `[${char}]`);
        exclusions.push(escaped + '/**');
      }
      const exclude = new vscode.RelativePattern(folder, '{' + exclusions.join(',') + '}');
      const files = await vscode.workspace.findFiles(pattern, exclude, sourceFileLimit + 1, token);
      if (files.length > sourceFileLimit) {
        catalog.notice = `The workspace search exceeds ${sourceFileLimit} Compact files.`;
        return catalog;
      }
      for (const file of files.sort((a, b) => a.toString().localeCompare(b.toString()))) {
        if (token?.isCancellationRequested) break;
        if (vscode.workspace.getWorkspaceFolder(file)?.uri.toString() !== folder.uri.toString()) continue;
        try {
          const {size, type} = await vscode.workspace.fs.stat(file);
          if (size > sourceByteLimit || (type & vscode.FileType.SymbolicLink)) continue;
          const open = vscode.workspace.textDocuments.find(doc => doc.uri.toString() === file.toString());
          const bytes = open ? undefined : await vscode.workspace.fs.readFile(file);
          if (bytes && bytes.byteLength > sourceByteLimit) continue;
          const lookup = open ? bufferLookup(catalog.circuit, open)
            : indexCompactSource(new TextDecoder('utf-8', {fatal: true}).decode(bytes), catalog.circuit);
          catalog.files.push({uri: file, lookup, buffer: open, version: open?.version});
        } catch { /* A removed or unreadable source file cannot supply a location. */ }
      }
    } catch { /* Source discovery is optional for standalone or read-only artifact providers. */ }
    return catalog;
  }

  function findingSubject(analysis, finding) {
    const row = analysis.instructions[finding.instructionIndex];
    const identifiers = finding.input !== undefined ? [finding.input]
      : (row?.definitions ?? []).filter(id => typeof id === 'string' && !/^%t(?:\.\d+)?$/.test(id));
    return [identifiers, {witness: row?.opcode === 'private_input'}];
  }
  function sourceMatches(analysis, finding) {
    const catalog = sourceCatalogs.get(analysis);
    if (!catalog?.files.length) return [];
    if (!catalog.matches.has(finding)) {
      const subject = findingSubject(analysis, finding);
      const choices = catalog.files.map(({uri, lookup}) => ({uri, match: lookup?.(...subject)}))
        .filter(choice => choice.match).sort((a, b) => b.match.rank - a.match.rank);
      catalog.matches.set(finding, choices.filter(choice => choice.match.rank === choices[0]?.match.rank));
    }
    return catalog.matches.get(finding);
  }
  const approximateRange = match => new vscode.Range(match.line, match.character, match.line, match.endCharacter);
  function exactSpan(analysis, finding) {
    if (Number.isInteger(finding.instructionIndex)) return analysis.locations?.instructions[finding.instructionIndex];
    const catalog = sourceCatalogs.get(analysis);
    if (!catalog.inputSpans) {
      catalog.inputSpans = new Map();
      for (const [index, input] of analysis.summary.inputs.entries()) {
        if (input && !catalog.inputSpans.has(input.name)) catalog.inputSpans.set(input.name, analysis.locations?.inputs[index]);
      }
    }
    return catalog.inputSpans.get(finding.input);
  }
  function sourceLabel(matches) {
    if (!matches.length) return '';
    const label = matches.length > 1 ? 'Choose approximate Compact source' : 'Approximate Compact source';
    return matches[0].match.rank === 1 ? label + ' · circuit declaration only' : label;
  }
  async function openFinding(target) {
    if (!target || !['baseline','candidate'].includes(target.side) || !Number.isSafeInteger(target.findingIndex)) return;
    const analysis = analysisFor(target.side), catalog = sourceCatalogs.get(analysis);
    if (!catalog || (target.revision !== undefined && target.revision !== catalog.revision)) return;
    const list = target.accepted ? analysis.lint.accepted : analysis.lint.findings;
    const finding = list?.[target.findingIndex];
    if (!finding) return;
    const current = () => analysisFor(target.side) === analysis;
    for (const doc of vscode.workspace.textDocuments ?? []) refreshSourceBuffer(catalog, doc);
    const choices = sourceMatches(analysis, finding);
    let selected = choices[0];
    if (choices.length > 1) {
      selected = await vscode.window.showQuickPick(choices.map(choice => ({...choice,
        label: vscode.workspace.asRelativePath(choice.uri), description: choice.match.detail})),
      {placeHolder: 'Choose the Compact source for this artifact. Each match is approximate.'});
      if (!selected || !current()) return;
    }
    if (selected) {
      try {
          const stat = await vscode.workspace.fs.stat(selected.uri);
        if (stat.size <= sourceByteLimit && !(stat.type & vscode.FileType.SymbolicLink)) {
          const document = await vscode.workspace.openTextDocument(selected.uri);
          const match = bufferLookup(catalog.circuit, document)?.(...findingSubject(analysis, finding));
          if (!current()) return;
          if (match) {
            await vscode.window.showTextDocument(document, {preview: true, selection: approximateRange(match)});
            if (current()) vscode.window.setStatusBarMessage(`Approximate Compact source · ${match.detail}`, 7000);
            return;
          }
        }
      } catch { /* The source may have been renamed or edited since the artifact loaded. */ }
    }
    if (!current()) return;
    const uri = target.side === 'baseline' ? baseline.uri : candidateResult.uri;
    const span = exactSpan(analysis, finding);
    const selection = span && new vscode.Range(span.start.line, span.start.character, span.end.line, span.end.character);
    try {
      await vscode.window.showTextDocument(uri, {preview: true, selection});
      vscode.window.setStatusBarMessage((catalog.notice ?? 'Compact source unavailable.') + ' Showing the finding in ZKIR.', 7000);
    } catch { vscode.window.setStatusBarMessage('The ZKIR artifact is no longer available.', 7000); }
  }

  // Problems panel: parser diagnostics and lint findings, placed on the instruction or input they name.
  const problems = vscode.languages.createDiagnosticCollection('cirsie');
  function diagnostic(span, message, severity, code) {
    const range = span ? new vscode.Range(span.start.line, span.start.character, span.end.line, span.end.character)
      : new vscode.Range(0, 0, 0, 1);
    const entry = new vscode.Diagnostic(range, message, severity);
    entry.source = 'Cirsie';
    entry.code = code;
    return entry;
  }

  function problemsFor(analysis) {
    const {locations = {instructions: []}} = analysis;
    return [
      ...analysis.diagnostics.map(({instructionIndex, message, code}) => diagnostic(
        locations.instructions[instructionIndex], message, vscode.DiagnosticSeverity.Warning, code)),
      ...(analysis.lint?.findings ?? []).map(finding => {
        const entry = diagnostic(exactSpan(analysis, finding), finding.message,
          finding.severity === 'warning' ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Information, finding.code);
        const choices = sourceMatches(analysis, finding);
        if (choices.length) entry.relatedInformation = choices.map(({uri, match}) => new vscode.DiagnosticRelatedInformation(
          new vscode.Location(uri, approximateRange(match)), `Approximate Compact source · ${match.detail}`));
        return entry;
      }),
    ];
  }
  function publishProblems() {
    problems.clear();
    const policies = new Map();
    for (const [side, uri, analysis] of [['Baseline', baseline?.uri, baseline],
      ['Candidate', candidateResult?.uri, candidateResult?.analysis]]) {
      if (!uri || !analysis || isExample(uri)) continue;
      problems.set(uri, problemsFor(analysis));
      const name = `${side} ${analysis.artifact.name}`;
      const notices = (analysis.lint.unmatched ?? []).map(entry =>
        diagnostic(undefined, unmatchedMessage(entry, name), vscode.DiagnosticSeverity.Warning, 'unmatched_ignore'));
      if (analysis.lint.configError) notices.push(diagnostic(undefined,
        `${name} shows all findings. ${analysis.lint.configError}`, vscode.DiagnosticSeverity.Error, 'invalid_config'));
      if (notices.length) {
        const target = configUri(uri), key = target.toString();
        if (!policies.has(key)) policies.set(key, {target, notices: []});
        policies.get(key).notices.push(...notices);
      }
    }
    for (const {target, notices} of policies.values()) problems.set(target, notices);
  }

  let watchers = [], watchedKey = '', reloadTimer;
  function queueReload() {
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => { if (baseline) void reload({automatic: true}); }, 400);
  }

  function watchArtifacts() {
    const files = new Map();
    if (vscode.workspace.getConfiguration('zkirExplorer').get('autoReload') !== false) {
      for (const [uri, analysis] of [[baseline?.uri, baseline], [candidateResult?.uri, candidateResult?.analysis]]) {
        if (!uri || isExample(uri)) continue;
        // Key generation finishes seconds after the zkir is written, so the key gets its own watcher.
        for (const [file, allEvents] of [[configUri(uri), true], [uri, false], [verifierUri(uri), true]]) {
          if (!file || (!allEvents && file.scheme !== 'file')) continue;
          files.set(file.toString(), {pattern: new vscode.RelativePattern(vscode.Uri.joinPath(file, '..'),
            path.posix.basename(file.path)), allEvents});
        }
        const folder = vscode.workspace.getWorkspaceFolder(uri);
        if (folder && hasLintEntries(analysis)) {
          files.set('sources:' + folder.uri.toString(), {pattern: new vscode.RelativePattern(folder, '**/*.compact'), allEvents: true});
        }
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
    void vscode.commands.executeCommand('setContext', 'zkirExplorer.hasBaseline', Boolean(baseline));
    void vscode.commands.executeCommand('setContext', 'zkirExplorer.hasCandidate', Boolean(candidateResult));
  }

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

  function savedBaselineUri(saved) {
    const id = saved.startsWith(examplePrefix) ? saved.slice(examplePrefix.length) : '';
    if (Object.hasOwn(examples, id)) return exampleUri(examples[id]);
    const legacyBaseline = /\/local-zkir\.ledger-zkir-explorer-[0-9][^/]*\/public\/examples\/baseline\.zkir$/;
    return legacyBaseline.test(saved) ? exampleUri(examples.baseline) : vscode.Uri.parse(saved);
  }

  function item(label, description = '', kind, index) {
    const node = new vscode.TreeItem(label, kind ? vscode.TreeItemCollapsibleState.Collapsed
      : vscode.TreeItemCollapsibleState.None);
    node.description = description;
    node.kind = kind;
    node.index = index;
    return node;
  }

  function inspectLink(node, index, side = 'baseline') {
    // Baseline links keep the original numeric argument. Candidate links name their side.
    node.command = {command: 'zkirExplorer.inspect', title: 'Inspect instruction',
      arguments: [side === 'baseline' ? Number(index) : {side, index: Number(index)}]};
    return node;
  }

  function pages(entries, kind, render, offset) {
    if (offset === undefined && entries.length > pageSize) {
      return Array.from({length: Math.ceil(entries.length / pageSize)}, (_, page) => {
        const start = page * pageSize;
        return item(`${start + 1}–${Math.min(start + pageSize, entries.length)}`, '', kind, start);
      });
    }
    return entries.slice(offset ?? 0, (offset ?? 0) + pageSize)
      .map((entry, index) => render(entry, (offset ?? 0) + index));
  }

  function edgeItem(edge, incoming) {
    const id = incoming ? edge.source : edge.target;
    const input = id.startsWith('input:');
    const target = input ? `Input ${id.slice(6)}` : `#${id} ${baseline.data.instructions[Number(id)].op}`;
    const node = item(`${incoming ? '←' : '→'} ${target}`, edge.field);
    return input ? node : inspectLink(node, id);
  }

  function instructionDetails(index) {
    const row = baseline.instructions[index];
    if (!row) return [];
    const incoming = baseline.connections.incoming.get(String(index)) ?? [];
    const outgoing = baseline.connections.outgoing.get(String(index)) ?? [];
    const rows = row.operands.slice(0, 40).map(({field, element, value, kind, issue}) =>
      item(`${field}${element === undefined ? '' : `[${element}]`}: ${typeof value === 'string' ? value : JSON.stringify(value)}`,
        issue ? issue.replaceAll('_', ' ') : kind.replaceAll('_', ' ')));
    if (row.operands.length > 40) rows.push(item(`Showing 40 of ${row.operands.length} operands. Open the graph for the raw instruction.`));
    rows.push(...incoming.slice(0, 40).map(edge => edgeItem(edge, true)),
      ...outgoing.slice(0, 40).map(edge => edgeItem(edge, false)));
    if (incoming.length > 40 || outgoing.length > 40) {
      rows.push(item(`Showing up to 40 links per direction (${incoming.length} producers, ${outgoing.length} consumers).`));
    }
    return [...rows, inspectLink(item('Inspect raw instruction'), index)];
  }

  function summaryRows(analysis) {
    const {artifact, decoder, summary} = analysis;
    return [
      item('SHA-256', artifact.sha256),
      item('Size', `${artifact.bytes} bytes`),
      item('ZKIR version', artifact.zkirVersion),
      item('Decoder schema revision', decoder.revision),
      item('Decoded instructions', `${decoder.decodedInstructions} of ${decoder.totalInstructions}`),
      item('Communications commitment', summary.communicationsCommitment ? 'Enabled' : 'Disabled'),
    ];
  }

  function changeRow(change, index) {
    const {beforeIndex, afterIndex} = change;
    const candidate = candidateResult.analysis;
    if (beforeIndex === null) {
      return inspectLink(item(`+ #${afterIndex} ${candidate.instructions[afterIndex].opcode}`, 'added in candidate'),
        afterIndex, 'candidate');
    }
    const before = baseline.instructions[beforeIndex].opcode;
    if (afterIndex === null) return inspectLink(item(`− #${beforeIndex} ${before}`, 'removed from baseline'), beforeIndex);
    return item(`~ #${beforeIndex} ${before} → #${afterIndex} ${candidate.instructions[afterIndex].opcode}`,
      'differs at this position', 'change', index);
  }

  // Circuit size appears only when a verifier key sits beside the artifact; nothing is estimated.
  function sizeRows(analysis, change) {
    const text = describeProvingSize(analysis.provingSize);
    if (!text) return [];
    const size = analysis.provingSize;
    const description = size.status !== 'read' ? 'Unknown · unreadable verifier key'
      : change && change.delta ? `k ${change.before} → ${change.after} · domain ×${change.domainFactor}`
      : `k = ${size.k}${size.stale ? ' · key older than artifact' : ''}`;
    const row = item('Circuit size', description);
    row.tooltip = size.status === 'read' ? `Circuit size ${text}.` : `Circuit ${text.replace(/^circuit /, '')}.`;
    return [row];
  }

  const tree = {
    onDidChangeTreeData: changed.event,
    getTreeItem(node) { return node; },
    getChildren(node) {
      if (!baseline) return [];
      const {artifact, decoder, summary, instructions, warnings} = baseline;
      if (!node) {
        const sameName = candidateResult?.analysis.artifact.name === artifact.name;
        const rows = [
          item(`${artifact.name} · ZKIR ${artifact.zkirVersion}`,
            `${summary.instructions} instructions${sameName ? ` · ${shortHash(baseline)}` : ''}`),
          item('Instructions', String(instructions.length), instructions.length ? 'instructions' : undefined),
          item('Diagnostics', `${warnings.length} · ${decoder.status}`, warnings.length ? 'diagnostics' : undefined),
          lintNode(baseline.lint, 'lint'),
          ...sizeRows(baseline),
          item('Artifact details', '', 'artifact'),
        ];
        if (candidateResult) {
          const {analysis} = candidateResult;
          rows.push(item(`Candidate: ${analysis.artifact.name} · ZKIR ${analysis.artifact.zkirVersion}`,
            `${analysis.summary.instructions} instructions${sameName ? ` · ${shortHash(analysis)}` : ''}`, 'candidate'));
        }
        if (session.notice) rows.push(item(session.notice, 'Notice'));
        return rows;
      }
      switch (node.kind) {
        case 'artifact':
          return [
            item('SHA-256', artifact.sha256),
            item('Size', `${artifact.bytes} bytes`),
            item('Compiler version', artifact.compilerVersion ?? 'Unknown'),
            item('Decoder schema revision', decoder.revision),
            item('Decoded instructions', `${decoder.decodedInstructions} of ${decoder.totalInstructions}`),
            item('Communications commitment', summary.communicationsCommitment ? 'Enabled' : 'Disabled'),
            item('Inputs', String(summary.inputs.length), summary.inputs.length ? 'inputs' : undefined),
            item('Output types', summary.outputs ? String(summary.outputs.length) : 'Unavailable in this version',
              summary.outputs?.length ? 'outputs' : undefined),
            item('Opcode counts', String(summary.opcodes.length), summary.opcodes.length ? 'opcodes' : undefined),
          ];
        case 'inputs':
          return pages(summary.inputs, 'inputs', (entry, index) =>
            item(`#${index} ${entry?.name ?? '(invalid)'}`, entry?.type ?? ''), node.index);
        case 'outputs':
          return pages(summary.outputs, 'outputs', (entry, index) => item(`#${index}`, String(entry)), node.index);
        case 'opcodes':
          return pages(summary.opcodes, 'opcodes', entry => item(entry.opcode, String(entry.count)), node.index);
        case 'diagnostics':
          return pages(warnings, 'diagnostics', (warning, index) => {
            const position = baseline.diagnostics[index].instructionIndex;
            return position === undefined ? item(warning) : inspectLink(item(warning), position);
          }, node.index);
        case 'instructions':
          return pages(instructions, 'instructions', row => inspectLink(
            item(`${row.index}: ${row.opcode}`, baseline.partialInstructions.has(row.index) || !row.decoded ? 'Partial decode' : '',
              'instruction', row.index), row.index), node.index);
        case 'instruction':
          return instructionDetails(node.index);
        case 'lint':
        case 'clint': {
          const side = node.kind === 'clint' ? 'candidate' : 'baseline';
          const analysis = side === 'candidate' ? candidateResult?.analysis : baseline;
          if (!analysis) return [];
          const {lint} = analysis;
          const entries = [...lint.findings, ...(lint.accepted ?? []), ...(lint.unmatched ?? [])];
          const rows = pages(entries, node.kind, (finding, index) => {
            if (!finding.severity) return item(unmatchedMessage(finding, analysis.artifact.name), finding.reason);
            const row = item(finding.message, finding.reason ? `Accepted · ${finding.reason}` : finding.severity === 'warning' ? 'Warning' : 'Note');
            row.tooltip = finding.reason ? `${finding.code}\n${finding.reason}` : finding.code;
            const label = sourceLabel(sourceMatches(analysis, finding));
            if (label) row.description += ' · ' + label;
            const accepted = index >= lint.findings.length;
            row.command = {command: 'zkirExplorer.openFinding', title: label || 'Show finding in ZKIR',
              arguments: [{side, accepted, findingIndex: accepted ? index - lint.findings.length : index,
                revision: sourceCatalogs.get(analysis)?.revision}]};
            return row;
          }, node.index);
          if (lint.configError && node.index === undefined) rows.push(item(lint.configError, 'Config error'));
          return rows;
        }
        case 'candidate': {
          if (!candidateResult) return [];
          const {analysis, comparison} = candidateResult;
          const total = comparison.changes.length;
          const open = item('Open candidate in graph', analysis.decoder.status);
          open.command = {command: 'zkirExplorer.inspect', title: 'Open candidate',
            arguments: [{side: 'candidate', index: 0}]};
          const clear = item('Clear candidate');
          clear.command = {command: 'zkirExplorer.clearCandidate', title: 'Clear candidate'};
          return [
            open,
            item('Changes', `${total} · ${comparison.method}`, total ? 'changes' : undefined),
            item('Diagnostics', `${analysis.warnings.length} · ${analysis.decoder.status}`,
              analysis.warnings.length ? 'cdiagnostics' : undefined),
            lintNode(analysis.lint, 'clint', comparison.lint?.newFindings?.length),
            ...sizeRows(analysis, comparison.provingSize),
            item('Candidate details', '', 'cartifact'),
            clear,
          ];
        }
        case 'cartifact':
          return candidateResult ? summaryRows(candidateResult.analysis) : [];
        case 'changes':
          return candidateResult ? pages(candidateResult.comparison.changes, 'changes', changeRow, node.index) : [];
        case 'change': {
          const {beforeIndex, afterIndex} = candidateResult?.comparison.changes[node.index] ?? {};
          if (!Number.isInteger(beforeIndex) || !Number.isInteger(afterIndex)) return [];
          return [
            inspectLink(item(`Baseline #${beforeIndex} ${baseline.instructions[beforeIndex].opcode}`), beforeIndex),
            inspectLink(item(`Candidate #${afterIndex} ${candidateResult.analysis.instructions[afterIndex].opcode}`),
              afterIndex, 'candidate'),
          ];
        }
        case 'cdiagnostics':
          return candidateResult ? pages(candidateResult.analysis.warnings, 'cdiagnostics', (warning, index) => {
            const position = candidateResult.analysis.diagnostics[index].instructionIndex;
            return position === undefined ? item(warning) : inspectLink(item(warning), position, 'candidate');
          }, node.index) : [];
        default:
          return [];
      }
    },
  };

  async function configOptions(uri) {
    if (isExample(uri)) return {};
    const target = configUri(uri);
    if (!target) return {};
    try {
      const {size} = await vscode.workspace.fs.stat(target);
      if (size > maxConfigBytes) throw Error(`The file exceeds ${maxConfigBytes} bytes.`);
      const bytes = await vscode.workspace.fs.readFile(target);
      return {config: parseConfigBytes(bytes)};
    } catch (error) {
      if (error.code === 'FileNotFound' || error.code === 'ENOENT') return {};
      return {configError: `Check .cirsie.json. ${error.message || error.code}`};
    }
  }

  // `compact compile` writes build/zkir/<circuit>.zkir and, unless --skip-zk, build/keys/<circuit>.verifier.
  function verifierUri(uri) {
    const parts = uri.path.split('/');
    if (parts.length < 3 || parts[parts.length - 2] !== 'zkir') return null;
    return vscode.Uri.joinPath(uri, '..', '..', 'keys', parts[parts.length - 1].replace(/\.zkir$/, '') + '.verifier');
  }
  async function readProvingSize(uri, artifactStat) {
    const keyUri = verifierUri(uri);
    if (!keyUri) return {status: 'missing'};
    const source = 'keys/' + path.posix.basename(keyUri.path);
    try {
      const info = await vscode.workspace.fs.stat(keyUri);
      if (info.size > 1024 * 1024) return {status: 'unreadable', reason: 'the file is larger than a verifier key', source};
      const key = readVerifierKey(await vscode.workspace.fs.readFile(keyUri));
      if ('reason' in key) return {status: 'unreadable', reason: key.reason, source};
      const proverUri = vscode.Uri.joinPath(keyUri, '..', path.posix.basename(keyUri.path).replace(/\.verifier$/, '.prover'));
      const prover = await Promise.resolve(vscode.workspace.fs.stat(proverUri)).catch(() => null);
      return {status: 'read', ...key, keyBytes: info.size, source, ...(prover ? {proverKeyBytes: prover.size} : {}),
        ...(info.mtime < artifactStat.mtime ? {stale: true} : {})};
    } catch (error) {
      if (error.code === 'FileNotFound' || error.code === 'ENOENT') return {status: 'missing'};
      return {status: 'unreadable', reason: error.message || String(error.code), source};
    }
  }

  async function readArtifact(uri, isCandidate, token, reference) {
    const configuration = vscode.workspace.getConfiguration('zkirExplorer');
    const clamp = (value, setting) => Number.isInteger(value)
      ? Math.max(setting.minimum, Math.min(value, setting.maximum)) : setting.default;
    const maxBytes = clamp(configuration.get('maxArtifactBytes'), byteSetting);
    const maxInstructions = clamp(configuration.get('maxInstructions'), instructionSetting);
    const checkSize = bytes => {
      if (bytes > maxBytes) throw Error(`File is ${bytes} bytes. The configured limit is ${maxBytes} bytes.`);
    };
    const stat = await vscode.workspace.fs.stat(uri);
    checkSize(stat.size);
    if (token.isCancellationRequested) return;
    const bytes = await vscode.workspace.fs.readFile(uri);
    checkSize(bytes.byteLength);
    const input = {bytes, name: path.posix.basename(uri.path), maxBytes, maxInstructions, ...await configOptions(uri),
      provingSize: await readProvingSize(uri, stat)};
    if (isCandidate) {
      input.baseline = {
        data: {instructions: reference.data.instructions},
        artifact: reference.artifact,
        summary: reference.summary,
        decoder: reference.decoder,
        diagnostics: reference.diagnostics,
        lint: reference.lint,
        provingSize: reference.provingSize,
      };
    }
    return runWorker(input, token);
  }

  async function load(uri, {isCandidate = false, restore = false, selection = 0, reload = false} = {}) {
    const reference = baseline;
    session.lastError = '';
    const request = isCandidate ? ++comparisonRequest : ++baselineRequest;
    const current = () => isCandidate ? request === comparisonRequest && reference === baseline
      : request === baselineRequest;
    try {
      if (!uri) {
        const chosen = await vscode.window.showOpenDialog({
          canSelectMany: false,
          openLabel: isCandidate ? 'Open candidate' : 'Open baseline',
          filters: {'ZKIR files': ['zkir', 'json']},
        });
        if (!chosen || !current()) return false;
        [uri] = chosen;
      }
      const result = await vscode.window.withProgress({
        location: reload ? vscode.ProgressLocation.Window : vscode.ProgressLocation.Notification,
        title: reload ? 'Reloading ZKIR artifact' : 'Analyzing ZKIR artifact', cancellable: !reload,
      }, async (_, token) => {
        const analysis = await readArtifact(uri, isCandidate, token, reference);
        if (!analysis || token.isCancellationRequested || !current()) return;
        const sources = await discoverSources(uri, analysis.analysis, token);
        return token.isCancellationRequested ? undefined : {...analysis, sources};
      });
      if (!result || !current()) return false;
      if (isCandidate) {
        sourceCatalogs.set(result.analysis, result.sources);
        const generation = ++session.generation;
        const {sources: _, ...compared} = result;
        candidateResult = {...compared, uri, generation, partialInstructions: partialSet(result.analysis)};
        reports.set(reportUri(generation).toString(), result.markdown);
        for (const key of [...reports.keys()].slice(0, Math.max(0, reports.size - 5))) reports.delete(key);
        session.notice = '';
        if (graph) publishGraph();
        refresh();
        return true;
      }

      const {analysis} = result;
      const incoming = new Map(), outgoing = new Map();
      for (const edge of analysis.edges) {
        for (const [connections, id] of [[incoming, edge.target], [outgoing, edge.source]]) {
          if (!connections.has(id)) connections.set(id, []);
          connections.get(id).push(edge);
        }
      }
      baseline = {...analysis, uri, connections: {incoming, outgoing}, partialInstructions: partialSet(analysis)};
      sourceCatalogs.set(baseline, result.sources);
      const hadCandidate = Boolean(candidateResult);
      candidateResult = undefined;
      session.notice = hadCandidate
        ? `Comparison cleared because the baseline was ${reload ? 'reloaded' : 'replaced'}.` : '';
      // A reload reloads the candidate next, so only a replaced baseline needs a message.
      if (hadCandidate && !restore && !reload) vscode.window.showInformationMessage(session.notice);
      refresh();
      if (graph) {
        graph.side = 'baseline';
        if (!restore && !reload) graph.selected.baseline = selection;
        publishGraph();
      }
      if (!restore && !reload) {
        const saved = uri.toString();
        const example = Object.entries(examples).find(([, fixture]) => exampleUri(fixture).toString() === saved);
        await context.workspaceState.update('baselineUri', example ? examplePrefix + example[0] : saved);
        if (current()) await vscode.commands.executeCommand('zkirExplorerView.focus');
      }
      return current();
    } catch (error) {
      if (current()) session.lastError = error.message;
      const hint = /limit/.test(error.message) ? ' Raise zkirExplorer.maxArtifactBytes and zkirExplorer.maxInstructions to open it.' : '';
      if (current()) vscode.window.showErrorMessage(`Could not open ZKIR${restore ? ' saved baseline' : ''}: ${error.message}${hint}`);
      return false;
    }
  }

  function changeInfo(side) {
    const info = new Map();
    for (const {beforeIndex, afterIndex} of candidateResult?.comparison.changes ?? []) {
      if (side === 'baseline' && beforeIndex !== null) {
        info.set(beforeIndex, afterIndex === null ? {change: 'removed'} : {change: 'changed', counterpart: afterIndex});
      }
      if (side === 'candidate' && afterIndex !== null) {
        info.set(afterIndex, beforeIndex === null ? {change: 'added'} : {change: 'changed', counterpart: beforeIndex});
      }
    }
    return info;
  }

  const analysisFor = side => side === 'candidate' ? candidateResult?.analysis : baseline;
  const partialFor = side => side === 'candidate' ? candidateResult?.partialInstructions : baseline?.partialInstructions;

  function publishGraph() {
    if (!graph?.ready || !baseline) return;
    if (graph.side === 'candidate' && !candidateResult) graph.side = 'baseline';
    const {side} = graph;
    const analysis = analysisFor(side), partial = partialFor(side);
    const {artifact, decoder, instructions, edges} = analysis;
    const changes = changeInfo(side);
    const lint = analysis.lint ?? {status: 'skipped', findings: [], counts: {warning: 0, info: 0}};
    const findings = new Map();
    for (const {instructionIndex, severity, code, message} of lint.findings) {
      if (!Number.isInteger(instructionIndex)) continue;
      if (!findings.has(instructionIndex)) findings.set(instructionIndex, []);
      findings.get(instructionIndex).push({severity, code, message});
    }
    const describe = source => source && {name: source.artifact.name, version: source.artifact.zkirVersion,
      status: source.decoder.status, hash: shortHash(source)};
    graph.panel.webview.postMessage({type: 'load', name: artifact.name, side, selected: graph.selected[side],
      explain: graph.explain?.analysis === analysis ? graph.explain.finding : undefined,
      sides: {baseline: describe(baseline), candidate: describe(candidateResult?.analysis)},
      circuit: {
        version: artifact.zkirVersion, status: decoder.status, warningCount: analysis.diagnostics.length,
        lint: {status: lint.status, counts: lint.counts, revision: sourceCatalogs.get(analysis)?.revision, acceptedCount: lint.accepted?.length ?? 0, findings: lint.findings.slice(0, 500)
          .map(finding => ({severity: finding.severity, code: finding.code, message: finding.message, instructionIndex: finding.instructionIndex,
            input: finding.input, sourceLabel: sourceLabel(sourceMatches(analysis, finding))}))},
        instructions: instructions.map(row => ({raw: row.raw, operands: row.operands, definitions: row.definitions,
          decoded: row.decoded, partial: partial.has(row.index) || !row.decoded, ...changes.get(row.index),
          ...(findings.has(row.index) ? {findings: findings.get(row.index)} : {})})),
        edges,
      }});
  }

  const resourceRoot = vscode.Uri.joinPath(context.extensionUri, 'extension');
  const webOptions = {enableScripts: true, localResourceRoots: [resourceRoot]};

  function setupGraph(panel, selected, side = 'baseline', explain) {
    const view = {panel, side, explain, selected: {baseline: 0, candidate: 0}, ready: false};
    view.selected[side] = selected;
    graph = view;
    const web = panel.webview;
    web.options = webOptions;
    const script = web.asWebviewUri(vscode.Uri.joinPath(resourceRoot, 'graph.js'));
    const css = web.asWebviewUri(vscode.Uri.joinPath(resourceRoot, 'graph.css'));
    const nonce = crypto.randomBytes(16).toString('base64');
    const listener = web.onDidReceiveMessage(async message => {
      if (graph !== view) return;
      if (message?.type === 'ready') {
        view.ready = true;
        publishGraph();
      } else if (message?.type === 'selected' && Number.isInteger(message.index) &&
                 message.index >= 0 && message.index < (analysisFor(view.side)?.instructions.length ?? 0)) {
        view.selected[view.side] = message.index;
        // The webview reports a selection only after drawing it, so this marks a completed render.
        view.rendered = {side: view.side, index: message.index, name: analysisFor(view.side).artifact.name};
      } else if (message?.type === 'explained' && typeof message.root === 'string') {
        view.explainedRoot = message.root;
        view.explain = undefined;
      } else if (message?.type === 'side' && ['baseline', 'candidate'].includes(message.side) &&
                 analysisFor(message.side)) {
        view.side = message.side;
        publishGraph();
      } else if (message?.type === 'open' && ['baseline', 'candidate'].includes(message.side) &&
                 Number.isInteger(message.index) && message.index >= 0 &&
                 message.index < (analysisFor(message.side)?.instructions.length ?? 0)) {
        openGraph({side: message.side, index: message.index});
      } else if (message?.type === 'openFinding' && message.side === view.side &&
                 message.revision === sourceCatalogs.get(analysisFor(view.side))?.revision) {
        await openFinding({side: view.side, revision: message.revision, findingIndex: message.findingIndex});
      } else if (message?.type === 'copyRaw' && Number.isInteger(message.index) && message.index === view.selected[view.side]) {
        const instruction = analysisFor(view.side)?.instructions[message.index];
        if (!instruction) return;
        let ok = false;
        try {
          await vscode.env.clipboard.writeText(JSON.stringify(instruction.raw, null, 2));
          ok = true;
        } catch {
          // The inspector offers manual selection when clipboard access fails.
        } finally {
          if (graph === view) web.postMessage({type: 'copyResult', index: message.index, ok});
        }
      }
    });
    panel.onDidDispose(() => {
      listener?.dispose();
      if (graph === view) graph = undefined;
    });
    web.html = `<!doctype html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${web.cspSource}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${css}"></head><body>
<header class="artifact-bar">
  <div>
    <h1>Circuit dependencies</h1>
    <p id="file" class="artifact-name" hidden></p>
  </div>
  <div class="artifact-meta" id="artifact-meta" hidden>
    <div class="side-switch" id="side-switch" role="group" aria-label="Artifact" hidden>
      <button id="side-baseline" type="button" aria-pressed="true">Baseline</button>
      <button id="side-candidate" type="button" aria-pressed="false">Candidate</button>
    </div>
    <span id="version"></span><span id="decode-status" class="decode-status"></span>
    <button id="lint-chip" class="lint-chip" type="button" aria-expanded="false" aria-controls="lint-panel" aria-describedby="lint-chip-detail" hidden></button>
    <span id="lint-chip-detail" class="visually-hidden"></span>
  </div>
</header>
<main class="workbench">
  <aside class="instruction-pane" aria-labelledby="instructions-title">
    <div class="pane-header">
      <h2 id="instructions-title">Instructions</h2>
      <span id="list-count" aria-live="polite"></span>
    </div>
    <div class="search-wrap">
      <input type="search" id="search" placeholder="Search instructions" aria-label="Search instructions" disabled>
      <div class="jump-row" role="group" aria-label="Go to instruction number">
        <input type="text" id="jump" inputmode="numeric" placeholder="#224" aria-label="Instruction number" disabled>
        <button id="jump-go" type="button" disabled>Go</button>
      </div>
      <p id="jump-status" class="muted" role="status"></p>
      <div class="filter-row">
        <select id="opcode-filter" aria-label="Filter by opcode" disabled><option value="">All opcodes</option></select>
        <select id="status-filter" aria-label="Filter by decode status" disabled>
          <option value="">All decode states</option>
          <option value="partial">Partial or undecoded</option>
          <option value="decoded">Fully decoded</option>
          <option value="changed" id="changed-option" hidden disabled>Changed in comparison</option>
          <option value="lint" id="lint-option" hidden disabled>Has lint findings</option>
        </select>
      </div>
    </div>
    <p id="filter-notice" class="filter-notice" role="status" hidden>
      <span id="filter-notice-text"></span> <button id="reveal" type="button">Show in list</button>
    </p>
    <div id="list" class="instruction-list" role="listbox" aria-label="Instructions" tabindex="0">
      <div id="list-track" role="presentation">
        <span id="list-unit" aria-hidden="true"></span><div id="list-window" role="presentation"></div>
      </div>
      <p id="list-empty" class="muted" hidden>No matching instructions.</p>
    </div>
    <nav id="pager" class="pager" aria-label="Instruction pages" hidden>
      <button id="page-prev" type="button" aria-label="Previous page">‹</button>
      <span id="page-status" aria-live="polite"></span>
      <button id="page-next" type="button" aria-label="Next page">›</button>
    </nav>
  </aside>
  <section class="trace-pane" aria-labelledby="heading">
    <section id="lint-panel" class="lint-panel" aria-labelledby="lint-panel-title" hidden>
      <div class="lint-panel-header">
        <h2 id="lint-panel-title" tabindex="-1">Lint findings</h2>
        <button id="lint-close" type="button" aria-label="Close lint findings">Close</button>
      </div>
      <p class="muted">Values that never reach a constraint, assertion, impact or output. Review each one; they are not confirmed bugs.</p>
      <ul id="lint-list" class="lint-list"></ul>
    </section>
    <div class="instruction-bar">
      <h2 id="heading" tabindex="-1">Open a baseline circuit to begin</h2>
      <div class="toolbar" role="group" aria-label="Instruction navigation">
        <button id="previous-match" aria-label="Previous matching instruction" title="Previous match in the current list" disabled>⇤</button>
        <button id="previous" aria-label="Previous instruction in file" title="Previous instruction in file order" disabled>←</button>
        <span id="counter" aria-live="polite"></span>
        <button id="next" aria-label="Next instruction in file" title="Next instruction in file order" disabled>→</button>
        <button id="next-match" aria-label="Next matching instruction" title="Next match in the current list" disabled>⇥</button>
      </div>
    </div>
    <p id="explanation" class="instruction-description" hidden></p>
    <p id="expression" class="expression" hidden></p>
    <p id="warning" class="warning" role="status" hidden></p>
    <div id="lint-note" class="lint-note" role="status" hidden></div>
    <p id="change-note" class="change-note" role="status" hidden><span id="change-text"></span> <button id="counterpart" type="button" hidden></button></p>
    <div class="trace-controls" role="group" aria-label="Trace">
      <label>Trace <select id="trace-mode" disabled>
        <option value="hop">One hop</option>
        <option value="backward">Backward slice: what it depends on</option>
        <option value="forward">Forward slice: what depends on it</option>
      </select></label>
      <label id="depth-control" hidden>Depth <select id="trace-depth">
        <option>1</option><option selected>2</option><option>3</option><option>4</option><option>5</option>
      </select></label>
    </div>
    <button id="to-details" class="to-details" type="button" hidden>Go to instruction details ↓</button>
    <section id="slice" class="slice" aria-labelledby="slice-title" hidden>
      <div class="slice-header">
        <h3 id="slice-title" tabindex="-1"></h3>
        <button id="slice-back" type="button" hidden></button>
        <button id="slice-recenter" type="button" hidden></button>
      </div>
      <p id="slice-summary" class="muted" role="status"></p>
      <div id="slice-body"></div>
    </section>
    <div class="trace-board" id="trace-board" hidden><div class="lanes" id="lanes"></div></div>
  </section>
  <aside id="inspector" class="inspector" aria-label="Instruction details" hidden>
    <div class="pane-header"><h2 id="details-heading" tabindex="-1">Instruction details</h2></div>
    <div class="inspector-switch" role="group" aria-label="Detail view">
      <button id="show-operands" aria-pressed="true" aria-controls="operand-view">Operands</button>
      <button id="show-raw" aria-pressed="false" aria-controls="raw-view">Raw JSON</button>
    </div>
    <section id="operand-view" aria-label="Operands">
      <div id="operands"></div>
      <div id="definitions" class="definitions" hidden></div>
    </section>
    <section id="raw-view" aria-label="Raw JSON" hidden>
      <div class="raw-toolbar"><button id="copy-raw" type="button" hidden>Copy JSON</button><span id="copy-status" role="status"></span></div>
      <pre id="raw" tabindex="0" aria-label="Raw instruction JSON"></pre>
    </section>
  </aside>
</main><script nonce="${nonce}" src="${script}"></script></body></html>`;
  }

  function parseTarget(argument) {
    if (Number.isInteger(argument)) return {side: 'baseline', index: argument};
    if (argument && typeof argument === 'object' && Number.isInteger(argument.index) &&
        ['baseline', 'candidate'].includes(argument.side)) return {side: argument.side, index: argument.index};
    return {side: 'baseline', index: 0};
  }

  function openGraph(argument) {
    const {side, index: requested} = parseTarget(argument);
    if (!baseline) return vscode.window.showInformationMessage('Open a baseline circuit first.');
    if (side === 'candidate' && !candidateResult) return vscode.window.showInformationMessage('Open a candidate first.');
    const analysis = analysisFor(side);
    const finding = analysis.lint.findings[argument?.findingIndex];
    const explain = finding && {analysis, finding: {input: finding.input, instructionIndex: finding.instructionIndex}};
    const count = analysis.instructions.length;
    const index = Math.max(0, Math.min(requested, count - 1));
    if (graph) {
      const sameSide = graph.side === side;
      graph.side = side;
      graph.selected[side] = index;
      graph.explain = explain;
      graph.explainedRoot = undefined;
      graph.panel.reveal(vscode.ViewColumn.Active);
      if (graph.ready) {
        if (sameSide) graph.panel.webview.postMessage({type: 'select', selected: index, ...(explain ? {explain: explain.finding} : {})});
        else publishGraph();
      }
      return;
    }
    setupGraph(vscode.window.createWebviewPanel('zkirGraph', 'Circuit dependencies',
      vscode.ViewColumn.Active, webOptions), index, side, explain);
  }

  function report(uri) {
    return reports.get(uri.toString()) ?? '# Circuit comparison\n\nThis comparison is no longer available. Run Compare with Candidate again.\n';
  }

  const reportLinks = {
    provideDocumentLinks(document) {
      const generation = candidateResult?.generation;
      if (generation === undefined || document.uri.toString() !== reportUri(generation).toString()) return [];
      const links = [];
      for (let line = 0; line < document.lineCount; line++) {
        const title = document.lineAt(line).text;
        if (!/^### (?:Baseline|Candidate) #\d+/.test(title)) continue;
        for (const match of title.matchAll(/(Baseline|Candidate) #(\d+)/g)) {
          const side = match[1].toLowerCase(), index = Number(match[2]);
          const target = vscode.Uri.parse('command:zkirExplorer.openReportInstruction?' +
            encodeURIComponent(JSON.stringify([{generation, side, index}])));
          const link = new vscode.DocumentLink(new vscode.Range(line, match.index, line, match.index + match[0].length), target);
          link.tooltip = `Inspect ${side} instruction #${index} in the graph`;
          links.push(link);
        }
      }
      return links;
    },
  };
  function openReportInstruction(target) {
    if (!candidateResult || target?.generation !== candidateResult.generation) {
      return vscode.window.showInformationMessage('This comparison has been replaced. Open the current report to inspect its graph.');
    }
    const {side, index} = target;
    const field = side === 'baseline' ? 'beforeIndex' : side === 'candidate' ? 'afterIndex' : undefined;
    if (field && Number.isSafeInteger(index) && candidateResult.comparison.changes.some(change => change[field] === index)) {
      openGraph({side, index});
    }
  }

  async function compare(uri) {
    if (!baseline) return vscode.window.showInformationMessage('Open a baseline circuit first.');
    if (!await load(uri, {isCandidate: true})) return;
    try {
      const document = await vscode.workspace.openTextDocument(reportUri(candidateResult.generation));
      await vscode.window.showTextDocument(document, {preview: true});
    } catch (error) {
      vscode.window.showErrorMessage(`Could not open the comparison report: ${error.message}`);
    }
  }

  async function reload({automatic = false} = {}) {
    if (!baseline) return automatic ? undefined : vscode.window.showInformationMessage('Open a baseline circuit first.');
    const candidateUri = candidateResult?.uri;
    if (!await load(baseline.uri, {reload: true})) {
      // A failed read leaves the last successful analysis in place. Say so instead of implying it is current.
      if (session.lastError) {
        session.notice = 'Reload failed. Showing the last successful analysis.';
        refresh();
      }
      return;
    }
    if (candidateUri && !await load(candidateUri, {isCandidate: true, reload: true})) {
      session.notice = `Comparison cleared. Candidate ${path.posix.basename(candidateUri.path)} could not be reloaded.`;
      refresh();
    }
  }

  function clearCandidate() {
    if (!candidateResult) return vscode.window.showInformationMessage('There is no candidate to clear.');
    candidateResult = undefined;
    session.notice = '';
    if (graph) {
      graph.side = 'baseline';
      publishGraph();
    }
    refresh();
  }

  function switchSide() {
    if (!candidateResult) return vscode.window.showInformationMessage('Open a candidate first.');
    openGraph({side: graph?.side === 'candidate' ? 'baseline' : 'candidate', index: graph?.selected[graph.side === 'candidate' ? 'baseline' : 'candidate'] ?? 0});
  }

  async function goToInstruction(argument) {
    const side = graph?.side ?? 'baseline', analysis = analysisFor(side);
    const count = analysis?.instructions.length ?? 0;
    if (!count) return vscode.window.showInformationMessage('Open a circuit with instructions first.');
    const parse = value => /^#?(\d+)$/.exec(String(value).trim());
    const validate = value => {
      const match = parse(value);
      if (!match || Number(match[1]) >= count) return `Enter an instruction number from 0 to ${count - 1}.`;
    };
    const value = argument ?? await vscode.window.showInputBox({title: 'Go to instruction', prompt: `Enter 0–${count - 1} in the ${side} circuit.`, validateInput: validate});
    if (value === undefined || validate(value) || analysisFor(side) !== analysis) return;
    return openGraph({side, index: Number(parse(value)[1])});
  }

  async function explainActiveFinding(argument) {
    const side = graph?.side ?? 'baseline', analysis = analysisFor(side);
    const entries = analysis?.lint.findings ?? [];
    if (!entries.length) return vscode.window.showInformationMessage('This circuit has no active lint findings.');
    const choice = Number.isInteger(argument) ? {index: argument}
      : await vscode.window.showQuickPick(entries.map((f, index) => ({label: f.message, description: f.code, index})),
        {placeHolder: 'Choose a finding to trace to its last reader'});
    if (!choice || analysisFor(side) !== analysis || !entries[choice.index]) return;
    return openGraph({side, index: entries[choice.index].instructionIndex ?? 0, findingIndex: choice.index});
  }

  async function inspectChange(argument) {
    if (argument && typeof argument === 'object') return openGraph(argument);
    if (!candidateResult) return vscode.window.showInformationMessage('Compare a baseline and candidate first.');
    const {changes} = candidateResult.comparison;
    if (!changes.length) return vscode.window.showInformationMessage('The comparison has no instruction differences.');
    const candidate = candidateResult.analysis;
    const choices = changes.slice(0, 1000).map(({beforeIndex, afterIndex}) => {
      if (beforeIndex === null) return {label: `+ #${afterIndex} ${candidate.instructions[afterIndex].opcode}`,
        description: 'added in candidate', target: {side: 'candidate', index: afterIndex}};
      const before = baseline.instructions[beforeIndex].opcode;
      if (afterIndex === null) return {label: `− #${beforeIndex} ${before}`, description: 'removed from baseline',
        target: {side: 'baseline', index: beforeIndex}};
      return {label: `~ #${beforeIndex} ${before} → #${afterIndex} ${candidate.instructions[afterIndex].opcode}`,
        description: 'differs at this position', target: {side: 'baseline', index: beforeIndex}};
    });
    const picked = await vscode.window.showQuickPick(choices, {
      placeHolder: changes.length > 1000 ? 'Showing the first 1,000 of ' + changes.length + ' changes' : 'Choose a changed instruction',
    });
    if (picked) openGraph(picked.target);
  }

  // A Uri argument skips the save dialog, for automation and keybindings.
  async function exportReport(format, destination) {
    if (!baseline || (format === 'md' && !candidateResult)) {
      return vscode.window.showInformationMessage(format === 'md'
        ? 'Compare a baseline and candidate first.' : 'Open a baseline circuit first.');
    }
    const selectedBaseline = baseline, selectedCandidate = candidateResult;
    const markdown = format === 'md';
    const filename = markdown ? 'Circuit-comparison.md' : 'Cirsie-analysis.json';
    const filters = markdown ? {Markdown: ['md']} : {JSON: ['json']};
    try {
      const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
      const target = destination && typeof destination.path === 'string' ? destination : await vscode.window.showSaveDialog({
        defaultUri: folder ? vscode.Uri.joinPath(folder, filename) : undefined,
        filters, saveLabel: `Export ${filename}`,
      });
      if (!target) return;
      if ([selectedBaseline.uri, selectedCandidate?.uri].some(uri => uri?.toString() === target.toString())) {
        throw Error('Choose a file other than an imported artifact.');
      }
      const {uri: _, connections, partialInstructions, ...analysis} = selectedBaseline;
      const content = markdown ? selectedCandidate.markdown : (await runWorker({
        format: 'json', baseline: analysis, candidate: selectedCandidate?.analysis,
        comparison: selectedCandidate?.comparison,
      })).content;
      await vscode.workspace.fs.writeFile(target, Buffer.from(content, 'utf8'));
      vscode.window.showInformationMessage(`Exported ${path.posix.basename(target.path)}.`);
    } catch (error) {
      vscode.window.showErrorMessage(`Could not export the report: ${error.message}`);
    }
  }

  // Hover and go-to-definition for identifiers in a loaded artifact's own editor.
  const identifierPattern = /%[^\s",\]}]+/;
  function editorContext(document, position) {
    if (document.isDirty) return;
    const key = document.uri.toString();
    const analysis = baseline?.uri.toString() === key ? baseline
      : candidateResult?.uri.toString() === key ? candidateResult.analysis : undefined;
    const range = analysis && document.getWordRangeAtPosition(position, identifierPattern);
    if (!range) return;
    const name = document.getText(range);
    const side = analysis === baseline ? 'baseline' : 'candidate';
    const inputIndex = analysis.summary.inputs.findIndex(input => input?.name === name);
    const producer = analysis.instructions.find(row => row.definitions.includes(name));
    return {analysis, name, range, side, inputIndex, producer};
  }
  const hovers = {
    provideHover(document, position) {
      const found = editorContext(document, position);
      if (!found) return;
      const {analysis, name, range, side, inputIndex, producer} = found;
      const readers = analysis.instructions.filter(row => row.operands.some(operand => operand.value === name));
      const link = row => {
        const argument = encodeURIComponent(JSON.stringify([{side, index: row.index}]));
        return `[#${row.index} ${row.opcode}](command:zkirExplorer.inspect?${argument})`;
      };
      const lines = [];
      if (inputIndex >= 0) lines.push(`**${name}** · circuit input ${inputIndex} · \`${analysis.summary.inputs[inputIndex].type}\``);
      else if (producer) lines.push(`**${name}** · defined by ${link(producer)}`);
      else return;
      lines.push(readers.length
        ? `Read by ${readers.slice(0, 8).map(link).join(', ')}${readers.length > 8 ? ` and ${readers.length - 8} more` : ''}`
        : 'Not read by any instruction.');
      const findings = (analysis.lint?.findings ?? []).filter(finding => inputIndex >= 0
        ? finding.input === name : finding.instructionIndex === producer.index);
      for (const finding of findings) lines.push(`$(warning) ${finding.message}`);
      const markdown = new vscode.MarkdownString(lines.join('\n\n'), true);
      markdown.isTrusted = {enabledCommands: ['zkirExplorer.inspect']};
      return new vscode.Hover(markdown, range);
    },
  };
  const definitions = {
    provideDefinition(document, position) {
      const found = editorContext(document, position);
      if (!found) return;
      const {analysis, inputIndex, producer} = found;
      const span = inputIndex >= 0 ? analysis.locations?.inputs[inputIndex]
        : producer && analysis.locations?.instructions[producer.index];
      return span && new vscode.Location(document.uri,
        new vscode.Range(span.start.line, span.start.character, span.end.line, span.end.character));
    },
  };

  async function loadExample(example) {
    if (await load(exampleUri(example), {selection: example.selection})) openGraph(example.selection);
  }

  context.subscriptions.push(
    vscode.window.createTreeView('zkirExplorerView', {treeDataProvider: tree, showCollapseAll: true}),
    changed,
    problems,
    vscode.workspace.onDidChangeTextDocument(onSourceEdit),
    vscode.workspace.onDidCloseTextDocument(document => {
      if (document.uri.path.endsWith('.compact') && [baseline, candidateResult?.analysis].some(analysis =>
        sourceCatalogs.get(analysis)?.files.some(file => file.buffer === document))) queueReload();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      watchArtifacts();
      if (baseline && vscode.workspace.getConfiguration('zkirExplorer').get('autoReload') !== false) queueReload();
    }),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('zkirExplorer.autoReload')) watchArtifacts();
    }),
    {dispose: () => { clearTimeout(reloadTimer); for (const watcher of watchers) watcher.dispose(); }},
    vscode.languages.registerDocumentLinkProvider({scheme: 'zkir-report'}, reportLinks),
    vscode.languages.registerHoverProvider({pattern: '**/*.zkir'}, hovers),
    vscode.languages.registerDefinitionProvider({pattern: '**/*.zkir'}, definitions),
    vscode.workspace.registerTextDocumentContentProvider('zkir-report', {provideTextDocumentContent: report}),
    vscode.window.registerWebviewPanelSerializer('zkirGraph', {
      async deserializeWebviewPanel(panel, state) {
        setupGraph(panel, Number.isInteger(state?.selected) && state.selected >= 0 ? state.selected : 0);
      },
    }),
    vscode.commands.registerCommand('zkirExplorer.open', () => load()),
    vscode.commands.registerCommand('zkirExplorer.openFile', uri => load(uri)),
    vscode.commands.registerCommand('zkirExplorer.openFinding', openFinding),
    vscode.commands.registerCommand('zkirExplorer.inspect', argument => openGraph(argument)),
    vscode.commands.registerCommand('zkirExplorer.goToInstruction', goToInstruction),
    vscode.commands.registerCommand('zkirExplorer.explainFinding', explainActiveFinding),
    vscode.commands.registerCommand('zkirExplorer.graph', () => openGraph()),
    vscode.commands.registerCommand('zkirExplorer.reload', () => reload()),
    vscode.commands.registerCommand('zkirExplorer.clearCandidate', clearCandidate),
    vscode.commands.registerCommand('zkirExplorer.switchSide', switchSide),
    vscode.commands.registerCommand('zkirExplorer.openReportInstruction', openReportInstruction),
    vscode.commands.registerCommand('zkirExplorer.inspectChange', inspectChange),
    vscode.commands.registerCommand('zkirExplorer.compare', compare),
    vscode.commands.registerCommand('zkirExplorer.exportJson', destination => exportReport('json', destination)),
    vscode.commands.registerCommand('zkirExplorer.exportMarkdown', destination => exportReport('md', destination)),
    vscode.commands.registerCommand('zkirExplorer.examples', () => loadExample(examples.baseline)),
    vscode.commands.registerCommand('zkirExplorer.complexExample', () => loadExample(examples.branching)),
  );

  const saved = context.workspaceState.get('baselineUri');
  if (saved) await load(savedBaselineUri(saved), {restore: true});

  // Read-only state for the packaged smoke test. It exposes names and indexes, never artifact contents.
  return {
    snapshot: () => ({
      baseline: baseline?.artifact.name, candidate: candidateResult?.analysis.artifact.name,
      notice: session.notice,
      graph: graph && {ready: graph.ready, side: graph.side, selected: {...graph.selected},
        explainedRoot: graph.explainedRoot, rendered: graph.rendered && {...graph.rendered}},
    }),
  };
}

module.exports = {activate};
