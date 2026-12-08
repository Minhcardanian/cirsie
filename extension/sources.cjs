// Locates findings: their exact ZKIR span, the Compact source they probably came from, and their Problems
// panel entries. Sources are searched once per loaded artifact, and a lookup only returns a location inside the
// matching exported circuit. File contents stay in the host.
const path = require('node:path');

const sourceFileLimit = 40, sourceByteLimit = 256 * 1024;

function createSources(vscode, {indexCompactSource, isExample, configUri, unmatchedMessage}) {
  const catalogs = new WeakMap();
  let revision = 0;
  const hasLintEntries = analysis => Boolean(analysis?.lint?.findings.length || analysis?.lint?.accepted?.length);
  const approximateRange = match => new vscode.Range(match.line, match.character, match.line, match.endCharacter);
  const spanRange = span => new vscode.Range(span.start.line, span.start.character, span.end.line, span.end.character);

  function bufferLookup(circuit, document) {
    const text = document.getText();
    return Buffer.byteLength(text, 'utf8') <= sourceByteLimit ? indexCompactSource(text, circuit) : null;
  }

  function refreshBuffer(catalog, document) {
    const file = catalog?.files.find(entry => entry.uri.toString() === document.uri.toString());
    if (!file || (file.buffer === document && file.version === document.version)) return false;
    Object.assign(file, {lookup: bufferLookup(catalog.circuit, document), buffer: document, version: document.version});
    catalog.matches = new WeakMap();
    return true;
  }

  function edited(document, analyses) {
    if (!document.uri.path.endsWith('.compact')) return false;
    return analyses.map(analysis => refreshBuffer(catalogs.get(analysis), document)).some(Boolean);
  }

  const usesBuffer = (analysis, document) => Boolean(catalogs.get(analysis)?.files.some(file => file.buffer === document));

  async function discover(uri, analysis, token) {
    const catalog = {revision: ++revision, files: [], matches: new WeakMap(), circuit: path.posix.parse(uri.path).name};
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (!folder || isExample(uri) || !hasLintEntries(analysis)) return catalog;
    try {
      const pattern = new vscode.RelativePattern(folder, '**/*.compact');
      const exclusions = ['**/node_modules/**', '**/.git/**', '**/.vscode-test/**'];
      for (const nested of vscode.workspace.workspaceFolders ?? []) {
        if (nested.uri.scheme !== folder.uri.scheme || nested.uri.authority !== folder.uri.authority) continue;
        const relative = path.posix.relative(folder.uri.path, nested.uri.path);
        if (!relative || relative.startsWith('../') || relative === '..') continue;
        exclusions.push(relative.replace(/[?*{},[\]]/g, char => `[${char}]`) + '/**');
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

  function subject(analysis, finding) {
    const row = analysis.instructions[finding.instructionIndex];
    const identifiers = finding.input !== undefined ? [finding.input]
      : (row?.definitions ?? []).filter(id => typeof id === 'string' && !/^%t(?:\.\d+)?$/.test(id));
    return [identifiers, {witness: row?.opcode === 'private_input'}];
  }

  function matches(analysis, finding) {
    const catalog = catalogs.get(analysis);
    if (!catalog?.files.length) return [];
    if (!catalog.matches.has(finding)) {
      const found = subject(analysis, finding);
      const choices = catalog.files.map(({uri, lookup}) => ({uri, match: lookup?.(...found)}))
        .filter(choice => choice.match).sort((a, b) => b.match.rank - a.match.rank);
      catalog.matches.set(finding, choices.filter(choice => choice.match.rank === choices[0]?.match.rank));
    }
    return catalog.matches.get(finding);
  }

  function exactSpan(analysis, finding) {
    if (Number.isInteger(finding.instructionIndex)) return analysis.locations?.instructions[finding.instructionIndex];
    const catalog = catalogs.get(analysis);
    if (!catalog.inputSpans) {
      catalog.inputSpans = new Map();
      for (const [index, input] of analysis.summary.inputs.entries()) {
        if (input && !catalog.inputSpans.has(input.name)) catalog.inputSpans.set(input.name, analysis.locations?.inputs[index]);
      }
    }
    return catalog.inputSpans.get(finding.input);
  }

  function label(analysis, finding) {
    const found = matches(analysis, finding);
    if (!found.length) return '';
    const text = found.length > 1 ? 'Choose approximate Compact source' : 'Approximate Compact source';
    return found[0].match.rank === 1 ? text + ' · circuit declaration only' : text;
  }

  // Falls back to the finding in the ZKIR artifact. A result for an artifact replaced meanwhile is dropped.
  async function openFinding(target, {analysisFor, uriFor}) {
    if (!target || !['baseline', 'candidate'].includes(target.side) || !Number.isSafeInteger(target.findingIndex)) return;
    const analysis = analysisFor(target.side), catalog = catalogs.get(analysis);
    if (!catalog || (target.revision !== undefined && target.revision !== catalog.revision)) return;
    const finding = (target.accepted ? analysis.lint.accepted : analysis.lint.findings)?.[target.findingIndex];
    if (!finding) return;
    const current = () => analysisFor(target.side) === analysis;
    for (const doc of vscode.workspace.textDocuments ?? []) refreshBuffer(catalog, doc);
    const choices = matches(analysis, finding);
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
          const match = bufferLookup(catalog.circuit, document)?.(...subject(analysis, finding));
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
    const span = exactSpan(analysis, finding);
    const selection = span && spanRange(span);
    try {
      await vscode.window.showTextDocument(uriFor(target.side), {preview: true, selection});
      vscode.window.setStatusBarMessage((catalog.notice ?? 'Compact source unavailable.') + ' Showing the finding in ZKIR.', 7000);
    } catch { vscode.window.setStatusBarMessage('The ZKIR artifact is no longer available.', 7000); }
  }

  const diagnostic = (span, message, severity, code) => Object.assign(
    new vscode.Diagnostic(span ? spanRange(span) : new vscode.Range(0, 0, 0, 1), message, severity), {source: 'Cirsie', code});

  function artifactEntries(analysis) {
    const {locations = {instructions: []}} = analysis;
    return [
      ...analysis.diagnostics.map(({instructionIndex, message, code}) => diagnostic(
        locations.instructions[instructionIndex], message, vscode.DiagnosticSeverity.Warning, code)),
      ...(analysis.lint?.findings ?? []).map(finding => {
        const entry = diagnostic(exactSpan(analysis, finding), finding.message,
          finding.severity === 'warning' ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Information, finding.code);
        const choices = matches(analysis, finding);
        if (choices.length) entry.relatedInformation = choices.map(({uri, match}) => new vscode.DiagnosticRelatedInformation(
          new vscode.Location(uri, approximateRange(match)), `Approximate Compact source · ${match.detail}`));
        return entry;
      }),
    ];
  }

  // Problems panel entries for the loaded artifacts, and .cirsie.json problems on the policy file itself.
  function problems({baseline, candidate}) {
    const result = [], policies = new Map();
    for (const [side, uri, analysis] of [['Baseline', baseline?.uri, baseline], ['Candidate', candidate?.uri, candidate?.analysis]]) {
      if (!uri || !analysis || isExample(uri)) continue;
      result.push([uri, artifactEntries(analysis)]);
      const name = `${side} ${analysis.artifact.name}`;
      const notices = (analysis.lint.unmatched ?? []).map(entry =>
        diagnostic(undefined, unmatchedMessage(entry, name), vscode.DiagnosticSeverity.Warning, 'unmatched_ignore'));
      if (analysis.lint.configError) notices.push(diagnostic(undefined,
        `${name} shows all findings. ${analysis.lint.configError}`, vscode.DiagnosticSeverity.Error, 'invalid_config'));
      if (!notices.length) continue;
      const target = configUri(uri), key = target.toString();
      (policies.get(key) ?? policies.set(key, {target, notices: []}).get(key)).notices.push(...notices);
    }
    return [...result, ...[...policies.values()].map(({target, notices}) => [target, notices])];
  }

  return {
    discover, edited, usesBuffer, label, openFinding, problems, hasLintEntries, spanRange,
    attach: (analysis, catalog) => catalogs.set(analysis, catalog),
    revision: analysis => catalogs.get(analysis)?.revision,
  };
}

module.exports = {createSources};
