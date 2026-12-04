// Inspect the JSON-facing Rust Instruction enum without running upstream code.
// This is a reader for named-field variants and unit variants, not a Rust compiler.
// Unknown enum/field attributes, type syntax and enum representations throw. Named
// types and serde adapters are compared by name; their implementations live outside
// the enum. Docs, declaration order and the separate binary tag are immaterial here.

import {canonicalJson} from '../src/compare.js';

function tokens(source) {
  const words = [];
  const lex = /\s+|\/\/[^\n]*|\/\*|(?:br|r)(#*)"(?:[\s\S]*?)"\1|"(?:\\[\s\S]|[^"\\])*"|b?'(?:\\(?:u\{[\da-fA-F_]+\}|x[\da-fA-F]{2}|.)|[^'\\\n])'|r#[a-zA-Z_]\w*|[a-zA-Z_]\w*|\d+|::|./gsy;
  const blockComment = /\/\*|\*\//g;
  for (let match; (match = lex.exec(source));) {
    const word = match[0];
    if (word === '/*') {
      let depth = 1;
      blockComment.lastIndex = lex.lastIndex;
      while (depth > 0) {
        const next = blockComment.exec(source);
        if (!next) throw new Error('Unterminated Rust block comment');
        depth += next[0] === '/*' ? 1 : -1;
      }
      lex.lastIndex = blockComment.lastIndex;
    } else if (!/^\s|^\/\//.test(word)) {
      words.push(word);
    }
  }
  return words;
}

class Reader {
  constructor(words, at = 0) {
    this.words = words;
    this.at = at;
  }
  peek() { return this.words[this.at]; }
  take(word) {
    if (this.peek() !== word) return false;
    this.at++;
    return true;
  }
  need(word) {
    if (!this.take(word)) this.fail('expected ' + word);
  }
  ident() {
    const word = this.peek();
    if (!/^(?:r#)?[A-Za-z_]\w*$/.test(word ?? '')) this.fail('expected Rust identifier');
    this.at++;
    return word.replace(/^r#/, '');
  }
  string() {
    const value = this.peek() ?? '';
    const raw = /^r(#*)"(.*)"\1$/s.exec(value);
    if (raw) { this.at++; return raw[2]; }
    // The upstream names, serde attributes and paths use simple string literals.
    if (!/^"[^"\\]*"$/.test(value)) this.fail('expected plain or raw Rust string');
    this.at++;
    return value.slice(1, -1);
  }
  fail(message) {
    throw new Error('Unsupported Rust Instruction schema: ' + message +
      ' near ' + (this.words.slice(this.at, this.at + 5).join(' ') || 'end of input'));
  }
  list(end, item) {
    const values = [];
    while (!this.take(end)) {
      values.push(item());
      if (!this.take(',')) { this.need(end); break; }
    }
    return values;
  }
}

const supported = {
  enum: ['rename_all', 'rename_all_fields', 'tag'],
  variant: ['rename', 'rename_all'],
  field: ['rename', 'default', 'with', 'serialize_with', 'deserialize_with', 'skip_serializing_if'],
};

function attributes(reader, context) {
  const result = {};
  while (reader.take('#')) {
    reader.need('[');
    const name = reader.ident();
    if (name === 'serde') {
      reader.need('(');
      reader.list(')', () => {
        const key = reader.ident();
        if (!supported[context].includes(key)) reader.fail('unknown serde ' + context + ' attribute ' + key);
        if (Object.hasOwn(result, key)) reader.fail('duplicate serde attribute ' + key);
        if (reader.take('=')) result[key] = reader.string();
        else if (key === 'default') result[key] = true;
        else reader.fail('expected string value for serde ' + key);
      });
    } else {
      const start = reader.at;
      let depth = 0;
      while (reader.peek() !== ']' || depth > 0) {
        if (reader.peek() === undefined) reader.fail('unclosed attribute ' + name);
        const word = reader.words[reader.at++];
        if (word === '[') depth++;
        if (word === ']') depth--;
      }
      // A conditional field or a conditional serde attribute requires review.
      const attr = reader.words.slice(start, reader.at).join(' ');
      if (name === 'cfg_attr') {
        if (attr !== '( feature = "proptest" , derive ( Arbitrary ) )') reader.fail('conditional attribute ' + attr);
      } else if (!['derive', 'doc', 'allow', 'deprecated', 'tag'].includes(name)) {
        reader.fail('unknown ' + context + ' attribute ' + name);
      }
    }
    reader.need(']');
  }
  return result;
}

// Serde applies the case rules to variant identifiers and struct field
// identifiers differently (e.g. each capital in a variant starts a word).
function wireName(name, rule, isVariant) {
  if (!rule) return name;
  const snake = isVariant ? name.replace(/[A-Z]/g, (c, index) => (index ? '_' : '') + c.toLowerCase()) : name;
  const pascal = isVariant ? name : name.replace(/(?:^|_)([^_])/g, (_, c) => c.toUpperCase()).replaceAll('_', '');
  switch (rule) {
    case 'lowercase': return isVariant ? name.toLowerCase() : name;
    case 'UPPERCASE': return name.toUpperCase();
    case 'PascalCase': return pascal;
    case 'camelCase': return pascal[0].toLowerCase() + pascal.slice(1);
    case 'snake_case': return snake;
    case 'SCREAMING_SNAKE_CASE': return snake.toUpperCase();
    case 'kebab-case': return snake.replaceAll('_', '-');
    case 'SCREAMING-KEBAB-CASE': return snake.toUpperCase().replaceAll('_', '-');
    default: throw new Error('Unsupported serde rename rule ' + rule);
  }
}

function rustType(reader) {
  if (reader.take('(')) {
    if (reader.take(')')) return {type: '()', shape: '[0]'};
    const first = rustType(reader);
    if (reader.take(')')) return first;
    reader.need(',');
    const parts = [first, ...reader.list(')', () => rustType(reader))];
    return {type: '(' + parts.map(p => p.type).join(', ') + (parts.length === 1 ? ',' : '') + ')', shape: '[' + parts.length + ']'};
  }
  if (reader.take('[')) {
    const element = rustType(reader);
    reader.need(';');
    const count = reader.peek();
    if (!/^\d+$/.test(count ?? '')) reader.fail('expected literal array length');
    reader.at++;
    reader.need(']');
    const length = BigInt(count).toString();
    return {type: '[' + element.type + '; ' + length + ']', shape: '[' + length + ']'};
  }
  reader.take('::');
  let name = reader.ident();
  while (reader.take('::')) name += '::' + reader.ident();
  if (name === 'std::vec::Vec' || name === 'alloc::vec::Vec') name = 'Vec';
  if (name === 'std::option::Option' || name === 'core::option::Option') name = 'Option';
  if (!reader.take('<')) return {type: name, shape: ''};
  const args = reader.list('>', () => rustType(reader));
  const outer = name.split('::').at(-1);
  let shape = '';
  if (outer === 'Option' || outer === 'Vec') {
    if (args.length !== 1) reader.fail(outer + ' requires one type');
    shape = args[0].shape + (outer === 'Option' ? '?' : '[]');
  }
  return {type: name + '<' + args.map(a => a.type).join(', ') + '>', shape};
}

function uniqueRecord(entries, context) {
  const record = Object.fromEntries(entries);
  if (Object.keys(record).length !== entries.length) throw new Error('Duplicate serialized name in ' + context);
  return Object.fromEntries(Object.keys(record).sort().map(key => [key, record[key]]));
}

export function extractInstructionSchema(source) {
  const words = tokens(source);
  const enums = words.flatMap((w, i) => w === 'enum' && words[i + 1] === 'Instruction' ? [i] : []);
  if (enums.length !== 1) throw new Error('Expected one Rust enum Instruction; found ' + enums.length);
  const decl = enums[0];
  let start = words[decl - 1] === 'pub' ? decl - 1 : decl;
  while (words[start - 1] === ']') {
    let depth = 1;
    let at = start - 2;
    for (; at >= 0 && depth; at--) {
      if (words[at] === ']') depth++;
      if (words[at] === '[') depth--;
    }
    if (depth || words[at] !== '#') break;
    start = at;
  }
  const reader = new Reader(words, start);
  const container = attributes(reader, 'enum');
  if (!container.tag) reader.fail('expected an internally tagged serde enum');
  reader.take('pub');
  reader.need('enum');
  reader.need('Instruction');
  reader.need('{');
  const instructions = reader.list('}', () => {
    const variant = attributes(reader, 'variant');
    const name = reader.ident();
    const opcode = variant.rename ?? wireName(name, container.rename_all, true);
    let fields = [];
    if (reader.take('{')) {
      fields = reader.list('}', () => {
        const {rename, ...serde} = attributes(reader, 'field');
        const ident = reader.ident();
        const field = rename ?? wireName(ident, variant.rename_all ?? container.rename_all_fields, false);
        if (field === container.tag) reader.fail('field conflicts with enum tag ' + field);
        reader.need(':');
        const type = rustType(reader);
        return [field, {...type, ...uniqueRecord(Object.entries(serde), field)}];
      });
    }
    return [opcode, uniqueRecord(fields, opcode)];
  });
  return {tag: container.tag, instructions: uniqueRecord(instructions, 'Instruction')};
}

function keys(a, b) {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
}

function fieldRole(type) {
  // v2 uses Index for reads and writes its results to implicit memory slots.
  if (/\b(?:Operand|Index)\b/.test(type)) return 'operand';
  if (/\bIdentifier\b/.test(type)) return 'definition';
  return 'metadata';
}

// Compares every declared Rust field, including metadata that the decoder
// preserves raw, using type, shape, and changes to declared serde adapters/defaults.
export function compareInstructionSchemas(before, after) {
  const changes = [];
  if (before.tag !== after.tag) changes.push('Changed opcode tag: ' + before.tag + ' -> ' + after.tag);
  for (const op of keys(before.instructions, after.instructions)) {
    if (!Object.hasOwn(before.instructions, op)) { changes.push('Added opcode ' + op + ': ' + canonicalJson(after.instructions[op])); continue; }
    if (!Object.hasOwn(after.instructions, op)) { changes.push('Removed opcode ' + op); continue; }
    const left = before.instructions[op];
    const right = after.instructions[op];
    for (const field of keys(left, right)) {
      const label = op + '.' + field;
      if (!Object.hasOwn(left, field)) changes.push('Added field ' + label + ': ' + canonicalJson(right[field]));
      else if (!Object.hasOwn(right, field)) changes.push('Removed field ' + label);
      else if (JSON.stringify(left[field]) !== JSON.stringify(right[field])) {
        changes.push('Changed field ' + label + ': ' + JSON.stringify(left[field]) + ' -> ' + JSON.stringify(right[field]));
      }
    }
  }
  return changes;
}

// Accept schema.js instruction triples or the frozen reference's per-opcode
// records. Its metadata names carry no shape, so type changes there are checked
// by comparing the two extracted Rust sources above.
export function compareDecoderLayout(decoderInstructions, extracted) {
  const changes = [];
  if (extracted.tag !== 'op') changes.push('Expected decoder opcode tag op; upstream uses ' + extracted.tag);
  for (const op of keys(decoderInstructions, extracted.instructions)) {
    if (!Object.hasOwn(decoderInstructions, op)) { changes.push('Decoder missing opcode ' + op); continue; }
    if (!Object.hasOwn(extracted.instructions, op)) { changes.push('Upstream missing opcode ' + op); continue; }
    const spec = decoderInstructions[op];
    const [operands, definitions, metadata] = Array.isArray(spec) ? spec : [spec.operands, spec.definitions, spec.metadata];
    const expected = new Map();
    for (const [role, values] of [['operand', operands], ['definition', definitions], ['metadata', metadata]]) {
      const specs = Array.isArray(values) ? values : (typeof values === 'string' ? values.split(' ').filter(Boolean) : []);
      for (const field of specs) {
        const name = field.split(/[[?]/, 1)[0];
        if (expected.has(name)) changes.push('Duplicate decoder field ' + op + '.' + name);
        expected.set(name, {role, shape: field.slice(name.length)});
      }
    }
    const fields = extracted.instructions[op];
    for (const name of [...new Set([...expected.keys(), ...Object.keys(fields)])].sort()) {
      const label = op + '.' + name;
      if (!expected.has(name)) changes.push('Decoder missing field ' + label);
      else if (!Object.hasOwn(fields, name)) changes.push('Upstream missing field ' + label);
      else {
        const field = fields[name];
        const spec = expected.get(name);
        const role = fieldRole(field.type);
        if (role !== spec.role) changes.push('Decoder role for ' + label + ': ' + spec.role + ' versus upstream ' + role);
        const optional = Object.hasOwn(field, 'default') || Object.hasOwn(field, 'skip_serializing_if');
        const shape = field.shape + (optional && !field.shape.endsWith('?') ? '?' : '');
        if (spec.role !== 'metadata' && shape !== spec.shape) {
          changes.push('Decoder shape for ' + label + ': ' + (spec.shape || 'scalar') + ' versus upstream ' + (shape || 'scalar'));
        }
      }
    }
  }
  return changes;
}
