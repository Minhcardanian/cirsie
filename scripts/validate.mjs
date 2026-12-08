// One command that checks everything a change can break, in order of speed.
// Usage: npm run validate [-- --full] [-- --watch]
//   --full   also compiles the lint corpus, checks circuit sizes from verifier keys, builds the web preview and runs the packaged VS Code smoke test
//   --watch  re-runs the fast checks whenever src/, extension/, bin/, tests/ or scripts/ change
import {spawn} from 'node:child_process';
import {watch} from 'node:fs';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';

function run(command, argv, {input, quiet = true, cwd = root} = {}) {
  return new Promise(resolve => {
    const child = spawn(command, argv, {cwd, stdio: ['pipe', 'pipe', 'pipe']});
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; if (!quiet) process.stdout.write(chunk); });
    child.stderr.on('data', chunk => { output += chunk; if (!quiet) process.stderr.write(chunk); });
    child.on('error', error => resolve({code: 1, output: error.message}));
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
    child.on('close', code => resolve({code, output}));
  });
}

const cirsie = (...argv) => run(process.execPath, ['bin/cirsie.mjs', ...argv]);

// Every module the packaged extension loads must be in the VSIX. A missing entry in .vscodeignore
// only fails at runtime inside VS Code, so check the import graph against the package listing.
async function packagedImports() {
  const listed = await run(npx, ['vsce', 'ls', '--no-dependencies']);
  if (listed.code) return {ok: false, detail: listed.output.trim().split('\n').slice(-3).join(' ')};
  const files = new Set(listed.output.split('\n').map(line => line.trim()).filter(Boolean));
  const missing = new Set(), seen = new Set();
  const queue = ['extension/extension.cjs', 'extension/analyze.cjs', 'extension/graph.js', 'extension/graph.html'];
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    if (!files.has(file)) { missing.add(file); continue; }
    const text = await readFile(path.join(root, file), 'utf8');
    for (const [, specifier] of text.matchAll(/(?:import\s*(?:[^'"]*from\s*)?|import\(|require\()\s*['"](\.{1,2}\/[^'"]+)['"]/g)) {
      queue.push(path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier)));
    }
  }
  return missing.size ? {ok: false, detail: `missing from VSIX: ${[...missing].join(', ')}`} : {ok: true, detail: `${seen.size} modules`};
}

const checks = [
  ['typecheck', () => run(npx, ['tsc', '--noEmit'])],
  // The unit tests compare the engine with the JavaScript core, so it is built before them.
  ['native engine', async () => {
    const manifest = ['--manifest-path', 'engine/Cargo.toml'];
    const cargo = await run('cargo', ['--version']);
    if (cargo.code) return {code: 0, detail: 'skipped: install Rust (cargo) to build and test the engine'};
    const schema = await run(process.execPath, ['scripts/engine-schema.mjs', '--check']);
    if (schema.code) return schema;
    const built = await run('cargo', ['build', '--release', ...manifest]);
    if (built.code) return built;
    const tested = await run('cargo', ['test', '--release', ...manifest]);
    return {...tested, detail: tested.code ? 'cargo test failed' : `built; ${tested.output.match(/(\d+) passed/)?.[1] ?? '?'} Rust tests passed`};
  }],
  ['unit tests', async () => {
    const result = await run(process.execPath, ['--test', ...(await testFiles())]);
    const pass = result.output.match(/# pass (\d+)/)?.[1], fail = result.output.match(/# fail (\d+)/)?.[1];
    return {...result, detail: `${pass ?? '?'} passed, ${fail ?? '?'} failed`,
      output: result.code ? result.output.split('\n').filter(line => /^not ok|Error|expected|actual/.test(line)).slice(0, 40).join('\n') : ''};
  }],
  ['lint bundled circuits', async () => {
    for (const file of ['public/examples/baseline.zkir', 'public/examples/changed.zkir', 'public/examples/branching.zkir']) {
      const result = await cirsie('lint', file, '--fail-on', 'info');
      if (result.code) return {...result, detail: file};
    }
    return {code: 0, detail: 'no findings in compiler output'};
  }],
  ['diff gate', async () => {
    const result = await cirsie('diff', 'public/examples/baseline.zkir', 'public/examples/changed.zkir', '--fail-on', 'opcode:mul');
    return result.code === 1 && /mul count rose 0 → 1/.test(result.output)
      ? {code: 0, detail: 'catches the added mul'} : {code: 1, output: result.output, detail: 'gate did not fire'};
  }],
  ['SARIF schema', async () => {
    const {Validator} = await import('jsonschema');
    const schema = JSON.parse(await readFile(path.join(root, 'tests/sarif/sarif-schema-2.1.0.json'), 'utf8'));
    const validator = new Validator();
    for (const argv of [['lint', 'tests/fixtures/synthetic-3.1-lint.zkir'],
      ['diff', 'public/examples/baseline.zkir', 'tests/fixtures/synthetic-3.1-lint.zkir']]) {
      const result = await cirsie(...argv, '--sarif');
      if (result.code) return result;
      const log = JSON.parse(result.output);
      const checked = validator.validate(log, schema);
      if (!checked.valid || log.runs[0].results.length !== 5) return {code: 1, output: checked.errors.join('\n') || 'Missing findings'};
    }
    return {code: 0, detail: 'lint and diff match the OASIS 2.1.0 schema'};
  }],
  ['accepted findings', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'cirsie-accept-'));
    try {
      const codes = ['unused_input', 'unconstrained_input', 'unconstrained_witness', 'no_effect', 'unused_result'];
      const ignore = codes.map(code => ({code, reason: 'Reference fixture'}));
      await writeFile(path.join(cwd, '.cirsie.json'), JSON.stringify({ignore}));
      const report = await run(process.execPath, [path.join(root, 'bin/cirsie.mjs'), 'diff',
        path.join(root, 'public/examples/baseline.zkir'), path.join(root, 'tests/fixtures/synthetic-3.1-lint.zkir'),
        '--sarif', '--fail-on', 'lint'], {cwd});
      if (report.code) return report;
      const log = JSON.parse(report.output);
      const {Validator} = await import('jsonschema');
      const schema = JSON.parse(await readFile(path.join(root, 'tests/sarif/sarif-schema-2.1.0.json'), 'utf8'));
      const results = log.runs[0].results;
      return {code: new Validator().validate(log, schema).valid && results.length === 5 &&
        results.every(r => r.suppressions?.[0]?.justification === 'Reference fixture') ? 0 : 1,
        detail: 'five reasoned suppressions, passing diff gate'};
    } finally { await rm(cwd, {recursive: true, force: true}); }
  }],
  ['Compact source links', async () => {
    const {indexCompactSource} = await import('../src/compact-source.js');
    const source = await readFile(path.join(root, 'tests/corpus/seeded/arithmetic.compact'), 'utf8');
    const match = indexCompactSource(source, 'sumTerms')?.(['%second.1']);
    const word = match && source.split(/\r?\n/)[match.line].slice(match.character, match.endCharacter);
    return {code: word === 'second' && match.rank === 4 ? 0 : 1, detail: 'scoped match for the compiled parameter'};
  }],
  ['MCP handshake', async () => {
    const messages = [
      {jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: '2025-06-18'}},
      {jsonrpc: '2.0', method: 'notifications/initialized'},
      {jsonrpc: '2.0', id: 2, method: 'tools/list'},
      {jsonrpc: '2.0', id: 3, method: 'tools/call', params: {name: 'analyze_zkir', arguments: {path: 'public/examples/branching.zkir'}}},
    ];
    const served = await run(process.execPath, ['bin/cirsie.mjs', 'mcp'], {input: messages.map(m => JSON.stringify(m)).join('\n') + '\n'});
    try {
      const replies = served.output.trim().split('\n').map(line => JSON.parse(line));
      const tools = replies.find(reply => reply.id === 2).result.tools.length;
      const instructions = replies.find(reply => reply.id === 3).result.structuredContent.instructions;
      return {code: tools >= 6 && instructions === 22 ? 0 : 1, detail: `${tools} tools`, output: served.output};
    } catch (error) {
      return {code: 1, detail: error.message, output: served.output};
    }
  }],
  ['Claude plugin', async () => {
    const result = await run(process.execPath, ['scripts/check-plugin.mjs', ...(args.has('--full') ? ['--install'] : [])]);
    return {...result, detail: result.code ? 'see output' : result.output.trim()};
  }],
  ['upstream schema watcher', async () => {
    const result = await run(process.execPath, ['--test', 'tests/upstream-schema.test.mjs', 'tests/upstream-watch.test.mjs']);
    return {...result, detail: result.code ? 'see output' : 'Rust schema, drift, failure and issue scenarios passed'};
  }],
  ['VSIX contents', async () => {
    const result = await packagedImports();
    return {code: result.ok ? 0 : 1, detail: result.detail};
  }],
];
if (args.has('--full')) {
  checks.push(['compiled lint corpus', async () => {
    const result = await run(process.execPath, ['scripts/corpus.mjs']);
    return {...result, detail: result.code === 0 ? result.output.trim() : 'see output'};
  }], ['circuit size from keys', async () => {
    const result = await run(process.execPath, ['scripts/check-keys.mjs']);
    return {...result, detail: result.code === 0 ? result.output.trim() : 'see output'};
  }], ['web build', () => run(npx, ['vite', 'build'])],
    ['VS Code smoke', async () => {
      const result = await run(process.execPath, ['scripts/test-vscode.mjs']);
      return {...result, detail: [result.output.match(/Cirsie packaged smoke passed on VS Code [\d.]+/)?.[0], result.output.match(/Compile-to-source walkthrough passed in [\d.]+s/)?.[0]].filter(Boolean).join(' ') || 'see output',
        output: result.code ? result.output.split('\n').filter(line => !line.includes('[AgentHost] No signed-in session')).slice(-45).join('\n') : ''};
    }]);
}

async function testFiles() {
  const {readdir} = await import('node:fs/promises');
  return (await readdir(path.join(root, 'tests'))).filter(name => name.endsWith('.test.mjs')).sort().map(name => `tests/${name}`);
}

async function validate() {
  const started = Date.now();
  let failed = 0;
  for (const [name, check] of checks) {
    const begin = Date.now();
    const result = await check();
    const ok = result.code === 0;
    if (!ok) failed++;
    const seconds = ((Date.now() - begin) / 1000).toFixed(1).padStart(5);
    console.log(`${ok ? '✓' : '✗'} ${name.padEnd(22)} ${seconds}s  ${result.detail ?? ''}`);
    if (!ok && result.output) console.log(result.output.trim().split('\n').map(line => '    ' + line).join('\n'));
  }
  console.log(`${failed ? `${failed} check(s) failed` : 'All checks passed'} in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  return failed;
}

if (args.has('--watch')) {
  let timer, running = false, again = false;
  const trigger = () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      if (running) { again = true; return; }
      running = true;
      console.log(`\n── ${new Date().toLocaleTimeString()} ──`);
      await validate();
      running = false;
      if (again) { again = false; trigger(); }
    }, 300);
  };
  for (const folder of ['src', 'extension', 'bin', 'tests', 'scripts']) {
    watch(path.join(root, folder), {recursive: true}, (_, file) => { if (file && !/\.(swp|tmp)$|~$/.test(file)) trigger(); });
  }
  console.log('Watching src, extension, bin, tests and scripts. Press Ctrl+C to stop.');
  trigger();
} else {
  process.exitCode = await validate() ? 1 : 0;
}
