// The sidebar tree. Every row is computed from the current state; nothing here changes it.
const {describeChange, shortHash} = require('./session.cjs');

const pageSize = 200;

function createTree(vscode, {getState, sources, describeProvingSize, unmatchedMessage}) {
  const item = (label, description = '', kind, index) => Object.assign(new vscode.TreeItem(label,
    kind ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None), {description, kind, index});

  // Baseline links keep the original numeric argument. Candidate links name their side.
  function inspectLink(node, index, side = 'baseline') {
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
    return entries.slice(offset ?? 0, (offset ?? 0) + pageSize).map((entry, index) => render(entry, (offset ?? 0) + index));
  }

  function lintNode(lint, kind, newCount = 0) {
    if (!lint) return item('Lint', 'Unavailable');
    const details = [lint.status === 'skipped' ? 'Not run · partial decode' : lint.findings.length && `${lint.counts.warning} warnings · ${lint.counts.info} notes`,
      lint.accepted?.length && `${lint.accepted.length} accepted`, lint.unmatched?.length && `${lint.unmatched.length} unmatched`,
      lint.configError && 'Config error', newCount && `${newCount} new`].filter(Boolean);
    const expandable = lint.findings.length || lint.accepted?.length || lint.unmatched?.length || lint.configError;
    return item('Lint', details.join(' · ') || 'No findings', expandable ? kind : undefined);
  }

  // Circuit size appears only when a verifier key sits beside the artifact.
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

  // The baseline names its compiler version where the candidate repeats its ZKIR version.
  const summaryRows = ({artifact, decoder, summary}, third) => [
    item('SHA-256', artifact.sha256),
    item('Size', `${artifact.bytes} bytes`),
    third,
    item('Decoder schema revision', decoder.revision),
    item('Decoded instructions', `${decoder.decodedInstructions} of ${decoder.totalInstructions}`),
    item('Communications commitment', summary.communicationsCommitment ? 'Enabled' : 'Disabled'),
  ];

  function edgeItem(baseline, edge, incoming) {
    const id = incoming ? edge.source : edge.target;
    const input = id.startsWith('input:');
    const node = item(`${incoming ? '←' : '→'} ${input ? `Input ${id.slice(6)}` : `#${id} ${baseline.data.instructions[Number(id)].op}`}`, edge.field);
    return input ? node : inspectLink(node, id);
  }

  function instructionDetails(baseline, index) {
    const row = baseline.instructions[index];
    if (!row) return [];
    const incoming = baseline.connections.incoming.get(String(index)) ?? [];
    const outgoing = baseline.connections.outgoing.get(String(index)) ?? [];
    const rows = row.operands.slice(0, 40).map(({field, element, value, kind, issue}) =>
      item(`${field}${element === undefined ? '' : `[${element}]`}: ${typeof value === 'string' ? value : JSON.stringify(value)}`,
        (issue || kind).replaceAll('_', ' ')));
    if (row.operands.length > 40) rows.push(item(`Showing 40 of ${row.operands.length} operands. Open the graph for the raw instruction.`));
    rows.push(...incoming.slice(0, 40).map(edge => edgeItem(baseline, edge, true)),
      ...outgoing.slice(0, 40).map(edge => edgeItem(baseline, edge, false)));
    if (incoming.length > 40 || outgoing.length > 40) {
      rows.push(item(`Showing up to 40 links per direction (${incoming.length} producers, ${outgoing.length} consumers).`));
    }
    return [...rows, inspectLink(item('Inspect raw instruction'), index)];
  }

  function changeRow(state, change, index) {
    const {label, description, target, positional} = describeChange(change, state.baseline, state.candidate.analysis);
    return positional ? item(label, description, 'change', index) : inspectLink(item(label, description), target.index, target.side);
  }

  const diagnosticRows = (analysis, kind, side, offset) => pages(analysis.warnings, kind, (warning, index) => {
    const position = analysis.diagnostics[index].instructionIndex;
    return position === undefined ? item(warning) : inspectLink(item(warning), position, side);
  }, offset);

  function lintRows(analysis, side, kind, offset) {
    const {lint} = analysis;
    const entries = [...lint.findings, ...(lint.accepted ?? []), ...(lint.unmatched ?? [])];
    const rows = pages(entries, kind, (finding, index) => {
      if (!finding.severity) return item(unmatchedMessage(finding, analysis.artifact.name), finding.reason);
      const row = item(finding.message, finding.reason ? `Accepted · ${finding.reason}` : finding.severity === 'warning' ? 'Warning' : 'Note');
      row.tooltip = finding.reason ? `${finding.code}\n${finding.reason}` : finding.code;
      const label = sources.label(analysis, finding);
      if (label) row.description += ' · ' + label;
      const accepted = index >= lint.findings.length;
      row.command = {command: 'zkirExplorer.openFinding', title: label || 'Show finding in ZKIR',
        arguments: [{side, accepted, findingIndex: accepted ? index - lint.findings.length : index, revision: sources.revision(analysis)}]};
      return row;
    }, offset);
    if (lint.configError && offset === undefined) rows.push(item(lint.configError, 'Config error'));
    return rows;
  }

  function rootRows(state) {
    const {baseline, candidate} = state;
    const {artifact, decoder, summary, instructions, warnings} = baseline;
    const sameName = candidate?.analysis.artifact.name === artifact.name;
    const rows = [
      item(`${artifact.name} · ZKIR ${artifact.zkirVersion}`, `${summary.instructions} instructions${sameName ? ` · ${shortHash(baseline)}` : ''}`),
      item('Instructions', String(instructions.length), instructions.length ? 'instructions' : undefined),
      item('Diagnostics', `${warnings.length} · ${decoder.status}`, warnings.length ? 'diagnostics' : undefined),
      lintNode(baseline.lint, 'lint'),
      ...sizeRows(baseline),
      item('Artifact details', '', 'artifact'),
    ];
    if (candidate) {
      const {analysis} = candidate;
      rows.push(item(`Candidate: ${analysis.artifact.name} · ZKIR ${analysis.artifact.zkirVersion}`,
        `${analysis.summary.instructions} instructions${sameName ? ` · ${shortHash(analysis)}` : ''}`, 'candidate'));
    }
    if (state.notice) rows.push(item(state.notice, 'Notice'));
    return rows;
  }

  function candidateRows({analysis, comparison}) {
    const total = comparison.changes.length;
    const open = item('Open candidate in graph', analysis.decoder.status);
    open.command = {command: 'zkirExplorer.inspect', title: 'Open candidate', arguments: [{side: 'candidate', index: 0}]};
    const clear = item('Clear candidate');
    clear.command = {command: 'zkirExplorer.clearCandidate', title: 'Clear candidate'};
    return [
      open,
      item('Changes', `${total} · ${comparison.method}`, total ? 'changes' : undefined),
      item('Diagnostics', `${analysis.warnings.length} · ${analysis.decoder.status}`, analysis.warnings.length ? 'cdiagnostics' : undefined),
      lintNode(analysis.lint, 'clint', comparison.lint?.newFindings?.length),
      ...sizeRows(analysis, comparison.provingSize),
      item('Candidate details', '', 'cartifact'),
      clear,
    ];
  }

  // Kinds that start with c belong to the candidate.
  function children(state, node) {
    const {baseline, candidate} = state;
    if (!baseline) return [];
    if (!node) return rootRows(state);
    const {artifact, summary, instructions} = baseline;
    switch (node.kind) {
      case 'artifact':
        return [
          ...summaryRows(baseline, item('Compiler version', artifact.compilerVersion ?? 'Unknown')),
          item('Inputs', String(summary.inputs.length), summary.inputs.length ? 'inputs' : undefined),
          item('Output types', summary.outputs ? String(summary.outputs.length) : 'Unavailable in this version',
            summary.outputs?.length ? 'outputs' : undefined),
          item('Opcode counts', String(summary.opcodes.length), summary.opcodes.length ? 'opcodes' : undefined),
        ];
      case 'inputs':
        return pages(summary.inputs, 'inputs', (entry, index) => item(`#${index} ${entry?.name ?? '(invalid)'}`, entry?.type ?? ''), node.index);
      case 'outputs':
        return pages(summary.outputs, 'outputs', (entry, index) => item(`#${index}`, String(entry)), node.index);
      case 'opcodes':
        return pages(summary.opcodes, 'opcodes', entry => item(entry.opcode, String(entry.count)), node.index);
      case 'diagnostics':
        return diagnosticRows(baseline, 'diagnostics', 'baseline', node.index);
      case 'instructions':
        return pages(instructions, 'instructions', row => inspectLink(
          item(`${row.index}: ${row.opcode}`, baseline.partialInstructions.has(row.index) || !row.decoded ? 'Partial decode' : '',
            'instruction', row.index), row.index), node.index);
      case 'instruction':
        return instructionDetails(baseline, node.index);
      case 'lint':
        return lintRows(baseline, 'baseline', 'lint', node.index);
      case 'clint':
        return candidate ? lintRows(candidate.analysis, 'candidate', 'clint', node.index) : [];
      case 'candidate':
        return candidate ? candidateRows(candidate) : [];
      case 'cartifact':
        return candidate ? summaryRows(candidate.analysis, item('ZKIR version', candidate.analysis.artifact.zkirVersion)) : [];
      case 'changes':
        return candidate ? pages(candidate.comparison.changes, 'changes', (change, index) => changeRow(state, change, index), node.index) : [];
      case 'change': {
        const {beforeIndex, afterIndex} = candidate?.comparison.changes[node.index] ?? {};
        if (!Number.isInteger(beforeIndex) || !Number.isInteger(afterIndex)) return [];
        return [
          inspectLink(item(`Baseline #${beforeIndex} ${instructions[beforeIndex].opcode}`), beforeIndex),
          inspectLink(item(`Candidate #${afterIndex} ${candidate.analysis.instructions[afterIndex].opcode}`), afterIndex, 'candidate'),
        ];
      }
      case 'cdiagnostics':
        return candidate ? diagnosticRows(candidate.analysis, 'cdiagnostics', 'candidate', node.index) : [];
      default:
        return [];
    }
  }

  return node => children(getState(), node);
}

module.exports = {createTree};
