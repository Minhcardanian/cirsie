// The graph webview. The panel outlives any one state, so it keeps a small mutable record of its side,
// selection and readiness; what it shows is computed from the state.
const crypto = require('node:crypto');
const {readFileSync} = require('node:fs');
const path = require('node:path');
const {analysisFor, changeInfo, shortHash} = require('./session.cjs');

const template = readFileSync(path.join(__dirname, 'graph.html'), 'utf8').trimEnd();
const sides = ['baseline', 'candidate'];

function loadMessage(state, view, {revision, sourceLabel}) {
  const {side} = view;
  const analysis = analysisFor(state, side);
  const partial = side === 'candidate' ? state.candidate.partialInstructions : state.baseline.partialInstructions;
  const {artifact, decoder, instructions, edges} = analysis;
  const changes = changeInfo(state.candidate?.comparison, side);
  const lint = analysis.lint ?? {status: 'skipped', findings: [], counts: {warning: 0, info: 0}};
  const findings = new Map();
  for (const {instructionIndex, severity, code, message} of lint.findings) {
    if (Number.isInteger(instructionIndex)) (findings.get(instructionIndex) ?? findings.set(instructionIndex, []).get(instructionIndex)).push({severity, code, message});
  }
  const describe = source => source && {name: source.artifact.name, version: source.artifact.zkirVersion,
    status: source.decoder.status, hash: shortHash(source)};
  return {type: 'load', name: artifact.name, side, selected: view.selected[side],
    explain: view.explain?.analysis === analysis ? view.explain.finding : undefined,
    sides: {baseline: describe(state.baseline), candidate: describe(state.candidate?.analysis)},
    circuit: {
      version: artifact.zkirVersion, status: decoder.status, warningCount: analysis.diagnostics.length,
      lint: {status: lint.status, counts: lint.counts, revision: revision(analysis), acceptedCount: lint.accepted?.length ?? 0,
        findings: lint.findings.slice(0, 500).map(finding => ({severity: finding.severity, code: finding.code, message: finding.message,
          instructionIndex: finding.instructionIndex, input: finding.input, sourceLabel: sourceLabel(analysis, finding)}))},
      instructions: instructions.map(row => ({raw: row.raw, operands: row.operands, definitions: row.definitions,
        decoded: row.decoded, partial: partial.has(row.index) || !row.decoded, ...changes.get(row.index),
        ...(findings.has(row.index) ? {findings: findings.get(row.index)} : {})})),
      edges,
    }};
}

// A graph target is a baseline instruction number or {side, index}.
function parseTarget(argument) {
  if (Number.isInteger(argument)) return {side: 'baseline', index: argument};
  if (argument && typeof argument === 'object' && Number.isInteger(argument.index) && sides.includes(argument.side)) {
    return {side: argument.side, index: argument.index};
  }
  return {side: 'baseline', index: 0};
}

function createGraphPanel(vscode, {extensionUri, getState, sources, openFinding}) {
  const resourceRoot = vscode.Uri.joinPath(extensionUri, 'extension');
  const webOptions = {enableScripts: true, localResourceRoots: [resourceRoot]};
  let view;
  const analysis = side => analysisFor(getState(), side);
  const inRange = (side, index) => Number.isInteger(index) && index >= 0 && index < (analysis(side)?.instructions.length ?? 0);

  function publish() {
    const state = getState();
    if (!view?.ready || !state.baseline) return;
    if (view.side === 'candidate' && !state.candidate) view.side = 'baseline';
    view.panel.webview.postMessage(loadMessage(state, view, {revision: sources.revision, sourceLabel: sources.label}));
  }

  async function receive(current, message) {
    if (view !== current) return;
    const {side} = current;
    switch (message?.type) {
      case 'ready':
        current.ready = true;
        return publish();
      case 'selected':
        if (!inRange(side, message.index)) return;
        current.selected[side] = message.index;
        // The webview reports a selection only after drawing it, so this marks a completed render.
        current.rendered = {side, index: message.index, name: analysis(side).artifact.name};
        return;
      case 'explained':
        if (typeof message.root === 'string') Object.assign(current, {explainedRoot: message.root, explain: undefined});
        return;
      case 'side':
        if (sides.includes(message.side) && analysis(message.side)) { current.side = message.side; publish(); }
        return;
      case 'open':
        if (sides.includes(message.side) && inRange(message.side, message.index)) open({side: message.side, index: message.index});
        return;
      case 'openFinding':
        if (message.side === side && message.revision === sources.revision(analysis(side))) {
          await openFinding({side, revision: message.revision, findingIndex: message.findingIndex});
        }
        return;
      case 'copyRaw': {
        const instruction = message.index === current.selected[side] && analysis(side)?.instructions[message.index];
        if (!Number.isInteger(message.index) || !instruction) return;
        const ok = await vscode.env.clipboard.writeText(JSON.stringify(instruction.raw, null, 2)).then(() => true, () => false);
        if (view === current) current.panel.webview.postMessage({type: 'copyResult', index: message.index, ok});
      }
    }
  }

  function setup(panel, selected, side = 'baseline', explain) {
    const current = {panel, side, explain, selected: {baseline: 0, candidate: 0}, ready: false};
    current.selected[side] = selected;
    view = current;
    const web = panel.webview;
    web.options = webOptions;
    const listener = web.onDidReceiveMessage(message => receive(current, message));
    panel.onDidDispose(() => { listener?.dispose(); if (view === current) view = undefined; });
    const values = {cspSource: web.cspSource, nonce: crypto.randomBytes(16).toString('base64'),
      css: web.asWebviewUri(vscode.Uri.joinPath(resourceRoot, 'graph.css')),
      script: web.asWebviewUri(vscode.Uri.joinPath(resourceRoot, 'graph.js'))};
    web.html = template.replace(/\{\{(\w+)\}\}/g, (_, key) => String(values[key]));
  }

  function open(argument) {
    const state = getState();
    const {side, index: requested} = parseTarget(argument);
    const missing = !state.baseline ? 'Open a baseline circuit first.' : side === 'candidate' && !state.candidate ? 'Open a candidate first.' : '';
    if (missing) return vscode.window.showInformationMessage(missing);
    const shown = analysis(side);
    const finding = shown.lint.findings[argument?.findingIndex];
    const explain = finding && {analysis: shown, finding: {input: finding.input, instructionIndex: finding.instructionIndex}};
    const index = Math.max(0, Math.min(requested, shown.instructions.length - 1));
    if (!view) {
      setup(vscode.window.createWebviewPanel('zkirGraph', 'Circuit dependencies', vscode.ViewColumn.Active, webOptions), index, side, explain);
      return;
    }
    const sameSide = view.side === side;
    Object.assign(view, {side, explain, explainedRoot: undefined});
    view.selected[side] = index;
    view.panel.reveal(vscode.ViewColumn.Active);
    if (!view.ready) return;
    if (sameSide) view.panel.webview.postMessage({type: 'select', selected: index, ...(explain ? {explain: explain.finding} : {})});
    else publish();
  }

  function showBaseline(selection) {
    if (!view) return;
    Object.assign(view, {side: 'baseline'}, selection === undefined ? {} : {selected: {...view.selected, baseline: selection}});
    publish();
  }

  return {
    setup, open, publish, showBaseline,
    get side() { return view?.side; },
    selected: side => view?.selected[side],
    snapshot: () => view && {ready: view.ready, side: view.side, selected: {...view.selected},
      explainedRoot: view.explainedRoot, rendered: view.rendered && {...view.rendered}},
  };
}

module.exports = {createGraphPanel};
