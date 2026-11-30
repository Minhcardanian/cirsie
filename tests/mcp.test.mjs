import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {spawn} from 'node:child_process';
import {createMcpHandler} from '../src/mcp.js';

const handle = createMcpHandler({version: 'test'});
const call = async (name, args) => (await handle({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name, arguments: args}})).result;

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
