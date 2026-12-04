import {strict as assert} from 'node:assert';
import {test} from 'node:test';
import {checkUpstream, reportIssue} from '../scripts/watch-upstream-schema.mjs';

const historical = '405b162f3534cf2c254c4b630ca25fc0c9d6c877';
const release = '7a51b3385bbf4bce3604df87a7c70867c9ab43c0';
const head = 'a'.repeat(40);
const layouts = {'3.2': {revision: release, instructions: {assert: {operands: ['cond'], definitions: [], metadata: []}}}};
const rust = variants => `#[serde(rename_all = "snake_case", tag = "op")] pub enum Instruction { ${variants} }`;
const baseline = rust('Assert { cond: Operand },');
const changed = rust('Assert { cond: Operand, witness: Operand }, Add { a: Operand, b: Operand, output: Identifier },');

test('the historical branch and the supported layout use independent baselines', async () => {
  const historicalSource = rust('Output { val: Operand },');
  const files = new Map([[historical, historicalSource], [release, baseline], [head, `// More documentation\n${baseline}`]]);
  const fetched = [];
  const source = async revision => { fetched.push(revision); return files.get(revision); };
  const old = await checkUpstream('main', layouts, () => historical, source);
  const stable = await checkUpstream('zkir-v3', layouts, () => head, source);
  assert.deepEqual(fetched, [historical, release, head]);
  assert.deepEqual(old.differences, []);
  assert.deepEqual(stable.differences, []);
  assert.equal(await reportIssue(stable, {request: assert.fail}), 'No drift');
});

test('a changed head reports the affected fields and opcodes against the released decoder', async () => {
  const result = await checkUpstream('zkir-v3', layouts, () => head, revision => revision === head ? changed : baseline);
  assert.equal(result.reviewed, release);
  assert.equal(result.head, head);
  assert.equal(result.opcodes, 2);
  assert.ok(result.differences.some(item => item.includes('assert') && item.includes('witness')));
  assert.ok(result.differences.some(item => item.includes('add')));
});

test('resolution, download, format and local reference errors never become issue reports', async () => {
  async function run(getHead, getSource, reference = layouts) {
    const result = await checkUpstream('zkir-v3', reference, getHead, getSource);
    await reportIssue(result, {request: assert.fail});
  }
  const unavailable = () => { throw new Error('Connection timed out'); };
  await assert.rejects(run(unavailable, assert.fail), /timed out/);
  await assert.rejects(run(() => 'main', assert.fail), /Invalid revision/);
  await assert.rejects(run(() => head, revision => revision === release ? baseline : unavailable()), /Cannot read.*timed out/);
  await assert.rejects(run(() => head, revision => revision === release ? baseline : '<html>unexpected</html>'), /Cannot read the Instruction schema/);
  const stale = {'3.2': {revision: release, instructions: {assert: {operands: ['wrong'], definitions: [], metadata: []}}}};
  await assert.rejects(run(() => head, () => baseline, stale), /checked-in 3\.2 reference differs from its pinned source/);
});

test('issue reporting deduplicates the same drift across commits, pagination and a closed issue', async () => {
  const result = await checkUpstream('main', layouts, () => head, revision => revision === historical ? baseline : changed);
  const logged = [];
  const prior = Array.from({length: 100}, () => ({body: 'Unrelated issue'}));
  let posted;
  async function request(url, options) {
    assert.equal(new URL(url).pathname, '/repos/fixture/cirsie/issues');
    const query = new URL(url).searchParams;
    logged.push([options.method, query.get('page')]);
    if (options.method === 'POST') {
      posted = JSON.parse(options.body);
      return Response.json({number: 42}, {status: 201});
    }
    assert.equal(query.get('state'), 'all');
    assert.equal(query.get('creator'), 'github-actions[bot]');
    if (query.get('page') === '1') return Response.json(prior);
    return Response.json(posted ? [{number: 42, state: 'closed', body: posted.body}] : []);
  }
  const api = {repository: 'fixture/cirsie', token: 'fixture', request};
  assert.equal(await reportIssue(result, api), 'Opened issue #42');
  assert.match(posted.title, /main/);
  assert.match(posted.body, /historical upstream/);
  for (const value of [historical, head, 'witness', 'add']) assert.ok(posted.body.includes(value), value);
  prior[0] = {number: 7, body: posted.body, pull_request: {}};
  const later = {...result, head: 'b'.repeat(40), differences: [...result.differences].reverse()};
  assert.equal(await reportIssue(later, api), 'Already reported in issue #42 (closed)');
  assert.deepEqual(logged, [['GET', '1'], ['GET', '2'], ['POST', null], ['GET', '1'], ['GET', '2']]);
  const next = {...later, differences: [...later.differences, 'another changed field']};
  assert.equal(await reportIssue(next, api), 'Opened issue #42');
});

test('issue lookup failures stop before creating an issue', async () => {
  const result = await checkUpstream('zkir-v3', layouts, () => head, revision => revision === release ? baseline : changed);
  const request = async (_url, {method}) => { assert.equal(method, 'GET'); return new Response(null, {status: 503}); };
  await assert.rejects(reportIssue(result, {repository: 'fixture/cirsie', token: 'fixture', request}), /503/);
});
