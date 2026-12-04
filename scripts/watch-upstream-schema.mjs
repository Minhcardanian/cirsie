// Usage: node scripts/watch-upstream-schema.mjs <main|zkir-v3>
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {promisify} from 'node:util';
import {compareDecoderLayout, compareInstructionSchemas, extractInstructionSchema} from './upstream-schema.mjs';

const upstream = 'midnightntwrk/midnight-zkir';
const github = `https://github.com/${upstream}`;
const sourcePath = 'zkir/src/ir.rs';
const historicalMain = '405b162f3534cf2c254c4b630ca25fc0c9d6c877';
const stableLayout = '3.2';
const sha = /^[0-9a-f]{40}$/;
const git = promisify(execFile);

async function resolveHead(branch) {
  const ref = `refs/heads/${branch}`;
  const {stdout} = await git('git', ['ls-remote', '--exit-code', '--refs', `${github}.git`, ref], {timeout: 30_000});
  const [revision, resolvedRef] = stdout.trim().split('\t');
  if (resolvedRef !== ref) throw new Error(`Could not resolve upstream ${ref}`);
  return revision;
}

async function loadSource(revision) {
  const url = `https://raw.githubusercontent.com/${upstream}/${revision}/${sourcePath}`;
  const response = await fetch(url, {signal: AbortSignal.timeout(30_000)});
  if (!response.ok) throw new Error(`HTTP ${response.status} fetching ${url}`);
  return response.text();
}

export async function checkUpstream(branch, layouts, getHead = resolveHead, getSource = loadSource) {
  if (!['main', 'zkir-v3'].includes(branch)) throw new Error('Choose upstream branch main or zkir-v3');
  const stable = branch === 'zkir-v3';
  const layout = layouts[stableLayout];
  if (stable && !layout?.instructions) throw new Error(`Missing decoder reference for layout ${stableLayout}`);
  const reviewed = stable ? layout.revision : historicalMain;
  const head = await getHead(branch);
  if (!sha.test(reviewed) || !sha.test(head)) throw new Error(`Invalid revision for upstream ${branch}`);

  async function schemaAt(revision) {
    try {
      return extractInstructionSchema(await getSource(revision));
    } catch (error) {
      throw new Error(`Cannot read the Instruction schema on ${branch} at ${revision}: ${error.message}`, {cause: error});
    }
  }
  const baseline = await schemaAt(reviewed);
  if (stable) {
    const mismatches = compareDecoderLayout(layout.instructions, baseline);
    if (mismatches.length) {
      throw new Error(`The checked-in ${stableLayout} reference differs from its pinned source at ${reviewed}:\n${mismatches.join('\n')}`);
    }
  }
  const observed = head === reviewed ? baseline : await schemaAt(head);
  return {branch, reviewed, head, opcodes: Object.keys(observed.instructions).length,
    differences: compareInstructionSchemas(baseline, observed)};
}

// The marker follows the reviewed baseline and the change itself across unrelated upstream commits.
export async function reportIssue(result, {repository, token, request = fetch}) {
  const {branch, reviewed, head, differences} = result;
  if (!differences.length) return 'No drift';
  if (!token || !/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error('GitHub issue reporting needs a repository and token');
  const digest = createHash('sha256').update(JSON.stringify([branch, reviewed, [...differences].sort()])).digest('hex');
  const marker = `<!-- cirsie-upstream-schema:${digest} -->`;
  const issues = `https://api.github.com/repos/${repository}/issues`;
  const headers = {Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'};

  async function issueRequest(url, options) {
    const response = await request(url, {...options, headers, signal: AbortSignal.timeout(30_000), redirect: 'error'});
    if (!response.ok) throw new Error(`GitHub issue request failed with HTTP ${response.status}`);
    return response.json();
  }
  for (let page = 1; ; page++) {
    const query = new URLSearchParams({state: 'all', creator: 'github-actions[bot]', per_page: '100', page: String(page)});
    const batch = await issueRequest(`${issues}?${query}`, {method: 'GET'});
    if (!Array.isArray(batch)) throw new Error('Unexpected GitHub issue list');
    const existing = batch.find(issue => !issue.pull_request && issue.body?.includes(marker));
    if (existing) return `Already reported in issue #${existing.number} (${existing.state})`;
    if (batch.length < 100) break;
  }

  const context = branch === 'main' ? 'the historical upstream `main` branch' : `the published IR ${stableLayout} decoder source`;
  const body = [
    marker, '',
    `Compared upstream \`${branch}\` against the reviewed revision for ${context}.`, '',
    `[Reviewed source](${github}/blob/${reviewed}/${sourcePath}) · [Current source](${github}/blob/${head}/${sourcePath}) · [Commit comparison](${github}/compare/${reviewed}...${head})`, '',
    '### Instruction changes', '',
    ...differences.join('\n').split('\n').map(line => `    ${line}`), '',
    'Review the changes against a published ZKIR release before updating the decoder, its fixtures and the coverage table.',
  ].join('\n');
  const created = await issueRequest(issues, {method: 'POST', body: JSON.stringify({title: `Upstream ZKIR instruction changes on ${branch}`, body})});
  return `Opened issue #${created.number}`;
}

async function main() {
  const [branch, mode, ...extra] = process.argv.slice(2);
  if (extra.length || (mode && mode !== '--report-issue')) throw new Error('Usage: watch-upstream-schema.mjs <main|zkir-v3> [--report-issue]');
  const reference = JSON.parse(await readFile(new URL('../tests/fixtures/schema-reference.json', import.meta.url), 'utf8'));
  const result = await checkUpstream(branch, reference.layouts);
  console.log(`${branch} at ${result.head}: ${result.opcodes} opcodes, ${result.differences.length} changes against ${result.reviewed}.`);
  for (const line of result.differences) console.log(`    ${line}`);
  if (mode === '--report-issue') {
    const env = process.env;
    if (env.GITHUB_REF !== 'refs/heads/main' || !['schedule', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME)) {
      throw new Error('Issue reporting requires a scheduled or manual workflow on main');
    }
    console.log(await reportIssue(result, {repository: env.GITHUB_REPOSITORY, token: env.GITHUB_TOKEN}));
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
