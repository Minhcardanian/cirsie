import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rename, rm, utimes, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {analyzeArtifact} from '../src/analysis.js';
import {createAnalysisCache} from '../src/artifact-cache.js';
import {createToolRunner} from '../src/mcp.js';

test('MCP shares parsing across tools and rechecks the bytes even when a build preserves mtime and size', async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'cirsie-mcp-cache-'));
  try {
    const file = path.join(cwd, 'example.zkir'), fixed = new Date(1200000000000);
    const first = await readFile('public/examples/baseline.zkir', 'utf8');
    await writeFile(file, first);
    await utimes(file, fixed, fixed);
    let parses = 0;
    const call = createToolRunner({cwd, analyze: (...args) => { parses++; return analyzeArtifact(...args); }});
    const original = await call('analyze_zkir', {path: 'example.zkir'});
    await call('lint_zkir', {path: 'example.zkir'});
    await call('compare_zkir', {baseline: 'example.zkir', candidate: 'example.zkir'});
    assert.equal(parses, 1);
    await writeFile(path.join(cwd, '.cirsie.json'), '{"ignore":[{"code":"unused_input","reason":"Reserved"}]}');
    assert.equal((await call('lint_zkir', {path: 'example.zkir'})).unmatched.length, 1);
    assert.equal(parses, 1);
    const changed = first.replace('0x01', '0x02');
    assert.notEqual(changed, first);
    await writeFile(file, changed);
    await utimes(file, fixed, fixed);
    const rebuilt = await call('analyze_zkir', {path: 'example.zkir'});
    assert.equal(parses, 2);
    assert.notEqual(original.artifact.sha256, rebuilt.artifact.sha256);
    await rm(file);
    await assert.rejects(call('analyze_zkir', {path: 'example.zkir'}));
  } finally { await rm(cwd, {recursive:true, force:true}); }
});

test('concurrent callers of an unchanged path share parsing, failed parses can retry, and LRU evicts the oldest path', async t => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'cirsie-mcp-cache-'));
  t.after(() => rm(cwd, {recursive: true, force: true}));
  let parses = 0;
  const load = createAnalysisCache({cwd, analyze: bytes => {
    parses++;
    if (parses === 1) throw Error('Initial parse failed.');
    return bytes.toString();
  }});
  await writeFile(path.join(cwd, '0.zkir'), 'zero');
  await assert.rejects(load('0.zkir'), /Initial parse failed/);
  assert.deepEqual(await Promise.all([load('0.zkir'), load('./0.zkir')]), ['zero', 'zero']);
  assert.equal(parses, 2);
  for (let i = 1; i <= 8; i++) {
    await writeFile(path.join(cwd, i + '.zkir'), String(i));
    await load(i + '.zkir');
  }
  await load('0.zkir');
  assert.equal(parses, 11);
  await assert.rejects(load('.'), /regular file/);
});

test('a replaced artifact is available while the old parse is in flight, even when the old parse later fails', async t => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'cirsie-mcp-cache-'));
  t.after(() => rm(cwd, {recursive: true, force: true}));
  const file = path.join(cwd, 'example.zkir'), next = path.join(cwd, 'next.zkir');
  const fixed = new Date(1200000000000);
  await writeFile(file, 'first');
  await utimes(file, fixed, fixed);
  let parses = 0, markStarted, failFirst;
  const started = new Promise(resolve => { markStarted = resolve; });
  const load = createAnalysisCache({cwd, analyze: async bytes => {
    if (++parses === 1) {
      markStarted();
      return new Promise((resolve, reject) => { failFirst = reject; });
    }
    return bytes.toString();
  }});
  const old = assert.rejects(load('example.zkir'), /old build/);
  await started;
  await writeFile(next, 'later');
  await utimes(next, fixed, fixed);
  await rename(next, file);
  assert.equal(await load('example.zkir'), 'later');
  failFirst(Error('old build'));
  await old;
  assert.equal(await load('example.zkir'), 'later');
  assert.equal(parses, 2);
});
