// Run the six tools from the manifest command. --install also installs a clean local marketplace
// in an isolated Claude Code profile and exercises the files copied into its plugin cache.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFile, mkdir, mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temp = await mkdtemp(path.join(tmpdir(), 'cirsie-plugin-check-'));
const project = path.join(temp, 'contract');
const json = async file => JSON.parse(await readFile(file, 'utf8'));

async function install() {
  const checkout = path.join(temp, 'checkout'), profile = path.join(temp, 'profile');
  await mkdir(profile);
  // Copy the checkout a user could install, including the current sources before committing.
  const listing = (...args) => execFileSync('git', ['ls-files', '-z', ...args], {cwd: root, encoding: 'utf8'}).split('\0').filter(Boolean);
  const files = [...listing('--cached'), ...listing('--others', '--exclude-standard', '--', '.claude-plugin', 'src', 'skills')];
  const deleted = new Set(listing('--deleted'));
  for (const relative of new Set(files)) {
    if (deleted.has(relative)) continue;
    const target = path.join(checkout, relative);
    await mkdir(path.dirname(target), {recursive: true});
    await copyFile(path.join(root, relative), target);
  }
  const env = {...process.env, CLAUDE_CONFIG_DIR: profile, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', DISABLE_AUTOUPDATER: '1', npm_config_offline: 'true'};
  const claude = (...args) => execFileSync('claude', args, {env, cwd: project, encoding: 'utf8', timeout: 90000});
  for (const file of ['plugin.json', 'marketplace.json']) claude('plugin', 'validate', '--strict', path.join(checkout, '.claude-plugin', file));
  claude('plugin', 'marketplace', 'add', checkout);
  claude('plugin', 'install', '--scope', 'user', 'cirsie@cirsie-tools');
  const {plugins} = await json(path.join(profile, 'plugins', 'installed_plugins.json'));
  const installed = plugins['cirsie@cirsie-tools'].find(entry => entry.scope === 'user').installPath;
  assert.ok(installed.startsWith(path.join(profile, 'plugins', 'cache') + path.sep));
  const servers = claude('--plugin-dir', installed, '--setting-sources', '', 'mcp', 'list');
  assert.match(servers, /plugin:cirsie:cirsie[^\n]*Connected/);
  return installed;
}

try {
  await mkdir(project);
  await copyFile(path.join(root, 'tests/fixtures/synthetic-3.1-lint.zkir'), path.join(project, 'candidate.zkir'));
  await copyFile(path.join(root, 'public/examples/baseline.zkir'), path.join(project, 'baseline.zkir'));
  const installed = process.argv.includes('--install');
  const source = installed ? await install() : root;
  const manifest = await json(path.join(source, '.claude-plugin/plugin.json'));
  const market = await json(path.join(source, '.claude-plugin/marketplace.json'));
  const skill = await readFile(path.join(source, 'skills/cirsie-review/SKILL.md'), 'utf8');
  assert.equal(market.name, 'cirsie-tools');
  assert.ok(market.plugins.some(p => p.name === manifest.name && p.source === './'));
  assert.equal(manifest.version, (await json(path.join(source, 'package.json'))).version);
  const server = manifest.mcpServers.cirsie;
  assert.equal(server.type, 'stdio');
  const file = {path: 'candidate.zkir'};
  const calls = [
    ['analyze_zkir', file], ['lint_zkir', file], ['trace_zkir', {...file, instruction: 0, direction: 'forward'}],
    ['compare_zkir', {baseline: 'baseline.zkir', candidate: file.path}],
    ['find_instructions', {...file, identifier: '%loose.2'}], ['get_instruction', {...file, instruction: 2}],
  ];
  for (const [name] of calls) assert.ok(skill.includes(name), `Review skill should cover ${name}`);
  const requests = [
    {id: 1, method: 'initialize', params: {protocolVersion: '2025-11-25', capabilities: {}, clientInfo: {name: 'plugin-check', version: '1'}}},
    {method: 'notifications/initialized'}, {id: 2, method: 'tools/list'},
    ...calls.map(([name, args], i) => ({id: 3 + i, method: 'tools/call', params: {name, arguments: args}})),
  ];
  const input = requests.map(r => JSON.stringify({jsonrpc: '2.0', ...r})).join('\n') + '\n';
  const output = execFileSync(server.command, server.args.map(arg => arg.replace('${CLAUDE_PLUGIN_ROOT}', source)),
    {cwd: project, input, encoding: 'utf8', timeout: 15000});
  const replies = output.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(replies.map(reply => reply.id), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(replies[0].result.serverInfo.version, manifest.version);
  assert.equal(replies[1].result.tools.length, calls.length);
  const [analysis, lint, trace, compare, found, row] = replies.slice(2).map(reply => {
    assert.ok(!reply.result?.isError && reply.result?.structuredContent, JSON.stringify(reply));
    return reply.result.structuredContent;
  });
  assert.equal(analysis.decoder.status, 'complete');
  assert.equal(lint.findings.length, 5);
  assert.deepEqual(trace.nodes.map(node => node.index), [0, 2, 3]);
  assert.deepEqual(compare.instructions, {before: 4, after: 5});
  assert.equal(compare.newLintFindings.length, 5);
  assert.deepEqual(found.instructions.map(row => row.index), [2]);
  assert.equal(row.opcode, 'add');
  assert.ok(skill.includes('node "${CLAUDE_PLUGIN_ROOT}/bin/cirsie.mjs" diff'));
  const bin = path.join(source, 'bin/cirsie.mjs');
  execFileSync(process.execPath, [bin, 'diff', 'baseline.zkir', 'baseline.zkir', '--fail-on', 'lint,instructions:+5%'], {cwd: project});

  console.log(`${installed ? 'Installed Claude Code plugin' : 'Plugin manifest'}: six tools passed in a separate contract workspace.`);
} finally {
  await rm(temp, {recursive: true, force: true});
}
