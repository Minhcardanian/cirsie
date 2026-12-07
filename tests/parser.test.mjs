import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {readFile} from 'node:fs/promises';
import {parse, limits, limitsFor, maxInstructionLimit} from '../src/parser.js';
import {canonicalJson} from '../src/compare.js';
import {analyzeArtifact, analysisJson, compareArtifacts, comparisonMarkdown} from '../src/analysis.js';

const circuit = {
  version: {major: 3, minor: 0},
  inputs: [{name: '%x', type: 'Scalar<BLS12-381>'}],
  do_communications_commitment: false,
  instructions: [
    {op: 'add', a: '%x', b: '0x01', output: '%y'},
    {op: 'assert', cond: '%y'},
    {op: 'encode', input: '%y', outputs: ['%a', '%b']},
  ],
};
const decode = data => parse(JSON.stringify(data));

test('tracks ZKIR 3.0 dependencies and multiple outputs', () => {
  const result = decode(circuit);
  assert.deepEqual(result.edges.map(edge => [edge.source, edge.target]), [['input:%x', '0'], ['0', '1'], ['0', '2']]);
  assert.equal(result.decoder.status, 'complete');
  assert.equal(result.warnings.length, 0);
});

test('decodes the wide impact Compact emits for a Bytes<1024> map write', () => {
  // Compact 0.37.0 compiles `map.insert(key as Bytes<1024>, key)` to one impact with 2,051 inputs.
  const bytes = Array.from({length: 1024}, (_, index) => `%b.${index}`);
  const result = decode({version: {major: 3, minor: 1}, do_communications_commitment: false, outputs: [],
    inputs: bytes.map(name => ({name, type: 'Scalar<BLS12-381>'})),
    instructions: [{op: 'impact', guard: '0x01', inputs: ['0x01', '0x02', '0x03', ...bytes, ...bytes]}]});
  assert.equal(result.decoder.status, 'complete');
  assert.equal(result.edges.length, 2048);
});

test('routes output operands by serialized ZKIR minor version', () => {
  const legacy = decode({...circuit, instructions: [{op: 'output', val: '%x'}]});
  const current = decode({...circuit, version: {major: 3, minor: 1}, outputs: ['Scalar<BLS12-381>'],
    instructions: [{op: 'output', vals: ['%x']}]});
  assert.equal(legacy.edges[0].field, 'val');
  assert.equal(current.edges[0].field, 'vals');
  assert.equal(legacy.decoder.status, 'complete');
  assert.equal(current.decoder.status, 'complete');
  assert.notEqual(legacy.decoder.revision, current.decoder.revision);
});

test('labels malformed files, unsupported versions and oversize workloads', async () => {
  assert.throws(() => parse('{'), {code: 'invalid_input'});
  assert.throws(() => decode({...circuit, version: {major: 3, minor: 3}}), {code: 'unsupported_version'});
  assert.throws(() => parse('é'.repeat(30), 40), {code: 'limit_exceeded'});
  assert.throws(() => decode({version: {major: 2, minor: 0}, num_inputs: 1_000_000,
    do_communications_commitment: false, instructions: []}), {code: 'limit_exceeded'});
  assert.throws(() => decode({...circuit, instructions: [{op: 'future', entries: Array(limits.entriesPerInstruction).fill(0)}]}),
    {code: 'limit_exceeded'});
  assert.throws(() => parse('{"big": 1e400,' + JSON.stringify(circuit).slice(1)), {code: 'invalid_input'});
  await assert.rejects(analyzeArtifact(Uint8Array.of(255), 'bad.zkir', 'test'), {code: 'invalid_input'});
});

test('opens a circuit above the default instruction limit only when asked, scaling the edge and value caps', () => {
  const count = limits.instructions + 5;
  const instructions = Array.from({length: count}, (_, i) => ({op: 'add', a: i ? `%v${i - 1}` : '%x', b: '%x', output: `%v${i}`}));
  const text = JSON.stringify({...circuit, version: {major: 3, minor: 1}, outputs: [], instructions});
  assert.throws(() => parse(text), {code: 'limit_exceeded', message: /20005 instructions, above the instruction limit \(20000\)\. Raise the instruction limit/});
  const result = parse(text, {maxBytes: 8 * 1024 * 1024, maxInstructions: count});
  assert.equal(result.decoder.status, 'complete');
  assert.equal(result.edges.length, 2 * count);
  assert.equal(limitsFor(), limits);
  assert.equal(limitsFor(limits.artifactBytes), limits);
  assert.deepEqual(limitsFor({maxInstructions: 100_000}), {...limits, instructions: 100_000, edges: 300_000, jsonValues: 1_250_000});
  assert.throws(() => limitsFor({maxInstructions: maxInstructionLimit + 1}), RangeError);
  assert.throws(() => limitsFor({maxBytes: Number.NaN}), RangeError);
});

test('measures each instruction in UTF-8 bytes, including nested values', () => {
  const sized = text => decode({...circuit, instructions: [{op: 'future', note: text}]});
  // 400,000 two-byte characters are 800,000 bytes, under the 1 MiB limit; 600,000 are over it.
  assert.doesNotThrow(() => sized('é'.repeat(400_000)));
  assert.throws(() => sized('é'.repeat(600_000)), {code: 'limit_exceeded', message: /serialized instruction size/});
  // JSON.stringify writes control characters and lone surrogates as six-byte \u escapes.
  assert.throws(() => sized('\u0001'.repeat(200_000)), {code: 'limit_exceeded', message: /serialized instruction size/});
  assert.throws(() => sized('\ud800'.repeat(200_000)), {code: 'limit_exceeded', message: /serialized instruction size/});
  assert.throws(() => decode({...circuit, instructions: [{op: 'future', ['\u0001'.repeat(200_000)]: 1}]}),
    {code: 'limit_exceeded', message: /serialized instruction size/});
  const nested = {op: 'future', alignment: [{atom: 'x'.repeat(700_000)}, {atom: 'y'.repeat(400_000)}]};
  assert.throws(() => decode({...circuit, instructions: [nested]}), {code: 'limit_exceeded', message: /serialized instruction size/});
});

test('canonical JSON sorts object keys and keeps array order and escaping', () => {
  assert.equal(canonicalJson({b: [2, 1, {d: null, c: 'q"é'}], a: true, '\u2028': 0}),
    '{"a":true,"b":[2,1,{"c":"q\\"é","d":null}],"\u2028":0}');
});

test('preserves unknown operations and identifies unresolved, ambiguous and forward references', () => {
  const unknown = {op: 'future', output: '%unknown'};
  const result = decode({...circuit, instructions: [
    {op: 'assert', cond: '%later'},
    {op: 'copy', val: '%x', output: '%later'},
    {op: 'assert', cond: '%duplicate'},
    {op: 'copy', val: '%x', output: '%duplicate'},
    {op: 'copy', val: '%x', output: '%duplicate', futureField: true},
    unknown,
    {op: 'assert', cond: '%unknown'},
  ]});
  assert.equal(result.decoder.status, 'partial');
  assert.deepEqual(result.instructions[5].raw, unknown);
  assert.equal(result.edges.length, 3);
  assert.deepEqual(new Set(result.diagnostics.map(({code}) => code)), new Set([
    'unknown_field', 'unknown_opcode', 'duplicate_identifier', 'ambiguous_identifier', 'forward_reference',
    'unresolved_identifier',
  ]));
});

test('decodes indexed dependencies until v2 memory arity becomes unknown', () => {
  const result = decode({
    version: {major: 2, minor: 0}, num_inputs: 2, do_communications_commitment: true,
    instructions: [{op: 'add', a: 0, b: 1}, {op: 'assert', cond: 2}, {op: 'constructor'}, {op: 'assert', cond: 3}],
  });
  assert.deepEqual(result.edges.map(edge => [edge.source, edge.target]), [['input:0', '0'], ['input:1', '0'], ['0', '1']]);
  assert.equal(result.decoder.decodedInstructions, 2);
  assert.equal(result.decoder.status, 'partial');
  assert.equal(result.instructions[3].decoded, false);
});

test('tracks ZKIR 3.1 byte conversion and hash dependencies', () => {
  const result = decode({
    ...circuit, version: {major: 3, minor: 1}, outputs: [],
    instructions: [
      {op: 'to_bytes', input: '%x', output: '%b'},
      {op: 'sha512', alignment: [], inputs: ['%b'], output: '%hash'},
      {op: 'bytes_into_natives', bytes: '%hash', outputs: ['%one', '%two']},
      {op: 'add', a: '%one', b: '%two', output: '%result'},
    ],
  });
  assert.equal(result.warnings.length, 0);
  assert.deepEqual(result.edges.map(edge => [edge.source, edge.target]),
    [['input:%x', '0'], ['0', '1'], ['1', '2'], ['2', '3'], ['2', '3']]);
});

test('invalid operand shape emits a diagnostic and does not invent a dependency', () => {
  const result = decode({...circuit, instructions: [{op: 'add', a: ['%x'], b: 3, output: '%z'}]});
  assert.deepEqual(result.edges, []);
  assert.deepEqual(result.diagnostics.map(({code}) => code), ['invalid_operand_shape', 'invalid_operand']);
});

test('reports compiler fixtures deterministically and preserves negative constants', async () => {
  const baselineBytes = await readFile(new URL('../public/examples/baseline.zkir', import.meta.url));
  const candidateBytes = await readFile(new URL('../public/examples/changed.zkir', import.meta.url));
  const baseline = await analyzeArtifact(baselineBytes, 'baseline.zkir', 'test');
  const candidate = await analyzeArtifact(candidateBytes, 'changed.zkir', 'test');
  const comparison = compareArtifacts(baseline, candidate);
  assert.equal(baseline.warnings.length, 0);
  assert.equal(baseline.instructions[2].operands.find(operand => operand.value === '-0x02')?.kind, 'constant');
  const report = analysisJson(baseline, candidate, comparison);
  const roundTrip = await analyzeArtifact(baselineBytes, 'baseline.zkir', 'test');
  assert.equal(analysisJson(roundTrip, candidate, compareArtifacts(roundTrip, candidate)), report);
  const exported = JSON.parse(report);
  assert.equal(exported.schema_version, 1);
  assert.equal(exported.baseline.artifact.sha256, '806154b41fe78910a9e1f6580d0bf436d59bb5d4b1eba5dbe6fdf6677bf5e2ca');
  assert.equal(exported.baseline.artifact.compilerVersion, null);
  assert.equal(exported.baseline.graph.edges.length, 2);
  assert.deepEqual(comparison.histogramDelta, [{opcode: 'mul', before: 0, after: 1, delta: 1}]);
  assert.match(comparisonMarkdown(baseline, candidate, comparison), /\| mul \| 0 \| 1 \| 1 \|/);
});

test('decodes the Compact 0.31.0 fixtures with the pinned structural rules', async () => {
  const fixture = async version => parse(await readFile(
    new URL(`fixtures/compact-0.31-zkir-${version}.zkir`, import.meta.url), 'utf8'));
  const indexed = await fixture('2.0');
  const named = await fixture('3.0');
  assert.equal(indexed.decoder.status, 'complete');
  assert.equal(named.decoder.status, 'complete');
  assert.equal(indexed.instructions.length, 21);
  assert.equal(indexed.edges.length, 16);
  assert.deepEqual(indexed.edges.slice(0, 2).map(({source, target}) => [source, target]), [['input:0', '1'], ['0', '1']]);
  assert.deepEqual(named.edges.map(({source, target}) => [source, target]), [['input:%x.0', '0'], ['0', '1']]);
  assert.equal(named.hasOutputSignature, false);
  const withSignature = decode({...circuit, outputs: ['Scalar<BLS12-381>'],
    instructions: [{op: 'output', vals: ['%x']}]});
  assert.equal(withSignature.decoder.status, 'complete');
  assert.equal(withSignature.edges[0].field, 'vals');
});

// Synthetic fixtures are hand-written to exercise decoder edge cases; they are not compiler output.
const synthetic = async name => parse(await readFile(new URL(`fixtures/synthetic-${name}.zkir`, import.meta.url), 'utf8'));

test('2.0 rows after an unknown opcode are skipped with a structured reason', async () => {
  const result = await synthetic('2.0-unknown-opcode');
  assert.deepEqual(result.instructions.map(row => [row.known, row.decoded, row.skipReason ?? null]), [
    [true, true, null], [true, true, null],
    [false, false, null],
    [true, false, 'memory_indeterminate'], [true, false, 'memory_indeterminate'],
    [false, false, null],
  ]);
  const codes = result.diagnostics.map(({code, instructionIndex}) => [code, instructionIndex]);
  assert.deepEqual(codes, [['unknown_opcode', 2], ['unknown_opcode', 5], ['undecoded_after_unknown', 3]]);
  assert.match(result.diagnostics.at(-1).message, /Instructions 3–5 were not decoded.*unknown at instruction 2/);
  assert.equal(result.decoder.decodedInstructions, 2);
  assert.deepEqual(result.edges.map(edge => edge.target), ['0', '0', '1']);
  assert.equal(result.instructions[3].raw.op, 'add', 'raw data is preserved on skipped rows');
});

test('3.x unknown opcodes do not skip later rows or add an aggregate diagnostic', () => {
  const result = decode({...circuit, instructions: [{op: 'future_op'}, {op: 'assert', cond: '%x'}]});
  assert.equal(result.instructions[1].decoded, true);
  assert.equal(result.instructions[1].skipReason, undefined);
  assert.ok(!result.diagnostics.some(({code}) => code === 'undecoded_after_unknown'));
});

test('an unknown final 2.0 opcode adds no skipped-run diagnostic', () => {
  const result = decode({version: {major: 2, minor: 0}, num_inputs: 1, do_communications_commitment: false,
    instructions: [{op: 'assert', cond: 0}, {op: 'future_op'}]});
  assert.deepEqual(result.diagnostics.map(({code}) => code), ['unknown_opcode']);
});

test('multi-output, repeated array operands and optional guards resolve exactly', async () => {
  const result = await synthetic('3.1-multi-output');
  assert.equal(result.diagnostics.length, 0);
  assert.deepEqual(result.instructions[0].definitions, ['%q', '%r']);
  const hashEdges = result.edges.filter(edge => edge.target === '1').map(({source, label, element}) => [source, label, element]);
  assert.deepEqual(hashEdges, [['0', '%q', 0], ['0', '%q', 1], ['0', '%r', 2], ['input:%y', '%y', 3]]);
  const guarded = result.edges.filter(edge => edge.target === '3');
  assert.deepEqual(guarded.map(({field, source}) => [field, source]), [['guard', '1']]);
  assert.equal(result.edges.filter(edge => edge.target === '2').length, 0, 'omitted optional guard creates no edge');
  assert.deepEqual(result.edges.filter(edge => edge.target === '4').map(edge => edge.source), ['2', '3']);
});

test('future minor versions are rejected without partial decoding', async () => {
  const text = await readFile(new URL('fixtures/synthetic-future-version.zkir', import.meta.url), 'utf8');
  assert.throws(() => parse(text), error => error.code === 'unsupported_version');
});

test('unresolved operands never produce edges in any layout', () => {
  const named = decode({...circuit, instructions: [{op: 'add', a: '%missing', b: '0x01', output: '%y'}]});
  assert.deepEqual(named.edges, []);
  assert.deepEqual(named.diagnostics.map(({code}) => code), ['unresolved_identifier']);
  const indexed = decode({version: {major: 2, minor: 0}, num_inputs: 1, do_communications_commitment: false,
    instructions: [{op: 'assert', cond: 7}]});
  assert.deepEqual(indexed.edges, []);
  assert.deepEqual(indexed.diagnostics.map(({code}) => code), ['invalid_memory_index']);
});

test('decodes the stable upstream 3.2 instruction example and requires its output signature', async () => {
  const file = new URL('fixtures/upstream-3.2-types.zkir', import.meta.url);
  const artifact = JSON.parse(await readFile(file, 'utf8'));
  const result = decode(artifact);
  assert.equal(result.decoder.status, 'complete');
  assert.equal(result.decoder.revision, '7a51b3385bbf4bce3604df87a7c70867c9ab43c0');
  assert.deepEqual(result.instructions.map(row => row.opcode), ['load_constant', 'ec_mul_generator', 'from_coordinates', 'keccak256']);
  assert.deepEqual(result.edges.map(e => [e.source, e.target]), [['0', '1'], ['input:%x', '2'], ['input:%x', '2'], ['input:%x', '3']]);
  delete artifact.outputs;
  assert.throws(() => decode(artifact), {code: 'invalid_input'});
});
