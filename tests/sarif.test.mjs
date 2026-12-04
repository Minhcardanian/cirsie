import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Validator} from 'jsonschema';
import {runCli} from '../src/cli.js';

const schema = JSON.parse(await readFile(new URL('./sarif/sarif-schema-2.1.0.json', import.meta.url), 'utf8'));
const validator = new Validator();
const clean = 'public/examples/baseline.zkir', noisy = 'tests/fixtures/synthetic-3.1-lint.zkir';
async function cli(args, cwd = process.cwd()) {
  let output = '', error = '';
  const code = await runCli(args, {cwd, version: '1.2.3', stdout: {write: s => output += s}, stderr: {write: s => error += s}});
  return {output, error, code};
}
function checked(response, code) {
  assert.equal(response.code, code, response.error);
  const log = JSON.parse(response.output);
  const validation = validator.validate(log, schema);
  assert.equal(validation.valid, true, validation.errors.join('\n'));
  return log.runs[0];
}

test('SARIF lint encodes paths and exact UTF-16 regions, including an escaped JSON key and CR lines', async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'cirsie-sarif-'));
  try {
    const name = 'sample #%.zkir';
    const source = (await readFile(noisy, 'utf8')).replace(/\n/g, '\r').replace('"inputs"', '"in\\u0070uts"')
      .replaceAll('%used.0', '%😀a.0').replace('},\r    { "name": "%unused.1"', '}, { "name": "%unused.1"');
    await writeFile(path.join(cwd, name), source);
    const run = checked(await cli(['lint', name, '--sarif', '--fail-on', 'warning'], cwd), 1);
    assert.equal(run.columnKind, 'utf16CodeUnits');
    assert.deepEqual(run.newlineSequences, ['\r\n', '\n', '\r']);
    assert.equal(run.results.length, 5);
    assert.equal(run.results.filter(r => r.level === 'warning').length, 3);
    const rules = new Map(run.tool.driver.rules.map(r => [r.id, r]));
    for (const item of run.results) assert.ok(rules.get(item.ruleId).help.text);
    const physical = run.results[0].locations[0].physicalLocation;
    assert.equal(physical.artifactLocation.uri, 'sample%20%23%25.zkir');
    const {startLine, startColumn, endLine, endColumn} = physical.region;
    assert.equal(startLine, endLine);
    assert.deepEqual(JSON.parse(source.split('\r')[startLine - 1].slice(startColumn - 1, endColumn - 1)).name, '%unused.1');
    physical.region.startLine = 0;
    assert.equal(validator.validate({version: '2.1.0', runs: [run]}, schema).valid, false);
  } finally { await rm(cwd, {recursive: true, force: true}); }
});

test('diff SARIF includes the surviving candidate alerts and marks introduced findings', async () => {
  const same = checked(await cli(['diff', noisy, noisy, '--sarif', '--fail-on', 'lint']), 0);
  assert.equal(same.results.length, 5);
  assert.ok(same.results.every(r => r.baselineState === 'unchanged'));
  const changed = checked(await cli(['diff', clean, noisy, '--sarif', '--fail-on', 'lint']), 1);
  assert.equal(changed.results.length, 5);
  assert.ok(changed.results.every(r => r.baselineState === 'new'));
  const partial = checked(await cli(['diff', 'tests/fixtures/synthetic-2.0-unknown-opcode.zkir', noisy, '--sarif', '--fail-on', 'lint']), 1);
  assert.ok(partial.results.every(r => !Object.hasOwn(r, 'baselineState')));
  assert.match(JSON.stringify(partial.invocations), /partial/i);
});

test('indexed inputs use the artifact location and growth-only gates remain valid SARIF', async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'cirsie-sarif-'));
  try {
    await writeFile(path.join(cwd, 'old.zkir'), JSON.stringify({version: {major: 2, minor: 0}, num_inputs: 1,
      do_communications_commitment: true, instructions: []}));
    const run = checked(await cli(['lint','old.zkir','--sarif'], cwd), 0);
    assert.equal(run.results[0].locations[0].physicalLocation.artifactLocation.uri, 'old.zkir');
    assert.equal(run.results[0].locations[0].physicalLocation.region, undefined);
  } finally { await rm(cwd, {recursive: true, force: true}); }
  const result = await cli(['diff', clean, 'public/examples/changed.zkir', '--sarif', '--fail-on', 'instructions:+5%']);
  assert.deepEqual(checked(result, 1).results, []);
  assert.match(result.error, /instructions grew/);
  for (const args of [['analyze', clean, '--sarif'], ['lint', clean, '--sarif', '--json']]) assert.equal((await cli(args)).code, 2);
});

test('an aligned row survives an insertion while a different dead witness is new', async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'cirsie-sarif-'));
  try {
    const a = {version: {major: 3, minor: 1}, do_communications_commitment: false, inputs: [], outputs: [],
      instructions: [{op: 'private_input', output: '%old', type: 'Scalar<BLS12-381>'},
        {op: 'private_input', output: '%survives', type: 'Scalar<BLS12-381>'}]};
    const b = {...a, instructions: [a.instructions[1], {...a.instructions[0], output: '%different'}]};
    await writeFile(path.join(cwd, 'a.zkir'), JSON.stringify(a));
    await writeFile(path.join(cwd, 'b.zkir'), JSON.stringify(b));
    const run = checked(await cli(['diff', 'a.zkir', 'b.zkir', '--sarif', '--fail-on', 'lint'], cwd), 1);
    assert.deepEqual(run.results.map(r => r.baselineState), ['unchanged', 'new']);
    await writeFile(path.join(cwd, 'b.zkir'), JSON.stringify({...a, instructions: a.instructions.slice().reverse()}));
    const moved = checked(await cli(['diff', 'a.zkir', 'b.zkir', '--sarif', '--fail-on', 'lint'], cwd), 0);
    assert.ok(moved.results.every(r => r.baselineState === 'unchanged'));
    await writeFile(path.join(cwd, 'b.zkir'), JSON.stringify({...a, inputs: [null, {name: '%extra', type: 'Field'}]}));
    const partial = checked(await cli(['diff', 'a.zkir', 'b.zkir', '--sarif', '--fail-on', 'lint'], cwd), 1);
    assert.deepEqual(partial.results, []);
    assert.match(JSON.stringify(partial.invocations), /partial/);
  } finally { await rm(cwd, {recursive: true, force: true}); }
});
