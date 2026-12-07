import {schemas, signatureSchema30} from './schema.js';

export const limits = Object.freeze({
  artifactBytes: 4 * 1024 * 1024,
  instructions: 20_000,
  signatureItems: 10_000,
  // Compact emits one impact per ledger write, so a Bytes<1024> map key produces about 2,050 entries.
  // These caps only stop a single pathological instruction; the file, value and edge caps bound total work.
  entriesPerInstruction: 65_536,
  instructionBytes: 1024 * 1024,
  edges: 60_000,
  jsonValues: 250_000,
  jsonDepth: 40,
});

/** The highest instruction limit a caller may request. A 407,311-instruction circuit analyzes in about 5.5 s and 0.84 GB. */
export const maxInstructionLimit = 500_000;

/**
 * Limits for one analysis. Raising the instruction limit scales the edge and JSON value caps with it,
 * at the default ratios of 3 edges and 12.5 JSON values per instruction.
 * @param {number | {maxBytes?: number, maxInstructions?: number}} [options] a byte limit, or both limits
 */
export function limitsFor(options = {}) {
  const {maxBytes = limits.artifactBytes, maxInstructions = limits.instructions} =
    typeof options === 'number' ? {maxBytes: options} : options;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError('The byte limit must be a positive integer.');
  if (!Number.isSafeInteger(maxInstructions) || maxInstructions < 1 || maxInstructions > maxInstructionLimit) {
    throw new RangeError(`The instruction limit must be an integer from 1 to ${maxInstructionLimit}.`);
  }
  if (maxBytes === limits.artifactBytes && maxInstructions === limits.instructions) return limits;
  return Object.freeze({...limits, artifactBytes: maxBytes, instructions: maxInstructions,
    edges: Math.max(limits.edges, 3 * maxInstructions), jsonValues: Math.max(limits.jsonValues, Math.ceil(12.5 * maxInstructions))});
}

export class ArtifactError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ArtifactError';
    this.code = code;
  }
}

export function checkArtifactSize(bytes, maximum = limits.artifactBytes) {
  if (bytes > maximum) {
    throw new ArtifactError('limit_exceeded',
      `File is ${bytes} bytes. The configured limit is ${maximum} bytes.`);
  }
}

const invalid = message => new ArtifactError('invalid_input', message);
const exceeded = (what, maximum) => new ArtifactError('limit_exceeded',
  `Artifact exceeds the ${what} limit (${maximum}).`);
const encoder = new TextEncoder();
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const specs = fields => fields ? fields.split(' ') : [];
const fieldName = spec => spec.replace(/\[.*\]|\?$/, '');
const isName = value => typeof value === 'string' && value.startsWith('%') && value.length > 1;
const isHex = value => /^-?0x(?:[0-9a-f]{2})+$/i.test(value);
const isLegacyHex = value => /^-?(?:[0-9a-f]{2})+$/i.test(value);
const unsignedFields = new Set(['bits', 'count', 'start', 'len', 'index']);

function inspectJson(value, caps, depth = 0, budget = {values: 0}) {
  if (++budget.values > caps.jsonValues) throw exceeded('JSON value count', caps.jsonValues);
  if (depth > caps.jsonDepth) throw exceeded('JSON depth', caps.jsonDepth);
  if (typeof value === 'number' && (!Number.isFinite(value) ||
      (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
    throw invalid('A JSON number is outside the safely representable range.');
  }
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) inspectJson(child, caps, depth + 1, budget);
  }
}

/** A field spec such as `inputs[]`, `pair[2]` or `guard?`, parsed once per schema. */
const compileSpec = spec => ({field: fieldName(spec), optional: spec.endsWith('?'), list: spec.includes('['), pair: spec.endsWith('[2]')});

// Large circuits repeat the same few dozen opcodes hundreds of thousands of times, so each opcode's field
// layout is parsed once per schema instead of once per instruction.
const plans = new WeakMap();
function planFor(schema, opcode, indexed) {
  let byOpcode = plans.get(schema);
  if (!byOpcode) plans.set(schema, byOpcode = new Map());
  let plan = byOpcode.get(opcode);
  if (!plan) {
    const [operandSpecs, definitionSpecs, metadataSpecs] = schema.instructions[opcode];
    const operands = specs(operandSpecs).map(compileSpec);
    const definitions = indexed ? [] : specs(definitionSpecs).map(compileSpec);
    const metadata = specs(metadataSpecs);
    const literal = opcode === 'load_imm' ? compileSpec('imm') : opcode === 'load_constant' ? compileSpec('encoding[]') : null;
    const expected = new Set(['op', ...operands.map(spec => spec.field), ...definitions.map(spec => spec.field), ...metadata]);
    byOpcode.set(opcode, plan = {operands, definitions, metadata, literal, expected});
  }
  return plan;
}

function readField(instruction, spec, warn, read) {
  const {field} = spec;
  const value = instruction[field];
  if (value == null && spec.optional) return;
  if (Array.isArray(value) !== spec.list || (spec.pair && value.length !== 2)) {
    warn('invalid_operand_shape', field, `invalid field shape in ${field}.`);
    return;
  }
  if (spec.list) for (let index = 0; index < value.length; index++) read(value[index], field, index);
  else read(value, field);
}

/** An operand record; `element` is present only for list fields. */
function operand(field, element, value, kind) {
  return element === undefined ? {field, value, kind} : {field, element, value, kind};
}

// An upper bound on the UTF-8 bytes of a JSON value. JSON.stringify writes control characters and lone surrogates
// as six-byte \u escapes, so a string unit costs at most 6 bytes; serialized text costs at most 3 bytes per unit.
const sizeBound = value => typeof value === 'string' ? 6 * value.length + 8
  : value === null || typeof value !== 'object' ? 32 : 3 * JSON.stringify(value).length + 8;

/** Whether one instruction serializes to more than `maximum` UTF-8 bytes. Encodes only when the bound is too high. */
function instructionTooLarge(instruction, maximum) {
  let bound = 2;
  for (const key in instruction) {
    const value = instruction[key];
    bound += 6 * key.length + 8;
    if (Array.isArray(value)) for (const entry of value) bound += sizeBound(entry);
    else bound += sizeBound(value);
    if (bound > maximum) return encoder.encode(JSON.stringify(instruction)).length > maximum;
  }
  return false;
}

/**
 * @typedef {{field: string, element?: number, value: any, kind: string, issue?: string, producer?: string}} Operand
 * @typedef {{index: number, opcode: string, raw: Record<string, any>, operands: Operand[],
 *   definitions: (string|number)[], known: boolean, decoded?: boolean, skipReason?: string}} Instruction
 */

/** @returns {Instruction} */
function inspectInstruction(instruction, index, indexed, schema, diagnose) {
  const operands = [], definitions = [];
  const warn = (code, field, message) => diagnose(code, message, index, field);
  const opcode = instruction.op;
  const known = Object.hasOwn(schema.instructions, opcode);
  if (!known) {
    warn('unknown_opcode', 'op', indexed
      ? 'unknown opcode; subsequent memory indices cannot be decoded.'
      : 'unsupported opcode; dependencies may be incomplete.');
    return {index, opcode, raw: instruction, operands, definitions, known};
  }

  const plan = planFor(schema, opcode, indexed);
  const {metadata, expected} = plan;
  for (const field in instruction) {
    if (!expected.has(field)) warn('unknown_field', field, 'unrecognized instruction field.');
  }
  for (const field of metadata) {
    const value = instruction[field];
    if (!Object.hasOwn(instruction, field)) {
      warn('missing_field', field, 'missing instruction field.');
    } else if ((unsignedFields.has(field) && (!Number.isInteger(value) || value < 0 || value > 0xffffffff)) ||
               (field === 'type' && typeof value !== 'string') ||
               (field === 'alignment' && !Array.isArray(value))) {
      warn('invalid_field', field, 'invalid instruction field.');
    }
  }

  const readOperand = (value, field, element) => {
    const kind = indexed
      ? (Number.isSafeInteger(value) && value >= 0 ? 'memory_index' : 'invalid')
      : (isName(value) ? 'identifier' : typeof value === 'string' && isHex(value) ? 'constant' : 'invalid');
    operands.push(operand(field, element, value ?? null, kind));
    if (kind === 'invalid') warn('invalid_operand', field, `invalid operand in ${field}.`);
  };
  for (const spec of plan.operands) readField(instruction, spec, warn, readOperand);
  if (plan.literal) {
    readField(instruction, plan.literal, warn, (value, field, element) => {
      const valid = typeof value === 'string' && (indexed ? isLegacyHex(value) : isHex(value));
      operands.push(operand(field, element, value ?? null, valid ? 'constant' : 'invalid'));
      if (!valid) warn('invalid_operand', field, `invalid constant in ${field}.`);
    });
  }
  for (const spec of plan.definitions) {
    readField(instruction, spec, warn, (name, field) => {
      if (isName(name)) definitions.push(name);
      else warn('invalid_definition', field, 'invalid output identifier.');
    });
  }
  return {index, opcode, raw: instruction, operands, definitions, known};
}

/**
 * Decode inspected data flow under the pinned structural rules.
 * @param {string} text
 * @param {number | {maxBytes?: number, maxInstructions?: number}} [options] see limitsFor
 */
export function parse(text, options) {
  const caps = limitsFor(options);
  checkArtifactSize(text.length, caps.artifactBytes);
  checkArtifactSize(encoder.encode(text).length, caps.artifactBytes);
  let raw;
  try { raw = JSON.parse(text); }
  catch { throw invalid('Invalid JSON. Choose a UTF-8 JSON .zkir artifact.'); }
  if (!record(raw) || !record(raw.version) || !Number.isInteger(raw.version.major) ||
      !Number.isInteger(raw.version.minor)) {
    throw invalid('Invalid circuit. Expected an object with integer ZKIR major and minor versions.');
  }

  const version = `${raw.version.major}.${raw.version.minor}`;
  if (!Object.hasOwn(schemas, version)) {
    throw new ArtifactError('unsupported_version',
      `Unsupported ZKIR version ${version}. Structural decoding supports 2.0, 3.0, 3.1 and 3.2.`);
  }
  const hasSignature30 = version === '3.0' && Object.hasOwn(raw, 'outputs');
  const schema = hasSignature30 ? signatureSchema30 : schemas[version];
  const indexed = version === '2.0';
  const hasOutputSignature = schema.outputSignature === true;
  if (!Array.isArray(raw.instructions) || typeof raw.do_communications_commitment !== 'boolean' ||
      (indexed ? !Number.isSafeInteger(raw.num_inputs) || raw.num_inputs < 0 :
        !Array.isArray(raw.inputs) || (hasOutputSignature && !Array.isArray(raw.outputs)))) {
    throw invalid(`Invalid ZKIR ${version} circuit. Check its signature, instructions and commitment flag.`);
  }
  if (raw.instructions.length > caps.instructions) {
    throw new ArtifactError('limit_exceeded', `Artifact has ${raw.instructions.length} instructions, above the instruction limit ` +
      `(${caps.instructions}). Raise the instruction limit to open it.`);
  }
  const inputCount = indexed ? raw.num_inputs : raw.inputs.length;
  if (inputCount > caps.signatureItems || (hasOutputSignature && raw.outputs.length > caps.signatureItems)) {
    throw exceeded('signature item count', caps.signatureItems);
  }
  inspectJson(raw, caps);
  const inputs = indexed
    ? Array.from({length: inputCount}, (_, index) => ({name: `input ${index}`}))
    : raw.inputs;
  const data = {...raw, inputs, outputs: hasOutputSignature ? raw.outputs : []};
  const diagnostics = [], edges = [];
  const diagnose = (code, message, instructionIndex, field) => diagnostics.push({
    severity: 'warning', code, ...(instructionIndex === undefined ? {} : {instructionIndex}),
    ...(field === undefined ? {} : {field}), message,
  });
  const envelope = new Set(['version', 'instructions', 'do_communications_commitment',
    ...(indexed ? ['num_inputs'] : ['inputs']), ...(hasOutputSignature ? ['outputs'] : [])]);
  for (const field of Object.keys(raw)) {
    if (!envelope.has(field)) diagnose('unknown_field', 'Unrecognized artifact field.', undefined, field);
  }

  /** @type {Instruction[]} */
  const instructions = data.instructions.map((instruction, index) => {
    if (!record(instruction) || typeof instruction.op !== 'string' || !instruction.op.length) {
      throw invalid(`Instruction ${index} has no opcode.`);
    }
    if (instructionTooLarge(instruction, caps.instructionBytes)) {
      throw exceeded('serialized instruction size', caps.instructionBytes);
    }
    let fieldEntries = 0;
    for (const key in instruction) {
      const value = instruction[key];
      fieldEntries += Array.isArray(value) ? value.length : 1;
    }
    if (fieldEntries > caps.entriesPerInstruction) {
      throw exceeded('entries per instruction', caps.entriesPerInstruction);
    }
    return inspectInstruction(instruction, index, indexed, schema, diagnose);
  });
  const producers = new Map();
  const memory = indexed ? inputs.map((_, index) => `input:${index}`) : [];
  function define(name, producer, index) {
    if (producers.has(name)) {
      diagnose('duplicate_identifier', `duplicate identifier ${name}.`, index);
      producers.set(name, null);
    } else producers.set(name, producer);
  }
  if (!indexed) {
    inputs.forEach((input, index) => {
      if (!record(input) || !isName(input.name) || typeof input.type !== 'string') {
        diagnose('invalid_input_signature', `Invalid typed input at index ${index}.`);
        return;
      }
      define(input.name, `input:${input.name}`);
    });
    data.outputs.forEach((output, index) => {
      if (typeof output !== 'string') diagnose('invalid_output_signature', `Invalid output type at index ${index}.`);
    });
    for (const {definitions, index} of instructions) {
      for (const name of definitions) define(name, String(index), index);
    }
  }

  let memoryAvailable = true;
  let decodedInstructions = 0;
  let memoryLostAt = -1;
  for (const instruction of instructions) {
    const {index, opcode, known, operands, definitions} = instruction;
    if (indexed && !known && memoryAvailable) { memoryAvailable = false; memoryLostAt = index; }
    instruction.decoded = known && (!indexed || memoryAvailable);
    // A known 2.0 row after an unknown one is intact data whose memory indices cannot be resolved.
    if (known && !instruction.decoded) instruction.skipReason = 'memory_indeterminate';
    if (!instruction.decoded) continue;
    decodedInstructions++;
    const target = String(index);
    for (const operand of operands) {
      const {kind, value, field, element} = operand;
      if (kind === 'invalid' || kind === 'constant') continue;
      const producer = indexed ? memory[value] : producers.get(value);
      let issue;
      if (producer === null) issue = ['ambiguous_identifier', `ambiguous identifier ${value} in ${field}.`];
      else if (producer === undefined) issue = indexed
        ? ['invalid_memory_index', `invalid memory index ${value} in ${field}.`]
        : ['unresolved_identifier', `unresolved identifier ${value} in ${field}.`];
      else if (!indexed && Number(producer) >= index) {
        issue = ['forward_reference', `forward or self reference to ${value} in ${field}.`];
      }
      if (issue) {
        operand.issue = issue[0];
        diagnose(issue[0], issue[1], index, field);
        continue;
      }
      operand.producer = producer;
      const label = indexed ? `${field}: [${value}]` : value;
      edges.push(element === undefined ? {source: producer, target, label, field}
        : {source: producer, target, label, field, element});
      if (edges.length > caps.edges) throw exceeded('dependency edge count', caps.edges);
    }
    if (indexed) {
      for (let i = 0; i < schema.instructions[opcode][1]; i++) {
        definitions.push(memory.length);
        memory.push(String(index));
      }
    }
  }

  if (memoryLostAt >= 0 && memoryLostAt < instructions.length - 1) {
    const first = memoryLostAt + 1, last = instructions.length - 1;
    diagnose('undecoded_after_unknown',
      `Instructions ${first}–${last} were not decoded because the memory layout became unknown at instruction ${memoryLostAt}.`,
      first);
  }

  const warnings = diagnostics.map(({instructionIndex, field, message}) =>
    `${instructionIndex === undefined ? '' : `Instruction ${instructionIndex}: `}${message}${field ? ` [${field}]` : ''}`);
  const {instructions: _, ...provenance} = schema;
  return {data, raw, edges, warnings, diagnostics, instructions, hasOutputSignature, decoder: {
    ...provenance, status: diagnostics.length ? 'partial' : 'complete',
    decodedInstructions, totalInstructions: instructions.length,
  }};
}
