import {strict as assert} from 'node:assert';
import {spawnSync} from 'node:child_process';
import {access, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {buffer} from 'node:stream/consumers';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {openPromise} from 'yauzl';
import extension from '../package.json' with {type: 'json'};
import {runNpm} from '../scripts/package-release.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const release = (args, cwd) => spawnSync(process.execPath, [path.join(root, 'scripts/package-release.mjs'), ...args], {cwd, encoding: 'utf8'});
const logo = path.join(root, 'extension/logo.png');

async function temporary(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'cirsie package test-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  return directory;
}

test('release assembly identifies a missing or invalid capture before creating output', async t => {
  const work = await temporary(t);
  const output = path.join(work, 'release');
  const args = ['--out', output, '--graph', logo];
  const missing = release(args, work);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Missing --comparison/);
  const unreadable = release([...args, '--comparison', 'absent.png'], work);
  assert.equal(unreadable.status, 1);
  assert.match(unreadable.stderr, /--comparison.*absent\.png.*ENOENT/);
  const invalid = release([...args, '--comparison', path.join(root, 'README.md')], work);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /--comparison.*complete PNG/);
  await assert.rejects(access(output), {code: 'ENOENT'});
});

test('VSIX listing and offline preview address the supplied PNGs, and the packed CLI installs offline', async t => {
  const work = await temporary(t);
  const output = path.join(work, 'release');
  // A single-pixel PNG keeps the two inputs distinct without storing a screenshot fixture.
  const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgZmEFAAAaAA3ZzGmEAAAAAElFTkSuQmCC', 'base64');
  await writeFile(path.join(work, 'sample.png'), pixel);
  const made = release(['--out', output, '--comparison', 'sample.png', '--graph', logo], work);
  assert.equal(made.status, 0, made.stderr + made.stdout);
  assert.deepEqual(await readFile(path.join(output, 'cirsie-graph.png')), await readFile(logo));
  assert.deepEqual(await readFile(path.join(output, 'cirsie-comparison.png')), pixel);

  const archive = await openPromise(path.join(output, `${extension.name}-${extension.version}.vsix`));
  const files = new Map();
  for await (const entry of archive.eachEntry()) {
    files.set(entry.fileName, await buffer(await archive.openReadStreamPromise(entry)));
  }
  const listing = files.get('extension/readme.md').toString();
  const preview = await readFile(path.join(output, 'marketplace-preview.html'), 'utf8');
  const base = extension.repository.url.replace(/\.git$/, '') + '/releases/download/v' + extension.version;
  for (const name of ['cirsie-graph.png', 'cirsie-comparison.png']) {
    assert.ok(listing.includes(`](${base}/${name})`));
    assert.ok(preview.includes(`src="${name}"`));
  }
  assert.ok(!preview.includes(base));
  const metadata = JSON.parse(files.get('extension/package.json'));
  assert.equal(metadata.private, true);
  assert.equal(metadata.publisher, extension.publisher);
  assert.equal(metadata.version, extension.version);
  assert.deepEqual(files.get('extension/LICENSE.txt'), await readFile(path.join(root, 'LICENSE')));
  assert.ok(files.get('extension/changelog.md').toString().includes(`## ${extension.version}`));
  assert.match(files.get('extension.vsixmanifest').toString(), /Microsoft\.VisualStudio\.Services\.Content\.Details/);

  const project = path.join(work, 'consumer');
  await mkdir(project);
  runNpm(['install', '--offline', '--prefix', project, '--no-save', '--no-audit', '--no-fund', '--ignore-scripts',
    path.join(output, `cirsie-${extension.version}.tgz`)], {cwd: project, stdio: 'pipe'});
  const installed = path.join(project, 'node_modules/cirsie');
  assert.deepEqual((await readdir(installed)).sort(), ['LICENSE', 'README.md', 'dist', 'package.json']);
  const pkg = JSON.parse(await readFile(path.join(installed, 'package.json'), 'utf8'));
  assert.equal(pkg.license, 'Apache-2.0');
  assert.equal(pkg.version, extension.version);
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}), []);
  const bin = path.join(project, 'node_modules/.bin');
  const run = (args, input) => {
    const windows = process.platform === 'win32';
    return spawnSync(windows ? 'cmd.exe' : path.join(bin, 'cirsie'), windows ? ['/d', '/c', 'cirsie.cmd', ...args] : args,
      {cwd: project, encoding: 'utf8', input, env: {...process.env, PATH: bin + path.delimiter + process.env.PATH}});
  };
  await copyFile(path.join(root, 'tests/fixtures/synthetic-3.1-lint.zkir'), path.join(project, 'circuit.zkir'));
  const help = run(['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage: cirsie/);
  const analysis = run(['analyze', 'circuit.zkir', '--json']);
  assert.equal(analysis.status, 0, analysis.stderr);
  assert.equal(JSON.parse(analysis.stdout).tool.version, extension.version);
  const lint = run(['lint', 'circuit.zkir', '--sarif', '--fail-on', 'warning']);
  assert.equal(lint.status, 1, lint.stderr);
  assert.equal(JSON.parse(lint.stdout).version, '2.1.0');
  const handshake = {jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: '2025-11-25',
    capabilities: {}, clientInfo: {name: 'release-check', version: '1'}}};
  const server = run(['mcp'], JSON.stringify(handshake) + '\n');
  assert.equal(server.status, 0, server.stderr);
  assert.equal(JSON.parse(server.stdout).result.serverInfo.version, extension.version);
});
