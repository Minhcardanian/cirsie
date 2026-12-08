import {ArtifactError, checkArtifactSize, limitsFor, parse} from './parser.js';
import {canonicalJson, compareInstructions} from './compare.js';
import {lintAnalysis, newFindings} from './lint.js';
import {applyConfig, describeSelector} from './config.js';
import {locate} from './locate.js';
import {compareProvingSize, describeProvingSize, sizeProblem} from './keys.js';

const schemaVersion = 1;

/** @typedef {Awaited<ReturnType<typeof analyzeArtifact>>} Analysis */

function histogram(instructions) {
  const counts = new Map();
  for (const {op} of instructions) counts.set(op, (counts.get(op) ?? 0) + 1);
  return [...counts.keys()].sort().map(opcode => ({opcode, count: counts.get(opcode)}));
}

const hex = buffer => Array.from(new Uint8Array(buffer), byte => byte.toString(16).padStart(2, '0')).join('');

/**
 * @param {Uint8Array} bytes
 * @param {string} name
 * @param {string} toolVersion
 * @param {number | {maxBytes?: number, maxInstructions?: number}} [options] a byte limit, or both limits (see limitsFor)
 */
export async function analyzeArtifact(bytes, name, toolVersion, options, crypto = globalThis.crypto) {
  checkArtifactSize(bytes.byteLength, limitsFor(options).artifactBytes);
  let text;
  try { text = new TextDecoder('utf-8', {fatal: true}).decode(bytes); }
  catch { throw new ArtifactError('invalid_input', 'Invalid UTF-8. Save the artifact as UTF-8 JSON.'); }
  const {raw, ...parsed} = parse(text, options);
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  const sha256 = hex(hash);
  // Hashing the canonical form of the parsed value ignores whitespace and key order.
  const contentSha256 = hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalJson(raw))));
  const {data, decoder} = parsed;
  return {
    ...parsed,
    lint: lintAnalysis(parsed),
    locations: locate(text),
    artifact: {name, sha256, contentSha256, bytes: bytes.byteLength, zkirVersion: `${data.version.major}.${data.version.minor}`,
      compilerVersion: null},
    decoder: {...decoder, name: 'Cirsie structural decoder', version: toolVersion},
    summary: {
      inputs: data.inputs,
      outputs: parsed.hasOutputSignature ? data.outputs : null,
      instructions: data.instructions.length,
      opcodes: histogram(data.instructions),
      communicationsCommitment: data.do_communications_commitment,
    },
  };
}

/** Applies the project's .cirsie.json (or records why it could not be read) and adds the circuit size. */
export function withContext(analysis, {config, configError, provingSize} = {}) {
  const applied = applyConfig(analysis, config);
  return {...applied, ...(configError ? {lint: {...applied.lint, configError}} : {}), ...(provingSize ? {provingSize} : {})};
}

const same = (a, b) => canonicalJson(a) === canonicalJson(b);

function compareInputs(baseline, candidate) {
  const before = baseline.summary.inputs, after = candidate.summary.inputs;
  // Indexed (2.0) artifacts carry only an input count, not names or types.
  if (baseline.artifact.zkirVersion === '2.0' || candidate.artifact.zkirVersion === '2.0') {
    return {basis: 'count', before: before.length, after: after.length, changed: before.length !== after.length, reordered: false};
  }
  const changed = !same(before, after);
  const key = input => canonicalJson(input);
  const reordered = changed && before.length === after.length
    && same(before.map(key).sort(), after.map(key).sort());
  return {basis: 'signature', before, after, changed, reordered};
}

function compareOutputs(baseline, candidate) {
  const before = baseline.summary.outputs, after = candidate.summary.outputs;
  if (before === null && after === null) return {status: 'unavailable', unavailable: 'both', before, after, changed: null};
  if (before === null || after === null) {
    return {status: 'one-side-unavailable', unavailable: before === null ? 'baseline' : 'candidate', before, after, changed: null};
  }
  return {status: 'compared', unavailable: null, before, after, changed: !same(before, after)};
}

export function compareMetadata(baseline, candidate) {
  const version = {before: baseline.artifact.zkirVersion, after: candidate.artifact.zkirVersion};
  const commitment = {before: baseline.summary.communicationsCommitment, after: candidate.summary.communicationsCommitment};
  return {
    version: {...version, changed: version.before !== version.after},
    commitment: {...commitment, changed: commitment.before !== commitment.after},
    inputs: compareInputs(baseline, candidate),
    outputs: compareOutputs(baseline, candidate),
  };
}

function compareProvenance(baseline, candidate) {
  const bytesIdentical = baseline.artifact.sha256 === candidate.artifact.sha256;
  const contentIdentical = baseline.artifact.contentSha256 === candidate.artifact.contentSha256;
  return {bytesIdentical, contentIdentical,
    state: bytesIdentical ? 'identical-bytes' : contentIdentical ? 'content-identical' : 'content-differs'};
}

/** @param {ReturnType<typeof compareInstructions>} [result] the instruction alignment, when the native engine already computed it */
export function compareArtifacts(baseline, candidate, result = compareInstructions(baseline.data.instructions, candidate.data.instructions)) {
  const a = new Map(baseline.summary.opcodes.map(row => [row.opcode, row.count]));
  const b = new Map(candidate.summary.opcodes.map(row => [row.opcode, row.count]));
  const histogramDelta = [...new Set([...a.keys(), ...b.keys()])].sort().flatMap(opcode => {
    const before = a.get(opcode) ?? 0, after = b.get(opcode) ?? 0;
    return before === after ? [] : [{opcode, before, after, delta: after - before}];
  });
  const counts = {matched: result.matches.length, added: 0, removed: 0, positionalDifferences: 0};
  for (const {beforeIndex, afterIndex} of result.changes) {
    if (beforeIndex === null) counts.added++;
    else if (afterIndex === null) counts.removed++;
    else counts.positionalDifferences++;
  }
  const metadata = compareMetadata(baseline, candidate);
  const metadataMatches = !metadata.version.changed && !metadata.commitment.changed
    && !metadata.inputs.changed && metadata.outputs.changed !== true;
  const diffLint = (before, after) => before && after
    ? newFindings(before, after, baseline.data.instructions, candidate.data.instructions) : null;
  const structural = lint => lint?.allFindings ? {...lint, findings: lint.allFindings} : lint;
  const lint = {baseline: baseline.lint?.status ?? 'unavailable', candidate: candidate.lint?.status ?? 'unavailable',
    newFindings: diffLint(baseline.lint, candidate.lint)};
  if (baseline.lint?.allFindings || candidate.lint?.allFindings) {
    lint.newStructuralFindings = diffLint(structural(baseline.lint), structural(candidate.lint));
  }
  return {...result, counts, histogramDelta, lint,
    provingSize: compareProvingSize(baseline.provingSize, candidate.provingSize), coverage: {
    baseline: baseline.decoder.status, candidate: candidate.decoder.status,
  }, metadata, provenance: compareProvenance(baseline, candidate),
  fieldsMatch: result.changes.length === 0 && metadataMatches};
}

function artifactEvidence({artifact, decoder, summary, diagnostics, lint, provingSize}) {
  if (lint?.allFindings) {
    const {allFindings, allCounts, findings, counts, ...other} = lint;
    lint = {...other, findings: allFindings, counts: allCounts, activeFindings: findings, activeCounts: counts};
  }
  return {artifact, decoder, summary, diagnostics, ...(lint ? {lint} : {}), ...(provingSize ? {provingSize} : {})};
}

function report(baseline, candidate, comparison, graph) {
  const side = analysis => {
    const {instructions, edges} = graph(analysis);
    return {...artifactEvidence(analysis), instructions, graph: {edges, omittedCount: 0}};
  };
  const result = {
    schema_version: schemaVersion,
    tool: {name: 'Cirsie', version: baseline.decoder.version},
    baseline: side(baseline),
  };
  if (candidate && comparison) {
    result.candidate = side(candidate);
    if (comparison.lint && 'newStructuralFindings' in comparison.lint) {
      const {newStructuralFindings, newFindings, ...other} = comparison.lint;
      result.comparison = {...comparison, lint: {...other, newFindings: newStructuralFindings, newActiveFindings: newFindings}};
    } else result.comparison = comparison;
  }
  return result;
}

/**
 * The JSON report as text pieces and byte arrays, in output order. Analyses from the native engine carry
 * their instructions and edges as pre-serialized JSON `fragments`, which are written as they are.
 * @returns {(string | Uint8Array)[]}
 */
export function analysisJsonParts(baseline, candidate, comparison) {
  const marker = `\u0001cirsie-fragment-${Math.random().toString(36).slice(2)}-`;
  const fragments = [];
  const hold = bytes => marker + (fragments.push(bytes) - 1);
  const text = JSON.stringify(report(baseline, candidate, comparison, analysis => analysis.fragments
    ? {instructions: hold(analysis.fragments[0]), edges: hold(analysis.fragments[1])} : analysis)) + '\n';
  if (!fragments.length) return [text];
  // Each placeholder is serialized as a quoted string, with its control character escaped.
  const quoted = JSON.stringify(marker).slice(0, -1);
  const parts = [];
  let last = 0;
  for (let at = text.indexOf(quoted); at !== -1; at = text.indexOf(quoted, last)) {
    const close = text.indexOf('"', at + quoted.length);
    parts.push(text.slice(last, at), fragments[Number(text.slice(at + quoted.length, close))]);
    last = close + 1;
  }
  parts.push(text.slice(last));
  return parts;
}

/** The JSON report for analyses from the JavaScript core. */
export const analysisJson = (baseline, candidate, comparison) => /** @type {string} */ (analysisJsonParts(baseline, candidate, comparison)[0]);

const escapeMarkdown = text => String(text).replace(/[\r\n\u2028\u2029]/g, ' ')
  .replace(/[&<>]/g, char => ({'&': '&amp;', '<': '&lt;', '>': '&gt;'}[char]))
  .replace(/[\\`*_\[\]|]/g, '\\$&');

// Indented code blocks preserve JSON containing Markdown fence characters.
const codeBlock = value => (value ? JSON.stringify(value, null, 2) : '(none)')
  .split('\n').map(line => '    ' + line).join('\n');

const show = value => `\`${escapeMarkdown(canonicalJson(value))}\``;

function metadataLines({metadata, provenance, fieldsMatch}) {
  const {version, commitment, inputs, outputs} = metadata;
  const status = changed => (changed ? 'changed' : 'unchanged');
  const inputLine = inputs.basis === 'count'
    ? `- Inputs: ${inputs.before} → ${inputs.after} (count only, ${status(inputs.changed)})`
    : `- Inputs: ${status(inputs.changed)}${inputs.reordered ? ' (reordered)' : ''}` +
      (inputs.changed ? `\n  - Baseline: ${show(inputs.before)}\n  - Candidate: ${show(inputs.after)}` : '');
  const outputLine = outputs.status === 'compared'
    ? `- Output types: ${status(outputs.changed)}` +
      (outputs.changed ? `\n  - Baseline: ${show(outputs.before)}\n  - Candidate: ${show(outputs.after)}` : '')
    : `- Output types: unavailable in ${outputs.unavailable} (ZKIR ${outputs.unavailable === 'both' ? 'versions here do' : 'version does'} not record them)` +
      (outputs.status === 'one-side-unavailable' ? `\n  - ${outputs.unavailable === 'baseline' ? 'Candidate' : 'Baseline'}: ${show(outputs.unavailable === 'baseline' ? outputs.after : outputs.before)}` : '');
  const provenanceLine = provenance.state === 'identical-bytes' ? 'The artifacts are byte-identical.'
    : provenance.state === 'content-identical' ? 'Parsed content is identical; only formatting differs, so the artifact hashes differ.'
      : fieldsMatch ? 'Compared fields match; artifact hashes differ. The artifacts differ in content that this comparison does not inspect.'
        : null;
  return ['## Signature and flags', [
    `- ZKIR version: ${version.before} → ${version.after} (${status(version.changed)})`,
    `- Communications commitment: ${commitment.before} → ${commitment.after} (${status(commitment.changed)})`,
    inputLine, outputLine,
  ].join('\n'), ...(provenanceLine ? [provenanceLine] : [])];
}

export function alignmentDescription({method, fallback, sections = {anchors: 0, positional: 0}}) {
  const anchored = sections.anchors ? ` Aligned on ${sections.anchors} instructions that occur once on each side.` : '';
  if (fallback) {
    return `approximate: positional fallback (alignment cell limit exceeded) in ${sections.positional} section(s).${anchored}`;
  }
  return method === 'anchored'
    ? `longest common subsequence between anchors.${anchored}` : 'longest common subsequence';
}

function lintLines(baseline, candidate, comparison) {
  const describe = lint => !lint ? 'unavailable'
    : lint.status === 'skipped' ? 'not run (partial decode)'
      : `${lint.counts.warning} warnings, ${lint.counts.info} notes` + (lint.accepted?.length ? `, ${lint.accepted.length} accepted` : '');
  const lines = [`- Baseline: ${describe(baseline.lint)}`, `- Candidate: ${describe(candidate.lint)}`];
  const unmatched = candidate.lint?.unmatched ?? [];
  for (const entry of unmatched.slice(0, 20)) {
    lines.push(`- No match in ${escapeMarkdown(candidate.artifact.name)} for ${escapeMarkdown(describeSelector(entry))}.`);
  }
  if (unmatched.length > 20) lines.push(`- ${unmatched.length - 20} more unmatched entries are in the JSON report.`);
  const added = comparison.lint?.newFindings;
  if (added?.length) {
    lines.push(`- New in candidate (${added.length}):`,
      ...added.slice(0, 20).map(finding => `  - ${finding.severity}: ${escapeMarkdown(finding.message)}`));
    if (added.length > 20) lines.push(`  - …and ${added.length - 20} more. The JSON export lists every finding.`);
  } else if (added) lines.push('- No new findings in the candidate.');
  return ['## Lint', 'Values that never reach a constraint, assertion, impact or output. These are review candidates, not confirmed bugs.',
    lines.join('\n')];
}

function provingSizeLine(baseline, candidate, {provingSize}) {
  if (provingSize) {
    const {before, after, delta, domainFactor} = provingSize;
    const change = delta === 0 ? 'unchanged' : delta > 0 ? `proving domain ×${domainFactor}` : `proving domain ÷${1 / domainFactor}`;
    return `- Circuit size: k ${before} → ${after} (${change}; read from the verifier keys)\n`;
  }
  if (![baseline, candidate].some(side => describeProvingSize(side.provingSize))) return '';
  const sides = [baseline, candidate].map(side => sizeProblem(side.provingSize) ?? `k = ${side.provingSize.k}`);
  return `- Circuit size not compared: ${sides.map(escapeMarkdown).join(' → ')}\n`;
}

export function comparisonMarkdown(baseline, candidate, comparison) {
  const {changes, histogramDelta, counts, fallback} = comparison;
  const detail = changes.slice(0, 100).map(({beforeIndex, afterIndex}) => {
    const before = baseline.data.instructions[beforeIndex], after = candidate.data.instructions[afterIndex];
    const title = [before && `Baseline #${beforeIndex}`, after && `Candidate #${afterIndex}`].filter(Boolean).join(' · ');
    return `### ${title}\n\nBaseline\n\n${codeBlock(before)}\n\nCandidate\n\n${codeBlock(after)}`;
  });
  const largestDelta = histogramDelta.reduce((max, row) => Math.max(max, Math.abs(row.delta)), 1);
  const rows = histogramDelta.slice(0, 100).map(({opcode, before, after, delta}) =>
    `| ${escapeMarkdown(opcode.slice(0, 120))}${opcode.length > 120 ? '…' : ''} | ${before} | ${after} | ${delta} | ${delta < 0 ? "−" : "+"}${"█".repeat(Math.max(1, Math.round(12 * Math.abs(delta) / largestDelta)))} |`);
  const coverage = [baseline, candidate].map(({decoder, diagnostics}) =>
    `${decoder.status} (${diagnostics.length} diagnostics; schema ${decoder.revision})`).join(' → ');
  return [
    '# Circuit comparison',
    `**${escapeMarkdown(baseline.artifact.name)} → ${escapeMarkdown(candidate.artifact.name)}**`,
    `- Instructions: ${baseline.summary.instructions} → ${candidate.summary.instructions}\n` +
      `- ZKIR: ${baseline.artifact.zkirVersion} → ${candidate.artifact.zkirVersion}\n` +
      `- Baseline SHA-256: \`${baseline.artifact.sha256}\` (${baseline.artifact.bytes} bytes)\n` +
      `- Candidate SHA-256: \`${candidate.artifact.sha256}\` (${candidate.artifact.bytes} bytes)\n` +
      `- Decoder coverage: ${coverage}\n` +
      `- Cirsie ${baseline.decoder.version}, schema version ${schemaVersion}\n` +
      `- Comparison: ${alignmentDescription(comparison)}\n` +
      provingSizeLine(baseline, candidate, comparison) +
      `- Matched: ${counts.matched} · Added: ${counts.added} · Removed: ${counts.removed} · Positional differences: ${counts.positionalDifferences}`,
    'Matches compare parsed JSON, preserving array order and identifier spelling. Position-based results can include shifted instructions. This structural comparison makes no claim about equivalence or proof cost.',
    ...metadataLines(comparison),
    ...lintLines(baseline, candidate, comparison),
    '## Opcode counts\n\n| Opcode | Baseline | Candidate | Change | Relative change |\n| --- | ---: | ---: | ---: | --- |\n' +
      (rows.join('\n') || '| No count changes | | | | |') +
      (histogramDelta.length > 100 ? '\n\nShowing the first 100 opcode changes.' : ''),
    `## Changed instructions\n\n${detail.join('\n\n') || 'No instruction differences.'}` +
      (changes.length > 100 ? `\n\nShowing the first 100 of ${changes.length} instruction differences. The JSON export lists every difference.` : ''),
  ].join('\n\n') + '\n';
}
