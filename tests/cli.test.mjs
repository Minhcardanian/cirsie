import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {runCli} from '../src/cli.js';
import {trace} from '../src/trace.js';
import {readFile} from 'node:fs/promises';
import {analyzeArtifact} from '../src/analysis.js';

const run = async (...argv) => {
  let stdout = '', stderr = '';
  const code = await runCli(argv, {stdout: {write: text => { stdout += text; }}, stderr: {write: text => { stderr += text; }}});
  return {code, stdout, stderr};
};

test('analyze prints a summary and the JSON export', async () => {
  const text = await run('analyze', 'public/examples/branching.zkir');
  assert.equal(text.code, 0);
  assert.match(text.stdout, /branching\.zkir · ZKIR 3\.1 · complete decode/);
  const json = await run('analyze', 'public/examples/branching.zkir', '--json');
  assert.equal(JSON.parse(json.stdout).baseline.summary.instructions, 22);
});

test('--max-instructions raises or lowers the instruction limit within its range', async () => {
  const refused = await run('analyze', 'public/examples/branching.zkir', '--max-instructions', '21');
  assert.equal(refused.code, 2);
  assert.match(refused.stderr, /22 instructions, above the instruction limit \(21\)\. Raise the instruction limit to open it\.\nRaise the limits with --max-bytes and --max-instructions\./);
  assert.equal((await run('analyze', 'public/examples/branching.zkir', '--max-instructions', '22')).code, 0);
  for (const value of ['0', '500001', 'many']) {
    const usage = await run('analyze', 'public/examples/branching.zkir', '--max-instructions', value);
    assert.equal(usage.code, 2);
    assert.match(usage.stderr, /--max-instructions needs an integer from 1 to 500000/);
  }
});

test('lint exits 1 only when a --fail-on severity is present', async () => {
  assert.equal((await run('lint', 'tests/fixtures/synthetic-3.1-lint.zkir')).code, 0);
  assert.equal((await run('lint', 'tests/fixtures/synthetic-3.1-lint.zkir', '--fail-on', 'warning')).code, 1);
  assert.equal((await run('lint', 'public/examples/branching.zkir', '--fail-on', 'info')).code, 0);
  assert.equal((await run('lint', 'tests/fixtures/synthetic-3.1-lint.zkir', '--fail-on', 'note')).code, 1);
  assert.match((await run('lint', 'tests/fixtures/synthetic-3.1-lint.zkir')).stdout, /^  note    unused_result /m);
  const json = JSON.parse((await run('lint', 'tests/fixtures/synthetic-3.1-lint.zkir', '--json')).stdout);
  assert.equal(json.findings.length, 5);
  assert.equal((await run('lint', 'x.zkir', '--fail-on', 'loud')).code, 2);
});

test('diff gates on opcode growth, instruction growth, metadata and lint', async () => {
  const base = 'public/examples/baseline.zkir', changed = 'public/examples/changed.zkir';
  const passing = await run('diff', base, changed, '--fail-on', 'opcode:add,instructions:+50%,metadata');
  assert.equal(passing.code, 0, passing.stderr);
  const failing = await run('diff', base, changed, '--fail-on', 'opcode:mul,instructions:+0,changes');
  assert.equal(failing.code, 1);
  assert.match(failing.stderr, /mul count rose 0 → 1/);
  assert.match(failing.stderr, /instructions grew 4 → 5/);
  assert.match(failing.stderr, /instruction differences/);
  const lint = await run('diff', base, 'tests/fixtures/synthetic-3.1-lint.zkir', '--fail-on', 'lint');
  assert.equal(lint.code, 1);
  assert.match(lint.stderr, /5 new lint findings/);
  assert.match((await run('diff', base, changed, '--markdown')).stdout, /^# Circuit comparison/);
  assert.equal((await run('diff', base, changed, '--fail-on', 'nonsense')).code, 2);
});

test('trace walks dependencies within depth and reports what lies beyond', async () => {
  const analysis = await analyzeArtifact(await readFile('public/examples/branching.zkir'), 'branching.zkir', 'test');
  const back = trace(analysis, 12, {depth: 1});
  assert.deepEqual(back.nodes.map(node => node.id).sort(), ['12', '5', '7', 'input:%chooseLeft.4'].sort());
  assert.ok(back.beyondDepth > 0);
  const forward = trace(analysis, 3, {direction: 'forward', depth: 5, limit: 3});
  assert.equal(forward.nodes.length, 3);
  assert.equal(forward.truncated, true);
  assert.throws(() => trace(analysis, 99), RangeError);
  const text = await run('trace', 'public/examples/branching.zkir', '#12', '--depth', '1');
  assert.match(text.stdout, /backward trace from #12 cond_select/);
});

test('usage errors exit 2 with a hint', async () => {
  for (const argv of [['frobnicate'], ['analyze'], ['trace', 'public/examples/baseline.zkir', 'x'], ['analyze', '--depth', '0']]) {
    const result = await run(...argv);
    assert.equal(result.code, 2, argv.join(' '));
    assert.match(result.stderr, /^cirsie: /);
  }
  assert.equal((await run('lint', 'does-not-exist.zkir')).code, 2);
  assert.equal((await run('--help')).code, 0);
});

test('the executable runs from a shell', async () => {
  const {stdout} = await promisify(execFile)(process.execPath, ['bin/cirsie.mjs', 'lint', 'public/examples/baseline.zkir']);
  assert.match(stdout, /0 warnings, 0 notes/);
});
