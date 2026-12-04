import {applyConfig} from './config.js';
import {readProjectConfig} from './config-node.js';
// Model Context Protocol server over stdio: newline-delimited JSON-RPC 2.0.
// Tools return compact, bounded JSON so an agent can inspect large circuits without flooding its context.
import {compareArtifacts} from './analysis.js';
import {loadArtifact, parseIndex} from './cli.js';
import {trace} from './trace.js';

export const protocolVersions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const pathProperty = description => ({type: 'string', description});
const artifactPath = pathProperty('Path to a .zkir artifact, absolute or relative to the server working directory.');
const tools = [
  {name: 'analyze_zkir', title: 'Analyze ZKIR artifact',
    description: 'Summarize a compiled Midnight ZKIR circuit: version, inputs, opcode counts, decoder coverage, diagnostics and lint counts.',
    inputSchema: {type: 'object', properties: {path: artifactPath}, required: ['path']}},
  {name: 'lint_zkir', title: 'Lint ZKIR artifact',
    description: 'List inputs and instructions whose values never reach a constraint, assertion, impact or output. Each finding identifies a structural review candidate.',
    inputSchema: {type: 'object', properties: {path: artifactPath,
      limit: {type: 'integer', minimum: 1, maximum: 500, default: 100}}, required: ['path']}},
  {name: 'compare_zkir', title: 'Compare two ZKIR builds',
    description: 'Compare a baseline and candidate build of the same circuit: instruction changes, opcode count deltas, signature changes and new lint findings.',
    inputSchema: {type: 'object', properties: {baseline: artifactPath, candidate: artifactPath,
      limit: {type: 'integer', minimum: 0, maximum: 500, default: 50, description: 'Maximum instruction changes to list.'}},
    required: ['baseline', 'candidate']}},
  {name: 'trace_zkir', title: 'Trace ZKIR dependencies',
    description: 'Follow data flow from one instruction: backward to what it depends on, or forward to what depends on it.',
    inputSchema: {type: 'object', properties: {path: artifactPath,
      instruction: {type: 'integer', minimum: 0, description: 'Instruction index.'},
      direction: {type: 'string', enum: ['backward', 'forward'], default: 'backward'},
      depth: {type: 'integer', minimum: 1, maximum: 20, default: 2},
      limit: {type: 'integer', minimum: 1, maximum: 500, default: 100}}, required: ['path', 'instruction']}},
  {name: 'find_instructions', title: 'Find ZKIR instructions',
    description: 'Find instructions by opcode and/or an identifier they read or define (for example %x.0). Returns raw instructions.',
    inputSchema: {type: 'object', properties: {path: artifactPath, opcode: {type: 'string'},
      identifier: {type: 'string'}, limit: {type: 'integer', minimum: 1, maximum: 200, default: 50}}, required: ['path']}},
  {name: 'get_instruction', title: 'Get one ZKIR instruction',
    description: 'Return one instruction with its decoded operands, producers, consumers and any diagnostics or lint findings.',
    inputSchema: {type: 'object', properties: {path: artifactPath, instruction: {type: 'integer', minimum: 0}},
      required: ['path', 'instruction']}},
].map(tool => ({...tool, annotations: {readOnlyHint: true, openWorldHint: false}}));

const clamp = (value, fallback, maximum) => Number.isInteger(value) && value >= 0 ? Math.min(value, maximum) : fallback;

function summary(analysis) {
  const {artifact, decoder, summary: facts, diagnostics, lint} = analysis;
  return {artifact, decoder: {status: decoder.status, revision: decoder.revision,
    decodedInstructions: decoder.decodedInstructions, totalInstructions: decoder.totalInstructions},
  inputs: facts.inputs, outputs: facts.outputs, instructions: facts.instructions, edges: analysis.edges.length,
  communicationsCommitment: facts.communicationsCommitment, opcodes: facts.opcodes,
  diagnostics: {count: diagnostics.length, first: diagnostics.slice(0, 20)},
  lint: {status: lint.status, ...(lint.reason ? {reason: lint.reason} : {}), counts: lint.counts, sinks: lint.sinks,
    ...(lint.accepted ? {acceptedCount: lint.accepted.length, unmatched: lint.unmatched.slice(0, 100), unmatchedCount: lint.unmatched.length} : {})}};
}

function describeRow(analysis, index) {
  return index === null ? null : {index, opcode: analysis.instructions[index].opcode, raw: analysis.instructions[index].raw};
}

export function createToolRunner({cwd = process.cwd(), version = '0.0.0'} = {}) {
  return async function call(name, args = {}) {
    let policy;
    const load = async file => {
      if (typeof file !== 'string' || !file) throw new TypeError('path must be a non-empty string.');
      policy ??= readProjectConfig(cwd);
      const [analysis, config] = await Promise.all([loadArtifact(file, {cwd, version}), policy]);
      return applyConfig(analysis, config);
    };
    switch (name) {
      case 'analyze_zkir':
        return summary(await load(args.path));
      case 'lint_zkir': {
        const analysis = await load(args.path);
        const limit = clamp(args.limit, 100, 500);
        const {lint} = analysis;
        return {artifact: analysis.artifact.name, status: lint.status, ...(lint.reason ? {reason: lint.reason} : {}),
          counts: lint.counts, sinks: lint.sinks, findings: lint.findings.slice(0, limit),
          ...(lint.accepted ? {accepted: lint.accepted.slice(0, limit), acceptedCount: lint.accepted.length,
            unmatched: lint.unmatched.slice(0, limit), unmatchedCount: lint.unmatched.length} : {}),
          omitted: Math.max(0, lint.findings.length - limit)};
      }
      case 'compare_zkir': {
        const [baseline, candidate] = await Promise.all([load(args.baseline), load(args.candidate)]);
        const comparison = compareArtifacts(baseline, candidate);
        const limit = clamp(args.limit, 50, 500);
        return {baseline: baseline.artifact.name, candidate: candidate.artifact.name,
          instructions: {before: baseline.summary.instructions, after: candidate.summary.instructions},
          counts: comparison.counts, method: comparison.method, approximate: Boolean(comparison.fallback),
          provenance: comparison.provenance, metadata: comparison.metadata, histogramDelta: comparison.histogramDelta,
          ...(baseline.lint.unmatched || candidate.lint.unmatched ? {unmatched: {
            baseline: baseline.lint.unmatched?.slice(0, 100) ?? [], candidate: candidate.lint.unmatched?.slice(0, 100) ?? []},
            unmatchedCount: {baseline: baseline.lint.unmatched?.length ?? 0, candidate: candidate.lint.unmatched?.length ?? 0}} : {}),
          newLintFindings: comparison.lint.newFindings, fieldsMatch: comparison.fieldsMatch,
          changes: comparison.changes.slice(0, limit).map(({beforeIndex, afterIndex}) => ({
            before: describeRow(baseline, beforeIndex), after: describeRow(candidate, afterIndex)})),
          omittedChanges: Math.max(0, comparison.changes.length - limit)};
      }
      case 'trace_zkir': {
        const analysis = await load(args.path);
        return trace(analysis, parseIndex(args.instruction), {
          direction: args.direction === 'forward' ? 'forward' : 'backward',
          depth: clamp(args.depth, 2, 20) || 1, limit: clamp(args.limit, 100, 500) || 1});
      }
      case 'find_instructions': {
        const analysis = await load(args.path);
        const limit = clamp(args.limit, 50, 200) || 1;
        const matches = analysis.instructions.filter(row =>
          (!args.opcode || row.opcode === args.opcode) &&
          (!args.identifier || row.definitions.includes(args.identifier) ||
            row.operands.some(operand => operand.value === args.identifier)));
        return {artifact: analysis.artifact.name, total: matches.length,
          instructions: matches.slice(0, limit).map(row => ({index: row.index, opcode: row.opcode, raw: row.raw}))};
      }
      case 'get_instruction': {
        const analysis = await load(args.path);
        const index = parseIndex(args.instruction);
        const row = analysis.instructions[index];
        if (!row) throw new RangeError(`Instruction ${index} does not exist. The artifact has ${analysis.instructions.length} instructions.`);
        const id = String(index);
        return {index, opcode: row.opcode, raw: row.raw, decoded: row.decoded, operands: row.operands,
          definitions: row.definitions,
          producers: analysis.edges.filter(edge => edge.target === id).map(({source, label, field}) => ({source, label, field})),
          consumers: analysis.edges.filter(edge => edge.source === id).slice(0, 200).map(({target, label, field}) => ({target, label, field})),
          diagnostics: analysis.diagnostics.filter(diagnostic => diagnostic.instructionIndex === index),
          ...(analysis.lint.accepted ? {accepted: analysis.lint.accepted.filter(f => f.instructionIndex === index)} : {}),
          lint: analysis.lint.findings.filter(finding => finding.instructionIndex === index)};
      }
      default:
        throw Object.assign(new Error(`Unknown tool ${name}.`), {rpc: -32602});
    }
  };
}

/** Returns a handler from one JSON-RPC message to its response, or undefined for notifications. */
export function createMcpHandler(options = {}) {
  const call = createToolRunner(options);
  const version = options.version ?? '0.0.0';
  return async function handle(message) {
    const reply = result => ({jsonrpc: '2.0', id: message.id, result});
    const fail = (code, text) => ({jsonrpc: '2.0', id: message?.id ?? null, error: {code, message: text}});
    if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') return fail(-32600, 'Invalid request.');
    const notification = message.id === undefined;
    switch (message.method) {
      case 'initialize': {
        const requested = message.params?.protocolVersion;
        return reply({protocolVersion: protocolVersions.includes(requested) ? requested : protocolVersions[0],
          capabilities: {tools: {listChanged: false}},
          serverInfo: {name: 'cirsie', title: 'Cirsie ZKIR inspector', version},
          instructions: 'Read-only structural tools for compiled Midnight ZKIR circuits (.zkir). Start with analyze_zkir, then lint_zkir or compare_zkir. Cirsie does not verify proofs or semantic equivalence.'});
      }
      case 'ping':
        return notification ? undefined : reply({});
      case 'tools/list':
        return reply({tools});
      case 'tools/call': {
        const {name, arguments: args} = message.params ?? {};
        if (!tools.some(tool => tool.name === name)) return fail(-32602, `Unknown tool ${name}.`);
        try {
          const result = await call(name, args ?? {});
          return reply({content: [{type: 'text', text: JSON.stringify(result)}], structuredContent: result});
        } catch (error) {
          // Tool failures are results the agent can read and correct, not protocol errors.
          return reply({content: [{type: 'text', text: error.message}], isError: true});
        }
      }
      default:
        if (notification) return undefined;
        return fail(-32601, `Method ${message.method} is not supported.`);
    }
  };
}

/** Serves MCP on the given streams until input ends. */
export function serveMcp({input = process.stdin, output = process.stdout, ...options} = {}) {
  const handle = createMcpHandler(options);
  let buffer = '', pending = Promise.resolve();
  const send = response => { if (response) output.write(JSON.stringify(response) + '\n'); };
  return new Promise(resolve => {
    input.setEncoding('utf8');
    input.on('data', chunk => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch {
          send({jsonrpc: '2.0', id: null, error: {code: -32700, message: 'Parse error.'}});
          continue;
        }
        // Responses keep request order.
        pending = pending.then(() => handle(message)).then(send);
      }
    });
    input.on('end', () => { pending.then(resolve); });
  });
}
