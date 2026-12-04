import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {createHost} from './support/vscode-host.mjs';

test('artifact benchmarking counts the original UTF-8 file and the published graph message with lint', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'cirsie-benchmark-test-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const file = path.join(directory, 'preuve-é.zkir');
  const text = (await readFile('tests/fixtures/synthetic-3.1-lint.zkir', 'utf8')).replace('%unused.1', '%inutilisé.1') + '\n   \n';
  await writeFile(file, text);
  const host = createHost();
  t.after(() => host.restore());
  await host.activate();
  assert.equal(await host.execute('zkirExplorer.openFile', host.uri(file)), true);
  await host.execute('zkirExplorer.graph');
  await host.receive({type: 'ready'});
  const message = host.lastLoad();
  assert.ok(message.circuit.lint.findings.length && message.circuit.instructions.some(row => row.findings?.length));
  const {stdout} = await promisify(execFile)(process.execPath, ['scripts/benchmark.mjs', '--artifact', file],
    {env: {...process.env, CHROME: ''}});
  const fields = stdout.split('\n').find(line => line.startsWith('| preuve-é.zkir |')).split('|').map(cell => cell.trim());
  assert.equal(Number(fields[2]), Buffer.byteLength(text));
  assert.equal(Number(fields[8]), Buffer.byteLength(JSON.stringify(message)));
  assert.equal(Number(fields[9]), message.circuit.lint.findings.length);
  assert.match(fields[10], /same artifact, sequence, 5 matched/);
});
