// Compile corpus contracts with key generation and check that the circuit size Cirsie reads from each
// verifier key matches the k that the same toolchain's own ZKIR tool reports for the artifact.
// The pinned compiler writes v7 keys. Compact 0.31.0, when installed, also checks the older v6 layout.
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {mkdtemp, readdir, rm} from 'node:fs/promises';
import {homedir, tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {readProvingSize} from '../src/keys-node.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const compiler = process.env.CIRSIE_COMPACT ?? '0.37.0';
const toolchains = [
  {compiler, tool: 'zkir-v3', format: 'v7', required: true,
    contracts: ['tests/corpus/upstream/counter.compact', 'tests/corpus/upstream/calculator.compact']},
  // Compact 0.31.0 emits ZKIR 2.0, which its `zkir` tool reads. Counter accepts language versions from 0.20.
  {compiler: '0.31.0', tool: 'zkir', format: 'v6', required: false, contracts: ['tests/corpus/upstream/counter.compact']},
];

async function zkirTool(version, name) {
  const versions = path.join(homedir(), '.compact', 'versions', version);
  for (const target of await readdir(versions).catch(() => [])) {
    const tool = path.join(versions, target, name);
    try { execFileSync(tool, ['--version'], {stdio: 'ignore'}); return tool; } catch {}
  }
  return null;
}

const installed = version => {
  try {
    execFileSync('compact', ['compile', '+' + version, '--version'], {stdio: 'ignore'});
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    return false;
  }
};

const cli = installed(compiler);
if (cli === undefined) {
  console.log(`SKIP keys: install the Compact CLI and its ${compiler} toolchain.`);
  process.exit(0);
}
if (!cli) throw new Error(`Compact ${compiler} is required. Run compact update ${compiler} --no-set-default.`);
const work = await mkdtemp(path.join(tmpdir(), 'cirsie-keys-'));
const lines = [];
try {
  for (const chain of toolchains) {
    if (!chain.required && !installed(chain.compiler)) {
      lines.push(`${chain.format}: skipped, Compact ${chain.compiler} is not installed`);
      continue;
    }
    const tool = await zkirTool(chain.compiler, chain.tool);
    assert.ok(tool, `${chain.tool} from Compact ${chain.compiler} was not found under ~/.compact/versions.`);
    const sizes = [];
    for (const contract of chain.contracts) {
      const output = path.join(work, chain.compiler, path.basename(contract, '.compact'));
      execFileSync('compact', ['compile', '+' + chain.compiler, path.join(root, contract), output], {stdio: 'ignore'});
      for (const file of (await readdir(path.join(output, 'zkir'))).filter(name => name.endsWith('.zkir')).sort()) {
        const artifact = path.join(output, 'zkir', file);
        const size = await readProvingSize(artifact);
        assert.equal(size.status, 'read', `${file}: ${size.reason ?? 'no verifier key'}`);
        assert.equal(size.format, chain.format, `${file}: Compact ${chain.compiler} wrote a ${size.format} key`);
        assert.ok(!size.stale, `${file}: verifier key older than the artifact`);
        // Both ZKIR tools log their summary line to stderr.
        const {stdout, stderr} = spawnSync(tool, ['mock-compile', artifact], {encoding: 'utf8'});
        const k = Number((stdout + stderr).match(/\(k=(\d+), rows=\d+\)/)?.[1]);
        assert.equal(size.k, k, `${file}: Cirsie read k=${size.k}, ${chain.tool} reports k=${k}`);
        sizes.push(`${path.basename(file, '.zkir')} ${k}`);
      }
    }
    lines.push(`${sizes.length} ${chain.format} ${sizes.length === 1 ? 'key matches' : 'keys match'} ${chain.tool} (Compact ${chain.compiler}): ${sizes.join(', ')}`);
  }
  console.log(lines.join('; '));
} finally {
  await rm(work, {recursive: true, force: true});
}
