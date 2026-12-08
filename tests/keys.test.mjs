import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, utimes, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {cli} from './support/cli.mjs';
import {compareProvingSize, describeProvingSize, readVerifierKey} from '../src/keys.js';
import {readProvingSize, verifierKeyPath} from '../src/keys-node.js';
import {createToolRunner} from '../src/mcp.js';
import {createHost} from './support/vscode-host.mjs';

// The first 64 bytes of keys/rsvp.verifier from Compact 0.37.0 compiling Private Party (k = 13, 100 public inputs).
const rsvpHeader = Buffer.from('6d69646e696768743a76657269666965722d6b65795b76375d3ab52002000000000101000000000000000000' +
  '00040d64000000030d220000008639d5abf60379', 'hex');
const header = k => {
  const bytes = Uint8Array.from(rsvpHeader);
  bytes[46] = k; bytes[52] = k;
  return bytes;
};

test('reads k and the public-input count from a Midnight verifier key', () => {
  assert.deepEqual(readVerifierKey(rsvpHeader), {k: 13, publicInputs: 100, format: 'v7'});
  assert.deepEqual(readVerifierKey(header(6)), {k: 6, publicInputs: 100, format: 'v7'});
});

// Real v6 headers (midnight-zk-stdlib 1.x): Compact 0.31.0 bboard `post` (k = 13) and Battleship `acceptGame`
// (k = 14), and Compact 0.30.0 Counter `increment` (k = 5). Each k matches that toolchain's `zkir mock-compile`.
const v6 = {
  post: '6d69646e696768743a76657269666965722d6b65795b76365d3aad20010000000001010000000000000000010838000000030d22000000a336f909ba3d7f8501',
  acceptGame: '6d69646e696768743a76657269666965722d6b65795b76365d3aad20010000000001010000000000000000010853000000030e22000000ac38ced9b7935a621c',
  increment: '6d69646e696768743a76657269666965722d6b65795b76365d3aad14010000000001000000000000000000010809000000030513000000a2a95d863767e97e00',
};

test('reads the v6 layout written by Compact 0.30 and 0.31', () => {
  const read = hex => readVerifierKey(Buffer.from(hex, 'hex'));
  assert.deepEqual(read(v6.post), {k: 13, publicInputs: 56, format: 'v6'});
  assert.deepEqual(read(v6.acceptGame), {k: 14, publicInputs: 83, format: 'v6'});
  assert.deepEqual(read(v6.increment), {k: 5, publicInputs: 9, format: 'v6'});
  const wrongLibrary = Buffer.from(v6.post, 'hex');
  wrongLibrary[28] = 2;
  assert.deepEqual(readVerifierKey(wrongLibrary), {reason: 'unexpected standard library version'});
  assert.deepEqual(readVerifierKey(Buffer.from(v6.post, 'hex').subarray(0, 50)), {reason: 'verifier key is truncated'});
  // A v7 body under a v6 tag has the wrong library version, so the two layouts cannot be confused.
  assert.deepEqual(readVerifierKey(Buffer.concat([Buffer.from('midnight:verifier-key[v6]:'), rsvpHeader.subarray(26)])),
    {reason: 'unexpected standard library version'});
});

test('refuses keys it cannot read exactly instead of guessing', () => {
  const disagree = header(13);
  disagree[52] = 14;
  const halo2 = header(13);
  halo2[51] = 4;
  const future = Buffer.concat([Buffer.from('midnight:verifier-key[v8]:'), rsvpHeader.subarray(26)]);
  assert.match(readVerifierKey(disagree).reason, /disagree/);
  assert.match(readVerifierKey(halo2).reason, /halo2/);
  assert.match(readVerifierKey(future).reason, /v8 is not supported/);
  assert.match(readVerifierKey(rsvpHeader.subarray(0, 40)).reason, /truncated/);
  assert.match(readVerifierKey(Buffer.from('{"version":1}')).reason, /not a Midnight verifier key/);
  assert.deepEqual(readVerifierKey(header(0)), {reason: 'k = 0 is outside the valid range'});
  const unterminated = Buffer.concat([Buffer.from('midnight:verifier-key[v7A:'), rsvpHeader.subarray(26)]);
  assert.deepEqual(readVerifierKey(unterminated), {reason: 'unrecognized verifier key header'});
});

test('describes and compares sizes as domain facts', () => {
  const read = {status: 'read', k: 13, publicInputs: 100, format: 'v7', keyBytes: 2121, source: 'keys/rsvp.verifier',
    proverKeyBytes: 11_278_124};
  assert.equal(describeProvingSize(read),
    'k = 13 (a domain of 8,192 rows) from keys/rsvp.verifier, 100 public inputs, prover key 10.8 MiB');
  assert.match(describeProvingSize({...read, stale: true}), /older than the artifact/);
  assert.equal(describeProvingSize({status: 'missing'}), undefined);
  assert.deepEqual(compareProvingSize(read, {...read, k: 14}), {before: 13, after: 14, delta: 1, domainFactor: 2});
  assert.equal(compareProvingSize(read, {status: 'missing'}), null);
});

async function build(t, keys) {
  const root = await mkdtemp(path.join(tmpdir(), 'cirsie-keys-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const artifacts = {};
  for (const [name, k] of Object.entries(keys)) {
    const folder = path.join(root, name);
    await mkdir(path.join(folder, 'zkir'), {recursive: true});
    artifacts[name] = path.join(folder, 'zkir', 'circuit.zkir');
    await writeFile(artifacts[name], await readFile('public/examples/baseline.zkir'));
    if (k === undefined) continue;
    await mkdir(path.join(folder, 'keys'));
    await writeFile(path.join(folder, 'keys', 'circuit.verifier'), header(k));
    await writeFile(path.join(folder, 'keys', 'circuit.prover'), Buffer.alloc(4096));
  }
  return {root, artifacts};
}

test('finds the key the compiler writes beside the zkir folder and flags a stale one', async t => {
  const {artifacts} = await build(t, {small: 9, none: undefined});
  assert.equal(verifierKeyPath('/tmp/loose.zkir'), null);
  assert.equal(verifierKeyPath('/b/zkir/x.zkir'), path.join('/b', 'keys', 'x.verifier'));
  assert.deepEqual(await readProvingSize(artifacts.none), {status: 'missing'});
  const size = await readProvingSize(artifacts.small);
  assert.deepEqual(size, {status: 'read', k: 9, publicInputs: 100, format: 'v7', keyBytes: 64,
    source: 'keys/circuit.verifier', proverKeyBytes: 4096});
  const old = new Date(Date.now() - 60_000);
  await utimes(path.join(path.dirname(artifacts.small), '..', 'keys', 'circuit.verifier'), old, old);
  assert.equal((await readProvingSize(artifacts.small)).stale, true);
});

test('the CLI reports k, gates on growth and requires keys for the k rule', async t => {
  const {root, artifacts} = await build(t, {before: 13, after: 14, none: undefined});
  const run = argv => cli(argv, {cwd: root});
  assert.match((await run(['analyze', artifacts.before])).stdout, /circuit size k = 13 \(a domain of 8,192 rows\)/);
  const grew = await run(['diff', artifacts.before, artifacts.after, '--fail-on', 'k']);
  assert.equal(grew.code, 1);
  assert.match(grew.stdout, /circuit size k 13 → 14 \(proving domain ×2\)/);
  assert.match(grew.stderr, /circuit size rose k 13 → 14/);
  assert.equal((await run(['diff', artifacts.after, artifacts.before, '--fail-on', 'k'])).code, 0);
  const unknown = await run(['diff', artifacts.before, artifacts.none, '--fail-on', 'k']);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /circuit size unknown/);
  // A key left over from an older build must not pass the gate as if it were current.
  const old = new Date(Date.now() - 60_000);
  const afterKey = path.join(root, 'after', 'keys', 'circuit.verifier');
  await utimes(afterKey, old, old);
  const stale = await run(['diff', artifacts.before, artifacts.after, '--fail-on', 'k']);
  assert.equal(stale.code, 1);
  assert.match(stale.stdout, /circuit size not compared: k = 13 → verifier key older than the artifact/);
  assert.match(stale.stderr, /candidate has verifier key older than the artifact/);
  assert.match((await run(['diff', artifacts.before, artifacts.after, '--markdown'])).stdout,
    /- Circuit size not compared: k = 13 → verifier key older than the artifact/);
  await writeFile(afterKey, header(14).subarray(0, 40));
  const truncated = await run(['analyze', artifacts.after]);
  assert.match(truncated.stdout, /\n  circuit size unknown: verifier key is truncated/);
  assert.match((await run(['diff', artifacts.before, artifacts.after, '--fail-on', 'k'])).stderr,
    /candidate has unreadable verifier key: verifier key is truncated/);
  await writeFile(afterKey, header(14));
  const report = await run(['diff', artifacts.before, artifacts.after, '--markdown']);
  assert.match(report.stdout, /- Circuit size: k 13 → 14 \(proving domain ×2; read from the verifier keys\)/);
  const json = JSON.parse((await run(['diff', artifacts.before, artifacts.after, '--json'])).stdout);
  assert.equal(json.baseline.provingSize.k, 13);
  assert.deepEqual(json.comparison.provingSize, {before: 13, after: 14, delta: 1, domainFactor: 2});
});

test('MCP tools return the size with its source', async t => {
  const {root, artifacts} = await build(t, {before: 13, after: 12});
  const call = createToolRunner({cwd: root});
  const summary = await call('analyze_zkir', {path: artifacts.before});
  assert.equal(summary.provingSize.k, 13);
  assert.equal(summary.provingSize.source, path.join('keys', 'circuit.verifier'));
  const compared = await call('compare_zkir', {baseline: artifacts.before, candidate: artifacts.after});
  assert.deepEqual(compared.provingSize.change, {before: 13, after: 12, delta: -1, domainFactor: 0.5});
});

test('the sidebar shows the size for the baseline and its change for the candidate', async t => {
  const {artifacts} = await build(t, {before: 13, after: 15});
  const host = createHost();
  t.after(() => host.restore());
  await host.activate();
  assert.equal(await host.execute('zkirExplorer.openFile', host.uri(artifacts.before)), true);
  const baseline = host.root().find(row => row.label === 'Circuit size');
  assert.equal(baseline.description, 'k = 13');
  assert.match(baseline.tooltip, /^Circuit size k = 13 \(a domain of 8,192 rows\)/);
  await host.execute('zkirExplorer.compare', host.uri(artifacts.after));
  const candidate = host.child(host.root().find(row => String(row.label).startsWith('Candidate:')), 'Circuit size');
  assert.equal(candidate.description, 'k 13 → 15 · domain ×4');
  // Key generation finishes after the zkir is written, so the key file has its own watcher.
  const keyWatcher = host.watchers.findLast(entry => !entry.disposed && entry.pattern.pattern === 'circuit.verifier');
  assert.ok(keyWatcher && keyWatcher.created.length && keyWatcher.deleted.length, 'the verifier key is watched for creation and changes');
});

test('the CLI and the sidebar read the same answer from an odd key file', async t => {
  // The two readers once disagreed: only the extension capped the size, and only the CLI rejected a folder.
  const {root, artifacts} = await build(t, {large: 9, folder: undefined});
  const largeKey = path.join(root, 'large', 'keys', 'circuit.verifier');
  await writeFile(largeKey, Buffer.concat([header(9), Buffer.alloc(1024 * 1024)]));
  await mkdir(path.join(root, 'folder', 'keys', 'circuit.verifier'), {recursive: true});
  const host = createHost();
  t.after(() => host.restore());
  await host.activate();
  for (const [name, reason] of [['large', 'the file is larger than a verifier key'], ['folder', 'not a regular file']]) {
    assert.deepEqual(await readProvingSize(artifacts[name]), {status: 'unreadable', reason, source: 'keys/circuit.verifier'});
    assert.equal(await host.execute('zkirExplorer.openFile', host.uri(artifacts[name])), true, host.errors.join(' '));
    const row = host.root().find(row => row.label === 'Circuit size');
    assert.equal(row.description, 'Unknown · unreadable verifier key', name);
    assert.equal(row.tooltip, `Circuit size unknown: ${reason} (keys/circuit.verifier).`, name);
    const analyzed = await cli(['analyze', artifacts[name]], {cwd: root});
    assert.ok(analyzed.stdout.includes(`circuit size unknown: ${reason} (keys/circuit.verifier)`), analyzed.stdout);
  }
});
