// Compile two corpus contracts with key generation and check that the circuit size Cirsie reads from each
// verifier key matches the k that the toolchain's own zkir-v3 reports for the same artifact.
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {mkdtemp, readdir, rm} from 'node:fs/promises';
import {homedir, tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {readProvingSize} from '../src/keys-node.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const compiler = process.env.CIRSIE_COMPACT ?? '0.37.0';
const contracts = ['tests/corpus/upstream/counter.compact', 'tests/corpus/upstream/calculator.compact'];

async function zkirTool() {
  const versions = path.join(homedir(), '.compact', 'versions', compiler);
  for (const target of await readdir(versions).catch(() => [])) {
    const tool = path.join(versions, target, 'zkir-v3');
    try { execFileSync(tool, ['--version'], {stdio: 'ignore'}); return tool; } catch {}
  }
  return null;
}

try {
  execFileSync('compact', ['compile', '+' + compiler, '--version'], {stdio: 'ignore'});
} catch (error) {
  if (error.code !== 'ENOENT') throw new Error(`Compact ${compiler} is required. Run compact update ${compiler} --no-set-default.`);
  console.log(`SKIP keys: install the Compact CLI and its ${compiler} toolchain.`);
  process.exit(0);
}
const tool = await zkirTool();
assert.ok(tool, `zkir-v3 from Compact ${compiler} was not found under ~/.compact/versions.`);
const work = await mkdtemp(path.join(tmpdir(), 'cirsie-keys-'));
try {
  const sizes = [];
  for (const contract of contracts) {
    const output = path.join(work, path.basename(contract, '.compact'));
    execFileSync('compact', ['compile', '+' + compiler, path.join(root, contract), output], {stdio: 'ignore'});
    for (const file of (await readdir(path.join(output, 'zkir'))).filter(name => name.endsWith('.zkir')).sort()) {
      const artifact = path.join(output, 'zkir', file);
      const size = await readProvingSize(artifact);
      assert.equal(size.status, 'read', `${file}: ${size.reason ?? 'no verifier key'}`);
      assert.ok(!size.stale, `${file}: verifier key older than the artifact`);
      // zkir-v3 logs its summary line to stderr.
      const {stdout, stderr} = spawnSync(tool, ['mock-compile', artifact], {encoding: 'utf8'});
      const k = Number((stdout + stderr).match(/\(k=(\d+), rows=\d+\)/)?.[1]);
      assert.equal(size.k, k, `${file}: Cirsie read k=${size.k}, zkir-v3 reports k=${k}`);
      sizes.push(`${path.basename(file, '.zkir')} ${k}`);
    }
  }
  console.log(`${sizes.length} verifier keys match zkir-v3 (Compact ${compiler}): ${sizes.join(', ')}`);
} finally {
  await rm(work, {recursive: true, force: true});
}
