import {strict as assert} from 'node:assert';
import {test} from 'node:test';
import {compareDecoderLayout, compareInstructionSchemas, extractInstructionSchema} from '../scripts/upstream-schema.mjs';

// Original sample definitions. Keep the drift tests runnable without a network
// connection or a copy of upstream's Rust workspace.
const header = '#[serde(rename_all = "snake_case", tag = "op")]';
const source = (variants, attrs = header) => attrs + '\npub enum Instruction {\n' + variants + '\n}';
const sample = [
  'WriteRow {',
  '  #[serde(rename = "type")] r#kind: IrType,',
  '  #[serde(default, skip_serializing_if = "Option::is_none")] guard: Option<Operand>,',
  '  inputs: Vec<Operand>, outputs: (Identifier, Identifier),',
  '  #[serde(with = "wire_encoding")] encoding: Vec<Word>,',
  '},',
  'Return {}',
].join('\n');

test('reads the internally tagged enum and preserves serialized names, roles and shapes', () => {
  const preamble = [
    '/* outer /* enum Instruction { Fake{} } */ still a comment */',
    'const HELP: &str = r##"[[ pub enum Instruction { Fake } ]]"##;',
    '// pub enum Instruction { Ignored }',
    '#[cfg_attr(feature = "proptest", derive(Arbitrary))]',
    '#[derive(Serialize, Deserialize)]',
  ].join('\n');
  const result = extractInstructionSchema(preamble + '\n' + source(sample));
  assert.equal(result.tag, 'op');
  assert.deepEqual(result.instructions, {
    return: {},
    write_row: {
      encoding: {type: 'Vec<Word>', shape: '[]', with: 'wire_encoding'},
      guard: {type: 'Option<Operand>', shape: '?', default: true, skip_serializing_if: 'Option::is_none'},
      inputs: {type: 'Vec<Operand>', shape: '[]'},
      outputs: {type: '(Identifier, Identifier)', shape: '[2]'},
      type: {type: 'IrType', shape: ''},
    },
  });
});

test('reordering or renaming Rust identifiers with the same wire names produces no drift', () => {
  const left = extractInstructionSchema(source(sample));
  const equivalent = [
    'Return,',
    '#[serde(rename = r#"write_row"#)] Store {',
    '  outputs: ( Identifier, Identifier, ),',
    '  #[serde(with = "wire_encoding")] encoding: Vec< Word >,',
    '  #[serde(skip_serializing_if = "Option::is_none", default)] guard: Option<Operand>,',
    '  inputs: Vec<Operand>, r#type: IrType,',
    '},',
  ].join('\n');
  assert.deepEqual(compareInstructionSchemas(left, extractInstructionSchema(source(equivalent))), []);
});

test('shows added and removed opcodes and fields, including raw metadata', () => {
  const left = extractInstructionSchema(source('Original, Keep { value: Operand, index: u16 },'));
  const right = extractInstructionSchema(source('NewOpcode {}, Keep { value: Operand, alignment: Alignment },'));
  assert.deepEqual(compareInstructionSchemas(left, right), [
    'Added field keep.alignment: {"shape":"","type":"Alignment"}',
    'Removed field keep.index',
    'Added opcode new_opcode: {}',
    'Removed opcode original',
  ]);
});

test('detects scalar, option, vector, pair, fixed-length array and metadata type changes', () => {
  const variants = [
    ['Operand', 'Option<Operand>'],
    ['Option<Operand>', 'Vec<Operand>'],
    ['Vec<Operand>', '(Operand, Operand)'],
    ['(Operand, Operand)', '[Operand; 2]'],
    ['[Operand; 2]', '[Operand; 3]'],
    ['Vec<Operand>', 'Vec<Identifier>'],
    ['Option<Vec<Operand>>', 'Vec<Option<Operand>>'],
    ['u16', 'u32'],
  ];
  for (const [a, b] of variants) {
    const field = type => extractInstructionSchema(source('Step { value: ' + type + ' }'));
    const diff = compareInstructionSchemas(field(a), field(b));
    assert.equal(diff.length, 1);
    assert.match(diff[0], /^Changed field step.value:/);
    assert.ok(diff[0].includes(a) && diff[0].includes(b), a + ' / ' + b);
  }
});

test('compares serde defaults, predicates and serializer names independently of field type', () => {
  for (const [before, after] of [
    ['', '#[serde(default)]'],
    ['#[serde(default)]', '#[serde(default = "default_count")]'],
    ['#[serde(default = "a")]', '#[serde(default = "b")]'],
    ['#[serde(skip_serializing_if = "a")]', '#[serde(skip_serializing_if = "b")]'],
    ['#[serde(with = "first")]', '#[serde(with = "second")]'],
    ['#[serde(serialize_with = "one", deserialize_with = "from_one")]', '#[serde(serialize_with = "one", deserialize_with = "from_two")]'],
  ]) {
    const parse = item => extractInstructionSchema(source('Step {' + item + ' data: Vec<u8> }'));
    const changes = compareInstructionSchemas(parse(before), parse(after));
    assert.equal(changes.length, 1);
    assert.ok(changes[0].startsWith('Changed field step.data:'), changes[0]);
  }
});

test('uses serde case rules for variants and fields, explicit rename takes precedence', () => {
  const parsed = extractInstructionSchema(source(
    'ReadID { some_value: Operand }, #[serde(rename_all = "camelCase")] WriteID { some_value: Operand },' +
    '#[serde(rename = "end")] Stop { #[serde(rename = "type")] value_kind: IrType }',
    '#[serde(tag = "insn", rename_all = "snake_case", rename_all_fields = "kebab-case")]',
  ));
  assert.equal(parsed.tag, 'insn');
  assert.deepEqual(Object.keys(parsed.instructions), ['end', 'read_i_d', 'write_i_d']);
  assert.deepEqual(Object.keys(parsed.instructions.read_i_d), ['some-value']);
  assert.deepEqual(Object.keys(parsed.instructions.write_i_d), ['someValue']);
  assert.deepEqual(Object.keys(parsed.instructions.end), ['type']);
  const different = extractInstructionSchema(source('ReadID { some_value: Operand }'));
  assert.ok(compareInstructionSchemas(parsed, different).includes('Changed opcode tag: insn -> op'));
});

test('matches both decoder representations and reports bad roles, shapes and raw metadata names', () => {
  const parsed = extractInstructionSchema(source(sample));
  const triples = {write_row: ['guard? inputs[]', 'outputs[2]', 'type encoding'], return: ['', '', '']};
  const frozen = {
    write_row: {operands: ['guard?', 'inputs[]'], definitions: ['outputs[2]'], metadata: ['type', 'encoding']},
    return: {operands: [], definitions: [], metadata: []},
  };
  assert.deepEqual(compareDecoderLayout(triples, parsed), []);
  assert.deepEqual(compareDecoderLayout(frozen, parsed), []);
  const changed = {write_row: ['guard inputs[2] outputs[2]', '', 'type changed'], resume: ['', '', '']};
  assert.deepEqual(compareDecoderLayout(changed, parsed), [
    'Upstream missing opcode resume',
    'Decoder missing opcode return',
    'Upstream missing field write_row.changed',
    'Decoder missing field write_row.encoding',
    'Decoder shape for write_row.guard: scalar versus upstream ?',
    'Decoder shape for write_row.inputs: [2] versus upstream []',
    'Decoder role for write_row.outputs: operand versus upstream definition',
  ]);
});

test('accounts for omitted fields and legacy implicit memory slots', () => {
  const actual = extractInstructionSchema(source('Read { #[serde(default)] item: Index }'));
  assert.deepEqual(compareDecoderLayout({read: ['item?', 1, '']}, actual), []);
  assert.deepEqual(compareDecoderLayout({read: {operands: ['item?'], memorySlots: 1, metadata: []}}, actual), []);
  const omitted = extractInstructionSchema(source('Read { #[serde(skip_serializing_if = "absent")] item: Index }'));
  assert.deepEqual(compareDecoderLayout({read: ['item', 1, '']}, omitted), ['Decoder shape for read.item: scalar versus upstream ?']);
});

test('rejects unsupported representations instead of dropping a variant, attribute or field', () => {
  for (const rust of [
    source('Read(Operand)'),
    source('Read { value: &Operand }'),
    source('Read { value: [Operand; MAX] }'),
    source('Read { #[serde(flatten)] value: Details }'),
    source('Read { #[cfg(feature = "extra")] value: Operand }'),
    source('Read { #[cfg_attr(feature = "extra", serde(default))] value: Operand }'),
    source('Read { #[serde(rename(serialize = "x", deserialize = "y"))] z: Operand }'),
    source('Read { #[serde(default, default)] value: Operand }'),
    source('Read { op: Identifier }'),
    source('Read { value: Operand, #[serde(rename = "value")] v: Operand }'),
    source('Read, #[serde(rename = "read")] Other'),
    source('Read, make_instructions!()'),
    source('Read', '#[serde(untagged)]'),
    source('Read', '#[serde(tag = "op", rename_all = "invented")]'),
    source('Read', ''),
    source('Read') + source('Again'),
    '/* comment never closed',
  ]) {
    assert.throws(() => extractInstructionSchema(rust), /Unsupported|Duplicate|Expected|Unterminated/, rust);
  }
});

test('fresh fields and opcodes produce different reports when their own shapes evolve', () => {
  const before = extractInstructionSchema(source('Keep { x: Operand },'));
  const changes = (type, order) => compareInstructionSchemas(before, extractInstructionSchema(source(
    `Keep { x: Operand, y: ${type} }, New { ${order} },`)));
  const a = changes('Operand', 'first: Operand, result: Identifier');
  assert.deepEqual(a, changes('Operand', 'result: Identifier, first: Operand'));
  const b = changes('Vec<Operand>', 'first: Operand, result: Identifier');
  assert.notDeepEqual(a, b);
  assert.notDeepEqual(a, changes('Operand', 'first: Vec<Operand>, result: Identifier'));
});

test('equivalent standard container paths and decimal lengths leave the field shape unchanged', () => {
  const a = extractInstructionSchema(source('Pair { x: Option<Vec<[Operand; 2]>> },'));
  const b = extractInstructionSchema(source('Pair { x: ::core::option::Option<std::vec::Vec<[Operand; 02]>> },'));
  assert.deepEqual(compareInstructionSchemas(a, b), []);
});
