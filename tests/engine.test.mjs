// The native engine must reproduce the JavaScript core byte for byte. These tests run every CLI mode both
// ways on the bundled circuits, the fixtures and hand-made edge cases. Without a built engine they are skipped;
// `npm run validate` builds it first.
import assert from 'node:assert/strict';
import {mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {runCli} from '../src/cli.js';
import {enginePath} from '../src/engine-node.js';
import {schemaSource} from '../scripts/engine-schema.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const engine = enginePath();
const skip = engine ? false : 'the engine is not built (cargo build --release --manifest-path engine/Cargo.toml)';

async function run(argv, withEngine, cwd = root) {
  let stdout = '', stderr = '';
  const code = await runCli(argv, {cwd, version: '9.9.9', engine: withEngine ? engine : null,
    stdout: {write: text => { stdout += text; }}, stderr: {write: text => { stderr += text; }}});
  return {code, stdout, stderr};
}

async function same(argv, cwd) {
  const [js, native] = [await run(argv, false, cwd), await run(argv, true, cwd)];
  assert.deepEqual(native, js, argv.join(' '));
  return js;
}

const object = (fields, instructions) => JSON.stringify({version: {major: 3, minor: 1}, inputs: [{name: '%x', type: 'Field'}],
  outputs: ['Field'], do_communications_commitment: false, instructions, ...fields});
const cases = {
  // Lone surrogates, astral characters, control characters, integer-like keys, -0, and exponent forms.
  'strings-and-keys.zkir': '{"version":{"major":3,"minor":1},"instructions":[{"op":"add","a":"%x","b":"%\\ud800","output":"%z",' +
    '"9":1,"zz":1e-7,"y":-0,"q":1.5e-7,"p":123.456e5,"t":2.5e-321,"w":"\\u0001\\u2028é😀\\ud83d\\ude00"},{"op":"output","vals":["%z"]}],' +
    '"inputs":[{"name":"%x","type":"Field","10":2,"2":1},{"name":"%x","type":"Field"}],"outputs":["Field"],' +
    '"do_communications_commitment":false,"extra":{"b":1,"a":[1,2],"a":3}}',
  'bom.zkir': '﻿' + object({}, [{op: 'output', vals: ['%x']}]),
  'lint.zkir': object({}, [{op: 'add', a: '%x', b: '%x', output: '%y'}, {op: 'private_input', guard: null, output: '%w', type: 'Field'},
    {op: 'mul', a: '%y', b: '%y', output: '%u'}, {op: 'output', vals: ['%x']}]),
  'unresolved.zkir': object({}, [{op: 'add', a: '%q', b: '%x', output: '%x'}, {op: 'nope', a: 1}, {op: 'add', a: '%x', b: '0x01', output: '%r'}]),
  'v2.zkir': JSON.stringify({version: {major: 2, minor: 0}, num_inputs: 2, do_communications_commitment: true,
    instructions: [{op: 'add', a: 0, b: 1}, {op: 'load_imm', imm: '0A'}, {op: 'mul', a: 2, b: 3}, {op: 'output', var: 4}, {op: 'add', a: 9, b: -0}]}),
  'v2-unknown.zkir': JSON.stringify({version: {major: 2, minor: 0}, num_inputs: 1, do_communications_commitment: false,
    instructions: [{op: 'add', a: 0, b: 0}, {op: 'mystery'}, {op: 'output', var: 1}]}),
  'deep.zkir': object({}, [{op: 'output', vals: ['%x'], deep: JSON.parse('['.repeat(45) + ']'.repeat(45))}]),
  'big-number.zkir': object({}, [{op: 'output', vals: ['%x']}]).replace('"Field"]', '"Field"],"n":9007199254740993'),
  'unsafe-number.zkir': object({}, [{op: 'output', vals: ['%x']}]).replace('"Field"]', '"Field"],"n":1e21'),
  'no-opcode.zkir': object({}, [{op: ''}]),
  'version.zkir': '{"version":{"major":1e21,"minor":0}}',
  'not-json.zkir': '{"version":',
  'array.zkir': '[1,2]',
};

test('the Rust schema tables match src/schema.js', async () => {
  assert.equal(await readFile(path.join(root, 'engine/src/schema.rs'), 'utf8'), schemaSource(),
    'Run node scripts/engine-schema.mjs after changing src/schema.js.');
});

test('the engine matches the JavaScript core on bundled circuits and fixtures', {skip}, async () => {
  const fixtures = (await readdir(path.join(root, 'tests/fixtures'))).filter(name => name.endsWith('.zkir')).map(name => `tests/fixtures/${name}`);
  const files = ['public/examples/baseline.zkir', 'public/examples/changed.zkir', 'public/examples/branching.zkir', ...fixtures];
  for (const file of files) {
    for (const mode of [['analyze'], ['analyze', '--json'], ['lint'], ['lint', '--json'], ['lint', '--sarif'],
      ['trace', '#2', '--json', '--direction', 'forward', '--depth', '6'], ['trace', '#0', '--limit', '1']]) await same([mode[0], file, ...mode.slice(1)]);
    for (const mode of [[], ['--json'], ['--markdown'], ['--sarif'], ['--fail-on', 'changes,lint,metadata']]) {
      await same(['diff', 'public/examples/baseline.zkir', file, ...mode]);
    }
  }
});

test('the engine matches the JavaScript core on edge cases and errors', {skip}, async t => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'cirsie-engine-'));
  t.after(() => rm(cwd, {recursive: true, force: true}));
  for (const [name, text] of Object.entries(cases)) await writeFile(path.join(cwd, name), text);
  await writeFile(path.join(cwd, 'utf.zkir'), Buffer.from([0xff, 0xfe]));
  await writeFile(path.join(cwd, '.cirsie.json'), JSON.stringify({ignore: [{code: 'no_effect', reason: 'Fixture'}, {code: 'unused_input', input: '%nobody', reason: 'Fixture'}]}));
  for (const name of [...Object.keys(cases), 'utf.zkir', 'missing.zkir']) {
    for (const mode of [['analyze', '--json'], ['lint', '--sarif'], ['trace', '#1'], ['trace', '#99'], ['trace', 'x'], ['analyze', '--max-instructions', '2']]) {
      await same([mode[0], name, ...mode.slice(1)], cwd);
    }
    await same(['diff', name, 'lint.zkir', '--markdown'], cwd);
    await same(['diff', 'lint.zkir', name, '--json'], cwd);
  }
  const lint = await same(['lint', 'strings-and-keys.zkir', '--json'], cwd);
  assert.equal(lint.code, 0);
});
