import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {spawn} from 'node:child_process';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import {analyzeArtifact} from '../src/analysis.js';
import {createMcpHandler, serveMcp} from '../src/mcp.js';

const handle = createMcpHandler({version: 'test'});
const versionKey = 'io.modelcontextprotocol/protocolVersion';
const capabilitiesKey = 'io.modelcontextprotocol/clientCapabilities';
const meta = {[versionKey]: '2026-07-28', [capabilitiesKey]: {}};
const request = (id, method, params) => ({jsonrpc: '2.0', id, method, params});
const call = async (name, args) => (await handle(request(1, 'tools/call', {_meta: meta, name, arguments: args}))).result;

test('initialize negotiates a protocol version and advertises read-only tools', async () => {
  const init = await handle({jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: '2024-11-05'}});
  assert.equal(init.result.protocolVersion, '2024-11-05');
  assert.equal(init.result.serverInfo.name, 'cirsie');
  const future = await handle({jsonrpc: '2.0', id: 2, method: 'initialize', params: {protocolVersion: '2099-01-01'}});
  assert.equal(future.result.protocolVersion, '2025-11-25');
  const {result} = await handle({jsonrpc: '2.0', id: 3, method: 'tools/list'});
  assert.deepEqual(result.tools.map(tool => tool.name),
    ['analyze_zkir', 'lint_zkir', 'compare_zkir', 'trace_zkir', 'find_instructions', 'get_instruction']);
  assert.ok(result.tools.every(tool => tool.annotations.readOnlyHint && tool.inputSchema.type === 'object'));
  assert.equal(await handle({jsonrpc: '2.0', method: 'notifications/initialized'}), undefined);
  assert.equal((await handle({jsonrpc: '2.0', id: 4, method: 'resources/list'})).error.code, -32601);
  assert.equal((await handle({jsonrpc: '2.0', id: 5, method: 'tools/call', params: {name: 'nope'}})).error.code, -32602);
});

test('modern tools work without a handshake and static discovery and list results carry cache hints', async () => {
  const modern = createMcpHandler({version: 'fixture'});
  const first = await modern(request('first', 'tools/call', {_meta: meta, name: 'analyze_zkir', arguments: {path: 'public/examples/branching.zkir'}}));
  assert.equal(first.result.structuredContent.instructions, 22);
  assert.equal(first.result.resultType, 'complete');
  assert.equal(first.result._meta['io.modelcontextprotocol/serverInfo'].version, 'fixture');
  assert.equal(first.result.ttlMs, undefined);
  const discover = (await modern(request(2, 'server/discover', {_meta: meta}))).result;
  const list = (await modern(request(3, 'tools/list', {_meta: meta}))).result;
  for (const result of [discover, list]) {
    assert.equal(result.resultType, 'complete');
    assert.equal(result.cacheScope, 'public');
    assert.ok(Number.isInteger(result.ttlMs) && result.ttlMs >= 0);
    assert.equal(result._meta['io.modelcontextprotocol/serverInfo'].name, 'cirsie');
  }
  assert.ok(discover.supportedVersions.includes(meta[versionKey]));
  assert.deepEqual(discover.capabilities, {tools: {}});
  assert.equal(list.tools.length, 6);
  assert.deepEqual(list.tools, (await modern(request(4, 'tools/list', {_meta: meta}))).result.tools);
  assert.equal((await modern(request(5, 'tools/list', {_meta: meta, cursor: ''}))).error.code, -32602);
  assert.equal((await modern(request(6, 'ping', {_meta: meta}))).error.code, -32601);
  assert.equal((await modern(request(7, 'prompts/list', {_meta: meta}))).error.code, -32601);
});

test('modern requests validate the request ID, per-request metadata, and declared tool inputs', async () => {
  const modern = createMcpHandler();
  for (const id of [null, 2.5, {}, [], true]) {
    const response = await modern(request(id, 'tools/list', {_meta: meta}));
    assert.equal(response.error.code, -32600);
    assert.equal(Object.hasOwn(response, 'id'), false);
  }
  assert.equal((await modern(request('', 'tools/list', {_meta: meta}))).id, '');
  assert.equal(await modern({jsonrpc: '2.0', method: 'notifications/initialized'}), undefined);
  for (const params of [undefined, [], {_meta: []}, {_meta: {[capabilitiesKey]: {}}}, {_meta: {[versionKey]: meta[versionKey]}},
    {_meta: {...meta, [versionKey]: 2026}}, {_meta: {...meta, [capabilitiesKey]: {roots: false}}},
    {_meta: {...meta, 'io.modelcontextprotocol/clientInfo': {name: 'fixture'}}}]) {
    assert.equal((await modern(request(8, 'tools/list', params))).error.code, -32602);
  }
  const unsupported = await modern(request(9, 'tools/list', {_meta: {...meta, [versionKey]: '2999-01-01'}}));
  assert.equal(unsupported.error.code, -32022);
  assert.equal(unsupported.error.data.requested, '2999-01-01');
  assert.ok(unsupported.error.data.supported.includes(meta[versionKey]));
  for (const args of [null, [], 'invalid']) assert.equal((await modern(request(10, 'tools/call',
    {_meta: meta, name: 'analyze_zkir', arguments: args}))).error.code, -32602);
  assert.equal((await modern(request(11, 'tools/call', {_meta: meta, name: 'absent'}))).error.code, -32602);
  const base = {path: 'public/examples/branching.zkir', instruction: 1};
  for (const args of [{...base, direction: 'sideways'}, {...base, depth: 0}, {...base, limit: 501}, {...base, instruction: '1'}]) {
    const response = await modern(request(12, 'tools/call', {_meta: meta, name: 'trace_zkir', arguments: args}));
    assert.equal(response.result.isError, true);
    assert.equal(response.result.resultType, 'complete');
    assert.ok(response.result.content[0].text.length);
  }
});

test('a March 2025 legacy session can receive batches and mixed notification batches', async () => {
  const legacy = createMcpHandler();
  const batch = [request(1, 'ping'), {jsonrpc: '2.0', method: 'notifications/initialized'}, request('two', 'tools/list')];
  assert.equal((await legacy(batch)).error.code, -32600);
  await legacy(request(0, 'initialize', {protocolVersion: '2025-03-26', capabilities: {}, clientInfo: {name: 'test', version: '1'}}));
  const responses = await legacy(batch);
  assert.deepEqual(responses.map(item => item.id), [1, 'two']);
  assert.deepEqual(responses[0].result, {});
  assert.equal(responses[1].result.tools.length, 6);
  assert.equal(responses[1].result.resultType, undefined);
  assert.equal(await legacy([batch[1]]), undefined);
  assert.equal((await legacy([])).error.code, -32600);
  assert.equal((await legacy([request(19, 'initialize', {protocolVersion: '2025-03-26'})])).error.code, -32600);
  assert.equal((await legacy([request(20, 'tools/list', {_meta: meta})])).error.code, -32600);
  assert.equal((await legacy(request(21, 'tools/list', {_meta: {[capabilitiesKey]: {}}}))).error.code, -32602);
  assert.equal((await legacy(request(22, 'tools/list', {_meta: meta}))).result.resultType, 'complete');
  await legacy(request(23, 'initialize', {protocolVersion: '2026-07-28'}));
  assert.equal((await legacy(batch)).error.code, -32600);
});

test('tools return structured, bounded results', async () => {
  const summary = await call('analyze_zkir', {path: 'public/examples/branching.zkir'});
  assert.equal(summary.structuredContent.instructions, 22);
  assert.equal(JSON.parse(summary.content[0].text).lint.status, 'complete');

  const lint = (await call('lint_zkir', {path: 'tests/fixtures/synthetic-3.1-lint.zkir', limit: 2})).structuredContent;
  assert.equal(lint.findings.length, 2);
  assert.equal(lint.omitted, 3);

  const diff = (await call('compare_zkir', {baseline: 'public/examples/baseline.zkir',
    candidate: 'public/examples/changed.zkir', limit: 1})).structuredContent;
  assert.deepEqual(diff.histogramDelta.find(row => row.opcode === 'mul'), {opcode: 'mul', before: 0, after: 1, delta: 1});
  assert.equal(diff.changes.length, 1);
  assert.ok(diff.omittedChanges > 0);

  const traced = (await call('trace_zkir', {path: 'public/examples/branching.zkir', instruction: 12, depth: 1})).structuredContent;
  assert.equal(traced.nodes.length, 4);

  const found = (await call('find_instructions', {path: 'public/examples/branching.zkir', identifier: '%shared.7'})).structuredContent;
  assert.deepEqual(found.instructions.map(row => row.index), [3, 4, 6, 10]);
  const muls = (await call('find_instructions', {path: 'public/examples/branching.zkir', opcode: 'mul', limit: 2})).structuredContent;
  assert.equal(muls.total, 6);
  assert.equal(muls.instructions.length, 2);

  const row = (await call('get_instruction', {path: 'tests/fixtures/synthetic-3.1-lint.zkir', instruction: 3})).structuredContent;
  assert.equal(row.opcode, 'mul');
  assert.equal(row.lint[0].code, 'unused_result');
  assert.deepEqual(row.producers.map(edge => edge.source), ['2']);
});

test('tool errors come back as readable results', async () => {
  for (const [name, args] of [['analyze_zkir', {path: 'missing.zkir'}], ['analyze_zkir', {}],
    ['get_instruction', {path: 'public/examples/baseline.zkir', instruction: 99}],
    ['analyze_zkir', {path: 'tests/fixtures/synthetic-future-version.zkir'}]]) {
    const result = await call(name, args);
    assert.equal(result.isError, true, name);
    assert.ok(result.content[0].text.length > 0);
  }
});

test('large tool results retain totals and communicate a bounded preview in structured and text output', async t => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'cirsie-mcp-context-'));
  t.after(() => rm(cwd, {recursive: true, force: true}));
  const artifact = JSON.parse(await readFile('tests/fixtures/compact-0.31-zkir-2.0.zkir', 'utf8'));
  artifact.instructions = [];
  artifact.num_inputs = 0;
  await writeFile(path.join(cwd, 'baseline.zkir'), JSON.stringify(artifact));
  artifact.num_inputs = 1500;
  await writeFile(path.join(cwd, 'candidate.zkir'), JSON.stringify(artifact));
  const handler = createMcpHandler({cwd});
  const run = async (name, args) => (await handler(request(1, 'tools/call', {_meta: meta, name, arguments: args}))).result;
  const summary = await run('analyze_zkir', {path: 'candidate.zkir'});
  assert.equal(summary.structuredContent.inputCount, 1500);
  assert.ok(summary.structuredContent.inputs.length < 1500);
  assert.ok(summary.structuredContent.contextPreview);
  assert.ok(Buffer.byteLength(summary.content[0].text) <= 24 * 1024);
  assert.deepEqual(JSON.parse(summary.content[0].text), summary.structuredContent);
  const comparison = await run('compare_zkir', {baseline: 'baseline.zkir', candidate: 'candidate.zkir', limit: 1});
  assert.equal(comparison.structuredContent.newLintFindings.length, 1);
  assert.equal(comparison.structuredContent.newLintFindingCount, 1500);
});

test('a stdio cancellation suppresses an in-flight response and the next request completes', async () => {
  const input = new PassThrough(), output = new PassThrough();
  let markStarted, release, text = '';
  const started = new Promise(resolve => { markStarted = resolve; });
  const pause = new Promise(resolve => { release = resolve; });
  output.setEncoding('utf8').on('data', chunk => { text += chunk; });
  const done = serveMcp({input, output, analyze: async (...args) => {
    markStarted();
    await pause;
    return analyzeArtifact(...args);
  }});
  input.write(JSON.stringify(request(1, 'tools/call', {_meta: meta, name: 'analyze_zkir', arguments: {path: 'public/examples/branching.zkir'}})) + '\n');
  await started;
  input.write(JSON.stringify({jsonrpc: '2.0', method: 'notifications/cancelled', params: {requestId: 1}}) + '\n');
  input.end(JSON.stringify(request(2, 'tools/list', {_meta: meta})) + '\n');
  release();
  await done;
  const replies = text.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(replies.map(reply => reply.id), [2]);
  assert.equal(replies[0].result.tools.length, 6);
});

test('the stdio server answers in order and exits when input closes', async () => {
  const child = spawn(process.execPath, ['bin/cirsie.mjs', 'mcp']);
  let out = '';
  child.stdout.on('data', chunk => { out += chunk; });
  const lines = [
    {jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: '2025-06-18'}},
    {jsonrpc: '2.0', method: 'notifications/initialized'},
    {jsonrpc: '2.0', id: 2, method: 'tools/call', params: {name: 'lint_zkir', arguments: {path: 'public/examples/baseline.zkir'}}},
    {jsonrpc: '2.0', id: 3, method: 'ping'},
  ];
  child.stdin.end(lines.map(line => JSON.stringify(line)).join('\n') + '\nnot json\n');
  const code = await new Promise(resolve => child.on('close', resolve));
  assert.equal(code, 0);
  const replies = out.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(replies.find(reply => reply.id === 2).result.structuredContent.status, 'complete');
  assert.ok(replies.some(reply => reply.error?.code === -32700));
  assert.deepEqual(replies.filter(reply => reply.result).map(reply => reply.id), [1, 2, 3]);
});

test('shortened trace replies retain counts and edges only between returned nodes', async t => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'cirsie-mcp-trace-'));
  t.after(() => rm(cwd, {recursive: true, force: true}));
  const instructions = [{op: 'private_input', output: '%seed', type: 'Scalar<BLS12-381>'}];
  for (let i = 0; i < 240; i++) instructions.push({op: 'neg', a: '%seed', output: '%out' + i});
  await writeFile(path.join(cwd, 'wide.zkir'), JSON.stringify({version: {major: 3, minor: 1}, inputs: [], outputs: [],
    do_communications_commitment: false, instructions}));
  const handle = createMcpHandler({cwd});
  const run = async (name, args) => (await handle(request(1, 'tools/call', {_meta: meta, name, arguments: args}))).result.structuredContent;
  const row = await run('get_instruction', {path: 'wide.zkir', instruction: 0});
  assert.equal(row.consumerCount, 240);
  assert.ok(row.consumers.length <= 200);
  const result = await run('trace_zkir', {path: 'wide.zkir', instruction: 0, direction: 'forward', depth: 1, limit: 500});
  assert.equal(result.nodeCount, 241);
  assert.equal(result.edgeCount, 240);
  assert.equal(result.truncated, true);
  const ids = new Set(result.nodes.map(n => n.id));
  assert.ok(result.edges.every(e => ids.has(e.source) && ids.has(e.target)));
});

test('legacy protocol errors distinguish invalid tool arguments from artifact errors', async () => {
  for (const protocolVersion of ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']) {
    const handle = createMcpHandler();
    await handle(request(1, 'initialize', {protocolVersion}));
    const result = await handle(request(2, 'tools/call', {name: 'trace_zkir', arguments: {path: 'a.zkir', instruction: '3'}}));
    if (protocolVersion < '2025-11-25') assert.equal(result.error.code, -32602);
    else assert.equal(result.result.isError, true);
    const missing = await handle(request(3, 'tools/call', {name: 'analyze_zkir', arguments: {path: 'missing.zkir'}}));
    assert.equal(missing.result.isError, true);
  }
});
