// Model Context Protocol server over stdio: newline-delimited JSON-RPC 2.0.
// Tools return compact, bounded JSON so an agent can inspect large circuits without flooding its context.
import {once} from 'node:events';
import {compareArtifacts} from './analysis.js';
import path from 'node:path';
import {createAnalysisCache} from './artifact-cache.js';
import {readProvingSize} from './keys-node.js';
import {applyConfig} from './config.js';
import {readProjectConfig} from './config-node.js';
import {trace} from './trace.js';

const modernVersion = '2026-07-28';
const legacyVersions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
export const protocolVersions = [modernVersion, ...legacyVersions];

const pathProperty = description => ({type: 'string', minLength: 1, description});
const artifactPath = pathProperty('Path to a .zkir artifact, absolute or relative to the server working directory.');
const tools = [
  {name: 'analyze_zkir', title: 'Analyze ZKIR artifact',
    description: 'Summarize a compiled Midnight ZKIR circuit: version, inputs, opcode counts, decoder coverage, diagnostics, lint counts and, when the compiler wrote keys/<circuit>.verifier beside the zkir folder, the circuit size k read from that key.',
    inputSchema: {type: 'object', properties: {path: artifactPath}, required: ['path']}},
  {name: 'lint_zkir', title: 'Lint ZKIR artifact',
    description: 'List inputs and instructions whose values never reach a constraint, assertion, impact or output. Each finding identifies a structural review candidate.',
    inputSchema: {type: 'object', properties: {path: artifactPath,
      limit: {type: 'integer', minimum: 1, maximum: 500, default: 100}}, required: ['path']}},
  {name: 'compare_zkir', title: 'Compare two ZKIR builds',
    description: 'Compare a baseline and candidate build of the same circuit: instruction changes, opcode count deltas, signature changes, new lint findings and the change in circuit size k when both builds have verifier keys.',
    inputSchema: {type: 'object', properties: {baseline: artifactPath, candidate: artifactPath,
      limit: {type: 'integer', minimum: 0, maximum: 500, default: 50, description: 'Maximum instruction changes and new findings to list.'}},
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

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

class ToolArgumentError extends Error {}

// The six published schemas use string, integer and enum fields. Validate those same definitions at the call boundary.
function validateArguments({properties, required}, args) {
  if (!record(args)) throw new ToolArgumentError('Tool arguments must be an object.');
  for (const key of required) {
    if (!Object.hasOwn(args, key)) throw new ToolArgumentError(`Missing required argument: ${key}.`);
  }
  for (const [key, spec] of Object.entries(properties)) {
    if (!Object.hasOwn(args, key)) continue;
    const value = args[key];
    if (spec.type === 'string' && (typeof value !== 'string' || value.length < (spec.minLength ?? 0))) {
      throw new ToolArgumentError(`${key} must be a ${spec.minLength ? 'non-empty ' : ''}string.`);
    }
    if (spec.enum && !spec.enum.includes(value)) throw new ToolArgumentError(`${key} must be one of: ${spec.enum.join(', ')}.`);
    if (spec.type === 'integer') {
      if (!Number.isInteger(value)) throw new ToolArgumentError(`${key} must be an integer.`);
      if (value < spec.minimum) throw new ToolArgumentError(`${key} must be at least ${spec.minimum}.`);
      if (value > spec.maximum) throw new ToolArgumentError(`${key} must be at most ${spec.maximum}.`);
    }
  }
}

function summary(analysis) {
  const {artifact, decoder, summary: facts, diagnostics, lint} = analysis;
  return {artifact, decoder: {status: decoder.status, revision: decoder.revision,
    decodedInstructions: decoder.decodedInstructions, totalInstructions: decoder.totalInstructions},
  inputs: facts.inputs, inputCount: facts.inputs.length, outputs: facts.outputs, outputCount: facts.outputs?.length ?? null,
  instructions: facts.instructions, edges: analysis.edges.length,
  communicationsCommitment: facts.communicationsCommitment, opcodes: facts.opcodes,
  diagnostics: {count: diagnostics.length, first: diagnostics.slice(0, 20)},
  provingSize: analysis.provingSize ?? {status: 'missing'},
  lint: {status: lint.status, ...(lint.reason ? {reason: lint.reason} : {}), counts: lint.counts, sinks: lint.sinks,
    ...(lint.accepted ? {acceptedCount: lint.accepted.length, unmatched: lint.unmatched.slice(0, 100), unmatchedCount: lint.unmatched.length} : {})}};
}

function describeRow(analysis, index) {
  return index === null ? null : {index, opcode: analysis.instructions[index].opcode, raw: analysis.instructions[index].raw};
}

export function createToolRunner({cwd = process.cwd(), version = '0.0.0', analyze} = {}) {
  const loadRaw = createAnalysisCache({cwd, version, analyze});
  return async function call(name, args = {}) {
    const tool = tools.find(tool => tool.name === name);
    if (!tool) throw Error('Unknown tool.');
    validateArguments(tool.inputSchema, args);
    let policy;
    const load = async file => {
      policy ??= readProjectConfig(cwd);
      const [analysis, config] = await Promise.all([loadRaw(file), policy]);
      return {...applyConfig(analysis, config), provingSize: await readProvingSize(path.resolve(cwd, file))};
    };
    switch (name) {
      case 'analyze_zkir':
        return summary(await load(args.path));
      case 'lint_zkir': {
        const analysis = await load(args.path);
        const limit = args.limit ?? 100;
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
        const limit = args.limit ?? 50;
        return {baseline: baseline.artifact.name, candidate: candidate.artifact.name,
          instructions: {before: baseline.summary.instructions, after: candidate.summary.instructions},
          counts: comparison.counts, method: comparison.method, approximate: Boolean(comparison.fallback),
          provenance: comparison.provenance, metadata: comparison.metadata, histogramDelta: comparison.histogramDelta,
          provingSize: {baseline: baseline.provingSize, candidate: candidate.provingSize, change: comparison.provingSize},
          ...(baseline.lint.unmatched || candidate.lint.unmatched ? {unmatched: {
            baseline: baseline.lint.unmatched?.slice(0, 100) ?? [], candidate: candidate.lint.unmatched?.slice(0, 100) ?? []},
            unmatchedCount: {baseline: baseline.lint.unmatched?.length ?? 0, candidate: candidate.lint.unmatched?.length ?? 0}} : {}),
          newLintFindings: comparison.lint.newFindings?.slice(0, limit) ?? null,
          newLintFindingCount: comparison.lint.newFindings?.length ?? null, fieldsMatch: comparison.fieldsMatch,
          changes: comparison.changes.slice(0, limit).map(({beforeIndex, afterIndex}) => ({
            before: describeRow(baseline, beforeIndex), after: describeRow(candidate, afterIndex)})),
          omittedChanges: Math.max(0, comparison.changes.length - limit)};
      }
      case 'trace_zkir': {
        const analysis = await load(args.path);
        const traversal = trace(analysis, args.instruction, {direction: args.direction, depth: args.depth ?? 2, limit: args.limit ?? 100});
        return {...traversal, nodeCount: traversal.nodes.length, edgeCount: traversal.edges.length};
      }
      case 'find_instructions': {
        const analysis = await load(args.path);
        const limit = args.limit ?? 50;
        const matches = analysis.instructions.filter(row =>
          (!args.opcode || row.opcode === args.opcode) &&
          (!args.identifier || row.definitions.includes(args.identifier) ||
            row.operands.some(operand => operand.value === args.identifier)));
        return {artifact: analysis.artifact.name, total: matches.length,
          instructions: matches.slice(0, limit).map(row => ({index: row.index, opcode: row.opcode, raw: row.raw}))};
      }
      case 'get_instruction': {
        const analysis = await load(args.path);
        const index = args.instruction;
        const row = analysis.instructions[index];
        if (!row) throw new RangeError(`Instruction ${index} does not exist. The artifact has ${analysis.instructions.length} instructions.`);
        const id = String(index);
        const producers = analysis.edges.filter(edge => edge.target === id);
        const consumers = analysis.edges.filter(edge => edge.source === id);
        return {index, opcode: row.opcode, raw: row.raw, decoded: row.decoded, operands: row.operands,
          definitions: row.definitions,
          producerCount: producers.length, consumerCount: consumers.length,
          producers: producers.slice(0, 200).map(({source, label, field}) => ({source, label, field})),
          consumers: consumers.slice(0, 200).map(({target, label, field}) => ({target, label, field})),
          diagnostics: analysis.diagnostics.filter(diagnostic => diagnostic.instructionIndex === index),
          ...(analysis.lint.accepted ? {accepted: analysis.lint.accepted.filter(f => f.instructionIndex === index)} : {}),
          lint: analysis.lint.findings.filter(finding => finding.instructionIndex === index)};
      }
    }
  };
}

// Check the size while serializing: a long policy reason can appear on hundreds of findings.
const maxContentBytes = 24 * 1024;
const tooLarge = Symbol('content limit');
function smallJson(value) {
  let remaining = maxContentBytes;
  try {
    const text = JSON.stringify(value, (key, item) => {
      remaining -= key.length + (typeof item === 'string' ? item.length : 1);
      if (remaining < 0) throw tooLarge;
      return item;
    });
    if (Buffer.byteLength(text) <= maxContentBytes) return text;
  } catch (error) { if (error !== tooLarge) throw error; }
}

function preview(value, maxItems, maxText) {
  if (typeof value === 'string') return value.length > maxText ? value.slice(0, maxText) + '…' : value;
  if (Array.isArray(value)) return value.slice(0, maxItems).map(item => preview(item, maxItems, maxText));
  if (!record(value)) return value;
  return Object.fromEntries(Object.entries(value).slice(0, 32).map(([key, item]) => [key, preview(item, maxItems, maxText)]));
}

function toolContent(result) {
  let structuredContent = result;
  let text = smallJson(result);
  for (const maxItems of [24, 6, 1]) {
    if (text !== undefined) break;
    const maxText = 256;
    structuredContent = {...preview(result, maxItems, maxText), contextPreview: {
      maxItemsPerList: maxItems, maxFieldsPerObject: 32, maxStringLength: maxText,
      message: 'Showing a shortened preview. Inspect the artifact locally for complete values.'}};
    if (Array.isArray(result.nodes) && Array.isArray(result.edges)) {
      const kept = new Set(structuredContent.nodes.map(n => n.id));
      structuredContent.edges = structuredContent.edges.filter(e => kept.has(e.source) && kept.has(e.target));
      structuredContent.truncated = true;
    }
    text = smallJson(structuredContent);
  }
  if (text === undefined) {
    structuredContent = {contextPreview: {message: 'The result exceeds the context limit. Inspect the artifact locally.'}};
    text = JSON.stringify(structuredContent);
  }
  return {content: [{type: 'text', text}], structuredContent};
}

const validId = id => typeof id === 'string' || Number.isInteger(id);
const namespace = 'io.modelcontextprotocol/';
const modernFields = ['protocolVersion', 'clientCapabilities', 'clientInfo', 'logLevel'].map(key => namespace + key);
const cacheHints = {ttlMs: 300_000, cacheScope: 'public'};
const logLevels = new Set(['debug', 'info', 'notice', 'warning', 'error', 'critical', 'alert', 'emergency']);
function validCapabilities(capabilities) {
  if (!record(capabilities)) return false;
  for (const key of ['roots', 'sampling', 'elicitation', 'experimental', 'extensions']) {
    if (key in capabilities && !record(capabilities[key])) return false;
  }
  for (const group of [capabilities.experimental, capabilities.extensions]) {
    if (group && !Object.values(group).every(record)) return false;
  }
  for (const group of [[capabilities.sampling, 'tools', 'context'], [capabilities.elicitation, 'form', 'url']]) {
    const [settings, ...keys] = group;
    if (settings && !keys.every(key => !(key in settings) || record(settings[key]))) return false;
  }
  return true;
}
function rpcError(id, code, message, data) {
  return {jsonrpc: '2.0', ...(validId(id) ? {id} : {}), error: {code, message, ...(data ? {data} : {})}};
}

/** Returns a handler from one JSON-RPC message to its response, or undefined for notifications. */
export function createMcpHandler(options = {}) {
  const call = createToolRunner(options);
  const version = options.version ?? '0.0.0';
  const serverInfo = {name: 'cirsie', title: 'Cirsie ZKIR inspector', version};
  const resultMeta = {[namespace + 'serverInfo']: serverInfo};
  const instructions = 'Inspect compiled Midnight circuits locally. Start with analyze_zkir, then lint_zkir or compare_zkir.';
  let legacyVersion;
  const hasModernFields = meta => record(meta) && modernFields.some(key => Object.hasOwn(meta, key));
  async function handleOne(message) {
    const fail = (code, text, data) => rpcError(message?.id, code, text, data);
    if (!record(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') return fail(-32600, 'Invalid request.');
    if (!Object.hasOwn(message, 'id')) return undefined;
    if (!validId(message.id)) return fail(-32600, 'A request ID must be a string or integer.');
    const params = message.params;
    if (params !== undefined && !record(params)) return fail(-32602, 'Request parameters must be an object.');
    const meta = params?._meta;
    if (meta !== undefined && !record(meta)) return fail(-32602, '_meta must be an object.');
    const modern = hasModernFields(meta) || message.method === 'server/discover' || (!legacyVersion && message.method !== 'initialize');
    if (modern) {
      const revision = meta?.[namespace + 'protocolVersion'];
      const capabilities = meta?.[namespace + 'clientCapabilities'];
      if (typeof revision !== 'string' || !record(capabilities)) return fail(-32602, 'Modern requests need a protocolVersion string and clientCapabilities object in _meta.');
      if (revision !== modernVersion) {
        if (legacyVersions.includes(revision)) return fail(-32602, 'This legacy protocol version requires an initialize handshake.');
        return fail(-32022, 'Unsupported protocol version', {supported: protocolVersions, requested: revision});
      }
      const info = meta[namespace + 'clientInfo'];
      if (!validCapabilities(capabilities)) return fail(-32602, 'Invalid client capability settings.');
      if (info !== undefined && (!record(info) || typeof info.name !== 'string' || typeof info.version !== 'string')) {
        return fail(-32602, 'clientInfo must contain a name and version.');
      }
      if (namespace + 'logLevel' in meta && !logLevels.has(meta[namespace + 'logLevel'])) return fail(-32602, 'Invalid log level.');
    }
    const reply = result => ({jsonrpc: '2.0', id: message.id, result: modern ? {resultType: 'complete', _meta: resultMeta, ...result} : result});
    switch (message.method) {
      case 'server/discover':
        return reply({supportedVersions: protocolVersions, capabilities: {tools: {}}, instructions, ...cacheHints});
      case 'initialize': {
        if (modern) return fail(-32601, 'Use server/discover with this protocol revision.');
        if (typeof params?.protocolVersion !== 'string') return fail(-32602, 'initialize needs a protocolVersion string.');
        legacyVersion = legacyVersions.includes(params.protocolVersion) ? params.protocolVersion : legacyVersions[0];
        return reply({protocolVersion: legacyVersion, capabilities: {tools: {listChanged: false}}, serverInfo, instructions});
      }
      case 'ping':
        return modern ? fail(-32601, 'ping is unavailable in this revision.') : reply({});
      case 'tools/list':
        if (params?.cursor !== undefined) return fail(-32602, 'Unknown tool list cursor.');
        return reply({tools, ...(modern ? cacheHints : {})});
      case 'tools/call': {
        const {name, arguments: args} = params ?? {};
        if (typeof name !== 'string' || (args !== undefined && !record(args))) {
          return fail(-32602, 'tools/call needs a tool name and an optional arguments object.');
        }
        if (!tools.some(tool => tool.name === name)) return fail(-32602, `Unknown tool ${name.slice(0, 120)}.`);
        try {
          return reply(toolContent(await call(name, args)));
        } catch (error) {
          if (!modern && legacyVersion < '2025-11-25' && error instanceof ToolArgumentError) return fail(-32602, error.message);
          return reply({content: [{type: 'text', text: String(error?.message ?? error).slice(0, 1024)}], isError: true});
        }
      }
      default:
        return fail(-32601, `Method ${message.method.slice(0, 120)} is not supported.`);
    }
  }
  return async message => {
    if (!Array.isArray(message)) return handleOne(message);
    // Only the March 2025 revision required JSON-RPC batch reception.
    if (legacyVersion !== '2025-03-26' || !message.length ||
        message.some(item => item?.method === 'initialize' || hasModernFields(item?.params?._meta))) {
      return rpcError(undefined, -32600, 'Invalid batch for this protocol version.');
    }
    const responses = [];
    for (const item of message) {
      const response = await handleOne(item);
      if (response) responses.push(response);
    }
    return responses.length ? responses : undefined;
  };
}

/** Serves MCP on the given streams until input ends. */
export function serveMcp({input = process.stdin, output = process.stdout, ...options} = {}) {
  const handle = createMcpHandler(options);
  const outstanding = new Map();
  let buffer = '', pending = Promise.resolve();
  const send = async response => {
    if (response && !output.write(JSON.stringify(response) + '\n')) await once(output, 'drain');
  };
  function dispatch(message) {
    if (record(message) && message.jsonrpc === '2.0' && !Object.hasOwn(message, 'id') && message.method === 'notifications/cancelled') {
      const request = outstanding.get(message.params?.requestId);
      if (request && request.method !== 'initialize') request.cancelled = true;
      return;
    }
    const id = message?.id;
    if (outstanding.has(id)) {
      pending = pending.then(() => send(rpcError(id, -32600, 'Request ID already in use.')));
      return;
    }
    const request = {method: message?.method, cancelled: false};
    if (validId(id)) outstanding.set(id, request);
    pending = pending.then(async () => {
      try {
        if (request.cancelled) return;
        const response = await handle(message);
        if (!request.cancelled) await send(response);
      } finally { if (validId(id)) outstanding.delete(id); }
    });
  }
  return new Promise((resolve, reject) => {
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
          pending = pending.then(() => send(rpcError(undefined, -32700, 'Parse error.')));
          continue;
        }
        dispatch(message);
      }
    });
    input.on('error', reject);
    input.on('end', () => { pending.then(resolve, reject); });
  });
}
