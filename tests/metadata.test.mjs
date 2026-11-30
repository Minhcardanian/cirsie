import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {readFile} from 'node:fs/promises';
import {analysisJson, analyzeArtifact, compareArtifacts, comparisonMarkdown} from '../src/analysis.js';

const field = 'Scalar<BLS12-381>';
const base = () => ({
  version: {major: 3, minor: 1},
  do_communications_commitment: false,
  inputs: [{name: '%a', type: field}, {name: '%b', type: 'Uint<8>'}],
  outputs: [field],
  instructions: [{op: 'add', output: '%t', a: '%a', b: '%b'}],
});
const load = (value, name = 'x.zkir', spacing) =>
  analyzeArtifact(new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value, null, spacing)), name, 'test');
async function compare(before, after, spacing) {
  const a = await load(before, 'a.zkir'), b = await load(after, 'b.zkir', spacing);
  const comparison = compareArtifacts(a, b);
  return {a, b, comparison, markdown: comparisonMarkdown(a, b, comparison), json: JSON.parse(analysisJson(a, b, comparison))};
}

test('input order alone is reported in comparison, Markdown and JSON', async () => {
  const after = base(); after.inputs.reverse();
  const {comparison, markdown, json} = await compare(base(), after);
  assert.equal(comparison.changes.length, 0);
  assert.equal(comparison.metadata.inputs.changed, true);
  assert.equal(comparison.metadata.inputs.reordered, true);
  assert.equal(comparison.metadata.outputs.changed, false);
  assert.match(markdown, /No instruction differences\./);
  assert.match(markdown, /Inputs: changed \(reordered\)/);
  assert.equal(json.comparison.metadata.inputs.reordered, true);
});

test('output types alone are reported', async () => {
  const after = base(); after.outputs = ['Bytes<32>'];
  const {comparison, markdown, json} = await compare(base(), after);
  assert.equal(comparison.metadata.outputs.status, 'compared');
  assert.equal(comparison.metadata.outputs.changed, true);
  assert.deepEqual(comparison.metadata.outputs.after, ['Bytes<32>']);
  assert.match(markdown, /Output types: changed/);
  assert.equal(json.comparison.metadata.outputs.changed, true);
});

test('communications commitment flag alone is reported', async () => {
  const after = base(); after.do_communications_commitment = true;
  const {comparison, markdown, json} = await compare(base(), after);
  assert.deepEqual(comparison.metadata.commitment, {before: false, after: true, changed: true});
  assert.match(markdown, /Communications commitment: false → true \(changed\)/);
  assert.equal(json.comparison.metadata.commitment.changed, true);
});

test('absent and empty output signatures stay distinct', async () => {
  const legacy = {version: {major: 3, minor: 0}, do_communications_commitment: false,
    inputs: [{name: '%a', type: field}], instructions: [{op: 'copy', output: '%t', val: '%a'}]};
  const withEmpty = {...legacy, outputs: []};
  const {comparison, markdown} = await compare(legacy, withEmpty);
  assert.equal(comparison.metadata.outputs.status, 'one-side-unavailable');
  assert.equal(comparison.metadata.outputs.unavailable, 'baseline');
  assert.equal(comparison.metadata.outputs.changed, null);
  assert.deepEqual(comparison.metadata.outputs.after, []);
  assert.match(markdown, /Output types: unavailable in baseline/);
  const both = await compare(legacy, legacy);
  assert.equal(both.comparison.metadata.outputs.status, 'unavailable');
  assert.match(both.markdown, /Output types: unavailable in both/);
  const empties = await compare(withEmpty, withEmpty);
  assert.equal(empties.comparison.metadata.outputs.status, 'compared');
  assert.equal(empties.comparison.metadata.outputs.changed, false);
});

test('indexed inputs compare by count', async () => {
  const indexed = n => ({version: {major: 2, minor: 0}, num_inputs: n, do_communications_commitment: false,
    instructions: [{op: 'load_imm', imm: '01'}]});
  const {comparison, markdown} = await compare(indexed(1), indexed(2));
  assert.equal(comparison.metadata.inputs.basis, 'count');
  assert.equal(comparison.metadata.inputs.changed, true);
  assert.match(markdown, /Inputs: 1 → 2 \(count only, changed\)/);
});

test('whitespace-only edits differ from byte-identical input', async () => {
  const same = await compare(base(), base());
  assert.equal(same.comparison.provenance.state, 'identical-bytes');
  assert.match(same.markdown, /byte-identical/);
  const spaced = await compare(base(), base(), 4);
  assert.equal(spaced.comparison.provenance.state, 'content-identical');
  assert.equal(spaced.comparison.provenance.bytesIdentical, false);
  assert.equal(spaced.comparison.provenance.contentIdentical, true);
  assert.notEqual(spaced.a.artifact.sha256, spaced.b.artifact.sha256);
  assert.equal(spaced.a.artifact.contentSha256, spaced.b.artifact.contentSha256);
  assert.match(spaced.markdown, /Parsed content is identical; only formatting differs/);
  assert.equal(spaced.json.comparison.provenance.state, 'content-identical');
});

test('matching compared fields with different hashes is stated plainly', async () => {
  const after = base(); after.unrelated_extension = {note: 1};
  const {comparison, markdown} = await compare(base(), after);
  assert.equal(comparison.provenance.state, 'content-differs');
  assert.equal(comparison.fieldsMatch, true);
  assert.match(markdown, /Compared fields match; artifact hashes differ\./);
});

test('bundled example still reports 4 → 5 instructions and mul 0 → 1', async () => {
  const read = async name => load(await readFile(new URL(`../public/examples/${name}.zkir`, import.meta.url), 'utf8'), `${name}.zkir`);
  const a = await read('baseline'), b = await read('changed');
  const comparison = compareArtifacts(a, b);
  const markdown = comparisonMarkdown(a, b, comparison);
  assert.match(markdown, /Instructions: 4 → 5/);
  assert.match(markdown, /\| mul \| 0 \| 1 \| 1 \|/);
  assert.equal(comparison.fieldsMatch, false);
  assert.deepEqual(comparison.histogramDelta.find(row => row.opcode === 'mul'), {opcode: 'mul', before: 0, after: 1, delta: 1});
  assert.equal(JSON.parse(analysisJson(a, b, comparison)).schema_version, 1);
});

test('each artifact keeps its own decoder status', async () => {
  const broken = base(); broken.instructions.push({op: 'no_such_op'});
  const {comparison, markdown} = await compare(base(), broken);
  assert.deepEqual(comparison.coverage, {baseline: 'complete', candidate: 'partial'});
  assert.match(markdown, /complete \(0 diagnostics/);
});
