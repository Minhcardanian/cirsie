import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {readFile} from 'node:fs/promises';
import {analyzeArtifact, compareArtifacts, comparisonMarkdown, analysisJson} from '../src/analysis.js';
import {lintAnalysis, newFindings} from '../src/lint.js';
import {locate} from '../src/locate.js';

const load = async file => analyzeArtifact(await readFile(file), file.split('/').pop(), 'test');

test('compiler output has no lint findings', async () => {
  for (const file of ['public/examples/baseline.zkir', 'public/examples/changed.zkir', 'public/examples/branching.zkir',
    'tests/fixtures/compact-0.31-zkir-2.0.zkir', 'tests/fixtures/compact-0.31-zkir-3.0.zkir']) {
    const {lint} = await load(file);
    assert.equal(lint.status, 'complete', file);
    assert.deepEqual(lint.findings, [], file);
    assert.ok(lint.sinks > 0, file);
  }
});

test('lint finds unused and unconstrained inputs, free witnesses and dead results', async () => {
  const {lint} = await load('tests/fixtures/synthetic-3.1-lint.zkir');
  assert.deepEqual(lint.findings.map(({code, input, instructionIndex}) => [code, input ?? instructionIndex]), [
    ['unused_input', '%unused.1'],
    ['unconstrained_input', '%loose.2'],
    ['unconstrained_witness', 0],
    ['no_effect', 2],
    ['unused_result', 3],
  ]);
  assert.deepEqual(lint.counts, {warning: 3, info: 2});
  // %used.0 reaches constrain_bits through #1, so it is not reported.
  assert.ok(!lint.findings.some(finding => finding.input === '%used.0' || finding.instructionIndex === 1));
});

test('lint is skipped rather than guessed when decoding is partial', async () => {
  const {lint} = await load('tests/fixtures/synthetic-2.0-unknown-opcode.zkir');
  assert.equal(lint.status, 'skipped');
  assert.equal(lint.reason, 'partial_decode');
  assert.deepEqual(lint.findings, []);
});

test('incomplete operand shapes skip lint even when every opcode is known', async () => {
  const artifact = JSON.parse(await readFile('public/examples/baseline.zkir', 'utf8'));
  delete artifact.instructions[0].a;
  const analysis = await analyzeArtifact(new TextEncoder().encode(JSON.stringify(artifact)), 'partial.zkir', 'test');
  assert.equal(analysis.decoder.status, 'partial');
  assert.ok(analysis.instructions.every(row => row.decoded));
  assert.equal(analysis.lint.status, 'skipped');
  assert.deepEqual(analysis.lint.findings, []);
});

test('indexed 2.0 inputs are named by position', () => {
  const lint = lintAnalysis({
    data: {version: {major: 2, minor: 0}, inputs: [{name: 'input 0'}, {name: 'input 1'}]},
    instructions: [{index: 0, opcode: 'assert', decoded: true, definitions: [], operands: [{kind: 'memory_index', value: 0}]}],
    edges: [{source: 'input:0', target: '0'}],
  });
  assert.deepEqual(lint.findings.map(finding => [finding.code, finding.input]), [['unused_input', '1']]);
  assert.match(lint.findings[0].message, /^Input 1 /);
});

test('comparisons report only findings the candidate introduces', async () => {
  const clean = await load('public/examples/baseline.zkir');
  const noisy = await load('tests/fixtures/synthetic-3.1-lint.zkir');
  const comparison = compareArtifacts(clean, noisy);
  assert.equal(comparison.lint.newFindings.length, 5);
  assert.deepEqual(compareArtifacts(noisy, noisy).lint.newFindings, []);
  assert.equal(newFindings({status: 'skipped'}, noisy.lint), null);
  const markdown = comparisonMarkdown(clean, noisy, comparison);
  assert.match(markdown, /## Lint/);
  assert.match(markdown, /New in candidate \(5\)/);
  const json = JSON.parse(analysisJson(clean, noisy, comparison));
  assert.equal(json.schema_version, 1);
  assert.equal(json.candidate.lint.counts.warning, 3);
});

test('locate maps instructions and inputs to line and character ranges', async () => {
  const text = await readFile('tests/fixtures/synthetic-3.1-lint.zkir', 'utf8');
  const {instructions, inputs} = locate(text);
  assert.equal(instructions.length, 5);
  assert.equal(inputs.length, 3);
  const lines = text.split('\n');
  assert.match(lines[instructions[1].start.line].slice(instructions[1].start.character), /^\{ "op": "mul"/);
  assert.equal(lines[inputs[2].start.line].slice(inputs[2].start.character, inputs[2].end.character),
    '{ "name": "%loose.2", "type": "Scalar<BLS12-381>" }');
});

test('locate handles escaped quotes, escaped keys, literals and every line ending', () => {
  const text = '{"inputs":[{"name":"%a\\\\"}],\r\n"instruc\\u0074ions":[\r{"op":"x","s":"\\"]"},\n1, true ,null]}';
  const {instructions, inputs} = locate(text);
  const slice = ({start, end}) => text.split(/\r\n|\r|\n/)[start.line].slice(start.character, end.line === start.line ? end.character : undefined);
  assert.deepEqual(inputs.map(slice), ['{"name":"%a\\\\"}']);
  assert.deepEqual(instructions.map(slice), ['{"op":"x","s":"\\"]"}', '1', 'true', 'null']);
  assert.deepEqual(instructions[0].start, {line: 2, character: 0});
  assert.deepEqual(instructions[1].start, {line: 3, character: 0});
});

test('locate ignores brackets inside strings and nested instruction arrays', () => {
  const text = '{"inputs":[{"name":"%a]{"}],"instructions":[{"op":"impact","inputs":["0x01",{"x":[1]}]},\n{"op":"output"}]}';
  const {instructions, inputs} = locate(text);
  assert.equal(inputs.length, 1);
  assert.equal(instructions.length, 2);
  assert.deepEqual(instructions[1].start, {line: 1, character: 0});
});
