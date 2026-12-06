// Rebuild the labeled corpus into a temporary directory and score exact finding subjects.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp, readFile, readdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {analyzeArtifact, compareArtifacts} from '../src/analysis.js';
import {diffFailures} from '../src/cli.js';

const corpus = fileURLToPath(new URL('../tests/corpus/', import.meta.url));
// The pinned compiler. Override with CIRSIE_COMPACT to try another release.
const compiler = process.env.CIRSIE_COMPACT ?? '0.37.0';

function compile(...args) {
  return execFileSync('compact', ['compile', '+' + compiler, ...args], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']});
}

function subject({code, input, instructionIndex}) {
  assert.equal(typeof code, 'string');
  assert.ok((typeof input === 'string') !== Number.isInteger(instructionIndex), 'Expected one finding subject');
  return JSON.stringify([code, input ?? instructionIndex]);
}

async function check(group, work) {
  const contracts = JSON.parse(await readFile(path.join(corpus, group, 'cases.json'), 'utf8'));
  const seen = new Set();
  const totals = {circuits: 0, matched: 0, extra: 0, missed: 0, largest: 0};
  for (const {source, circuits} of contracts) {
    assert.ok(!seen.has(source), `Duplicate corpus contract: ${source}`);
    seen.add(source);
    // A list names circuits that must be clean. An object maps each circuit to its labeled findings.
    const expectations = Array.isArray(circuits) ? Object.fromEntries(circuits.map(name => [name, []])) : circuits;
    const names = Object.keys(expectations).sort();
    if (Array.isArray(circuits)) assert.equal(names.length, circuits.length, `${source}: duplicate circuit`);
    assert.ok(names.length, `${source}: no labeled circuits`);

    const output = await mkdtemp(path.join(work, group + '-'));
    compile('--skip-zk', path.join(corpus, group, source), output);
    const artifacts = path.join(output, 'zkir');
    const emitted = (await readdir(artifacts)).filter(file => file.endsWith('.zkir')).sort();
    assert.deepEqual(emitted, names.map(name => name + '.zkir').sort(), `${source}: emitted circuit set changed`);
    for (const name of names) {
      const label = source + '/' + name;
      const analysis = await analyzeArtifact(await readFile(path.join(artifacts, name + '.zkir')), name, 'corpus');
      assert.equal(analysis.decoder.status, 'complete', `${label}: incomplete decoder coverage`);
      assert.equal(analysis.lint.status, 'complete', `${label}: lint skipped`);
      const formatted = new TextEncoder().encode(JSON.stringify(JSON.parse(await readFile(path.join(artifacts, name + '.zkir'), 'utf8'))));
      const rebuilt = await analyzeArtifact(formatted, name, 'corpus');
      assert.deepEqual(diffFailures(analysis, rebuilt, compareArtifacts(analysis, rebuilt), ['lint', 'instructions:+5%']),
        [], `${label}: formatting changed the CI gate`);
      const expected = expectations[name].map(subject);
      if (group === 'seeded') assert.ok(expected.length, `${label}: missing seeded expectation`);
      const extra = [];
      for (const finding of analysis.lint.findings) {
        const key = subject(finding);
        const index = expected.indexOf(key);
        if (index === -1) extra.push(key);
        else { expected.splice(index, 1); totals.matched++; }
      }
      totals.circuits++;
      totals.largest = Math.max(totals.largest, analysis.summary.instructions);
      totals.extra += extra.length;
      totals.missed += expected.length;
      if (extra.length || expected.length) {
        console.error(`${label}: unexpected ${extra.join(', ') || 'none'}, missing ${expected.join(', ') || 'none'}`);
      }
    }
  }
  return totals;
}

async function run() {
  let version;
  try {
    version = compile('--version').trim();
  } catch (error) {
    if (error.code === 'ENOENT') {
      const message = `Install the Compact CLI and its ${compiler} toolchain to run the corpus.`;
      if (process.argv.includes('--require-compiler')) throw new Error(message);
      console.log('SKIP corpus: ' + message);
      return;
    }
    throw new Error(`Compact ${compiler} is required. Run compact update ${compiler} --no-set-default.`, {cause: error});
  }
  assert.equal(version.split(/\s/)[0], compiler, 'Unexpected Compact compiler version');
  const work = await mkdtemp(path.join(tmpdir(), 'cirsie-corpus-'));
  try {
    const clean = await check('upstream', work);
    const seeded = await check('seeded', work);
    console.log(`Compact ${version}. Upstream: ${clean.circuits} circuits up to ${clean.largest} instructions, ` +
      `${clean.matched} labeled, ${clean.extra} unexpected, ${clean.missed} missed. ` +
      `Seeded: ${seeded.circuits} circuits, TP ${seeded.matched}, FP ${seeded.extra}, FN ${seeded.missed}.`);
    assert.ok(clean.circuits >= 10 && seeded.circuits >= 5, 'Expected at least 10 real and 5 seeded circuits');
    assert.equal(clean.extra + clean.missed + seeded.extra + seeded.missed, 0, 'Corpus findings differ from the labeled expectations');
  } finally {
    await rm(work, {recursive: true, force: true});
  }
}

await run();
