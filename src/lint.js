import {canonicalJson} from './compare.js';

// Structural lint: values that never reach a constraint, assertion, impact or output.
// These are candidates for review, not proofs of a bug. Cirsie does not model the arithmetic,
// so a value that only reaches a sink through a hash or selector still counts as anchored.

/**
 * @typedef {{code: string, severity: 'warning'|'info', message: string, instructionIndex?: number,
 *   input?: string, consumers: number}} Finding
 * @typedef {{status: 'complete'|'skipped', reason?: string, sinks: number,
 *   counts: {warning: number, info: number}, findings: Finding[]}} Lint
 */

const sinkWords = 'a constraint, assertion, impact or output';

/** A sink binds values into the proof: a known instruction that defines nothing. */
export const isSink = row => row.decoded === true && row.definitions.length === 0;

/** @returns {Lint} */
export function lintAnalysis({instructions, edges, data, decoder}) {
  const empty = {sinks: 0, counts: {warning: 0, info: 0}, findings: []};
  // Missing edges would turn into false findings, so a partial decode is not linted.
  const partial = decoder ? decoder.status !== 'complete' : instructions.some(row => !row.decoded || row.operands.some(operand => operand.issue));
  if (partial) {
    return {status: 'skipped', reason: 'partial_decode', ...empty};
  }
  const incoming = new Map(), consumers = new Map();
  for (const {source, target} of edges) {
    if (!incoming.has(target)) incoming.set(target, []);
    incoming.get(target).push(source);
    consumers.set(source, (consumers.get(source) ?? 0) + 1);
  }
  const sinks = instructions.filter(isSink).map(row => String(row.index));
  // Walk backwards from every sink. Mark every producer reachable in the decoded graph.
  const anchored = new Set(sinks), queue = [...sinks];
  while (queue.length) {
    for (const source of incoming.get(queue.pop()) ?? []) {
      if (!anchored.has(source)) { anchored.add(source); queue.push(source); }
    }
  }

  /** @type {Finding[]} */
  const findings = [];
  const indexed = data.version.major === 2;
  data.inputs.forEach((input, position) => {
    const name = indexed ? String(position) : input?.name;
    if (typeof name !== 'string') return;
    const id = `input:${name}`, count = consumers.get(id) ?? 0;
    const label = indexed ? `Input ${position}` : `Input ${name}`;
    if (!count) {
      findings.push({code: 'unused_input', severity: 'warning', input: name, consumers: 0,
        message: `${label} is never read. Check whether the circuit should use it.`});
    } else if (!anchored.has(id)) {
      findings.push({code: 'unconstrained_input', severity: 'warning', input: name, consumers: count,
        message: `${label} is read, but nothing it feeds reaches ${sinkWords}. Constrain it or remove it.`});
    }
  });
  for (const row of instructions) {
    const id = String(row.index);
    if (isSink(row) || anchored.has(id)) continue;
    const count = consumers.get(id) ?? 0;
    if (row.opcode === 'private_input') {
      findings.push({code: 'unconstrained_witness', severity: 'warning', instructionIndex: row.index, consumers: count,
        message: `Private input #${row.index} never reaches ${sinkWords}. Constrain it or remove it.`});
    } else {
      findings.push({code: count ? 'no_effect' : 'unused_result', severity: 'info', instructionIndex: row.index,
        consumers: count, message: count
          ? `#${row.index} ${row.opcode} feeds ${count} instruction${count === 1 ? '' : 's'}, but none of them reach ${sinkWords}.`
          : `The result of #${row.index} ${row.opcode} is never read.`});
    }
  }
  const counts = {warning: 0, info: 0};
  for (const finding of findings) counts[finding.severity]++;
  return {status: 'complete', sinks: sinks.length, counts, findings};
}

/** Match findings by named input or exact instruction content, including rows moved between builds. */
export function newFindings(before, after, beforeRows, afterRows) {
  if (before.status !== 'complete' || after.status !== 'complete') return null;
  const key = (finding, rows) => finding.input !== undefined
    ? JSON.stringify([finding.code, 'input', finding.input])
    : JSON.stringify([finding.code, 'instruction', rows ? canonicalJson(rows[finding.instructionIndex]) : finding.instructionIndex]);
  const remaining = new Map();
  for (const finding of before.findings) {
    const id = key(finding, beforeRows);
    remaining.set(id, (remaining.get(id) ?? 0) + 1);
  }
  return after.findings.filter(finding => {
    const id = key(finding, afterRows), count = remaining.get(id) ?? 0;
    if (!count) return true;
    remaining.set(id, count - 1);
    return false;
  });
}
