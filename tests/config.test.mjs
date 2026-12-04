import test from 'node:test';
import assert from 'node:assert/strict';
import {copyFile, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {parseConfig} from '../src/config.js';
import {runCli} from '../src/cli.js';
import {createToolRunner} from '../src/mcp.js';

test('config rejects ambiguous typos and malformed entries', () => {
  for (const entry of [{code: 'unused_input', reason: '   '}, {code: 'unused_input', reason: 'why', instrucion: 0},
    {code: 'not_a_rule', reason: 'why'}, {code: 'unused_result', instruction: -1, reason: 'why'}]) {
    assert.throws(() => parseConfig(JSON.stringify({ignore: [entry]})), /ignore/);
  }
});

test('one reasoned policy controls CLI, MCP, SARIF and the export while preserving raw evidence', async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'cirsie-config-'));
  try {
    await copyFile('tests/fixtures/synthetic-3.1-lint.zkir', path.join(cwd, 'noisy.zkir'));
    await copyFile('public/examples/baseline.zkir', path.join(cwd, 'clean.zkir'));
    const entries = ['unused_input', 'unconstrained_input', 'unconstrained_witness', 'no_effect', 'unused_result']
      .map(code => ({code, reason: 'Independently measured'}));
    entries[0].input = '%unused.1';
    entries[2].instruction = 0;
    entries.push({code: 'unused_input', input: '%absent', reason: 'Former parameter'});
    await writeFile(path.join(cwd, '.cirsie.json'), '\ufeff' + JSON.stringify({ignore: entries}));
    const cli = async (...args) => {
      let out = '', err = '';
      const code = await runCli(args, {cwd, stdout: {write: s => out += s}, stderr: {write: s => err += s}});
      return {out, err, code};
    };
    const diff = await cli('diff','clean.zkir','noisy.zkir','--fail-on','lint','--sarif');
    assert.equal(diff.code, 0, diff.err);
    assert.match(diff.err, /noisy.zkir.*no match|no match.*noisy.zkir/i);
    const run = JSON.parse(diff.out).runs[0];
    assert.ok(run.invocations[0].toolExecutionNotifications.some(n => n.message.text.includes('%absent')));
    assert.match((await cli('diff', 'clean.zkir', 'noisy.zkir', '--markdown')).out, /noisy.*%absent/);
    assert.equal(run.results.length, 5);
    assert.ok(run.results.every(r => r.baselineState === 'new' && r.suppressions[0].kind === 'external' &&
      r.suppressions[0].status === 'accepted' && r.suppressions[0].justification === 'Independently measured'));
    const evidence = JSON.parse((await cli('diff','clean.zkir','noisy.zkir','--json')).out);
    assert.equal(evidence.schema_version, 1);
    assert.equal(evidence.candidate.lint.findings.length, 5);
    assert.equal(evidence.candidate.lint.activeFindings.length, 0);
    assert.equal(evidence.comparison.lint.newFindings.length, 5);
    assert.deepEqual(evidence.comparison.lint.newActiveFindings, []);
    assert.equal((await cli('lint','noisy.zkir','--fail-on','warning')).code, 0);
    const mcp = createToolRunner({cwd});
    const compared = await mcp('compare_zkir', {baseline: 'clean.zkir', candidate: 'noisy.zkir', limit: 0});
    assert.equal(compared.unmatchedCount.candidate, 1);
    assert.equal(compared.unmatched.candidate[0].input, '%absent');
    const lint = await mcp('lint_zkir', {path:'noisy.zkir'});
    assert.equal(lint.accepted.length, 5);
    assert.equal(lint.unmatched.length, 1);
    assert.deepEqual(lint.findings, []);
    const data = JSON.parse(await readFile(path.join(cwd, 'noisy.zkir'), 'utf8'));
    data.instructions.unshift({op: 'assert', cond: '0x01'});
    await writeFile(path.join(cwd, 'moved.zkir'), JSON.stringify(data));
    assert.equal((await cli('diff','noisy.zkir','moved.zkir','--fail-on','lint')).code, 1);
    await writeFile(path.join(cwd, '.cirsie.json'), '{bad json');
    assert.equal((await cli('lint','noisy.zkir','--fail-on','warning')).code, 2);
  } finally { await rm(cwd, {recursive:true, force:true}); }
});
