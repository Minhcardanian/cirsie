// Measures analysis, comparison, worker transfer and webview rendering for representative artifacts.
// Usage: node scripts/benchmark.mjs [--chrome /path/to/chrome-headless-shell]
// Without --chrome (or CHROME), webview rendering is skipped. Results print as a Markdown table.
import {execFileSync} from 'node:child_process';
import {mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {cpus, tmpdir, totalmem} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Worker} from 'node:worker_threads';
import {analyzeArtifact, compareArtifacts} from '../src/analysis.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const chromeFlag = process.argv.indexOf('--chrome');
const chrome = chromeFlag > 0 ? process.argv[chromeFlag + 1] : process.env.CHROME;
const encode = value => new TextEncoder().encode(JSON.stringify(value));
const time = async run => { const start = performance.now(); const value = await run(); return [performance.now() - start, value]; };
const median = values => values.slice().sort((a, b) => a - b)[Math.floor(values.length / 2)];

// A chain where each instruction reads the previous two values, like compiled arithmetic.
function synthetic(count) {
  const instructions = [];
  for (let i = 0; i < count; i++) {
    const a = i ? `%v${i - 1}` : '%x', b = i > 1 ? `%v${i - 2}` : '0x01';
    instructions.push(i % 3 ? {op: 'add', a, b, output: `%v${i}`} : {op: 'mul', a, b, output: `%v${i}`});
  }
  return {version: {major: 3, minor: 1}, do_communications_commitment: false,
    inputs: [{name: '%x', type: 'Scalar<BLS12-381>'}], outputs: [], instructions};
}
// The candidate inserts one instruction at the front and edits three in the middle.
function variant(circuit) {
  const instructions = circuit.instructions.slice();
  for (const fraction of [0.25, 0.5, 0.75]) {
    const index = Math.floor(instructions.length * fraction);
    instructions[index] = {...instructions[index], op: 'neg', b: undefined};
  }
  return {...circuit, instructions: [{op: 'assert', cond: '%x'}, ...instructions]};
}

function runWorker(input) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(root, 'extension', 'analyze.cjs'), {workerData: input});
    worker.once('message', message => message.error ? reject(Error(message.error)) : resolve(message));
    worker.once('error', reject);
  });
}

const cases = [
  ['bundled example', JSON.parse(await readFile(path.join(root, 'public/examples/baseline.zkir'), 'utf8')),
    JSON.parse(await readFile(path.join(root, 'public/examples/changed.zkir'), 'utf8'))],
  ['1,500 front insertion', synthetic(1500), null],
  ['10,000 instructions', synthetic(10000), null],
  ['19,999 instructions (candidate at the 20,000 cap)', synthetic(19999), null],
];

const rows = [];
for (const [name, baseCircuit, given] of cases) {
  const candidateCircuit = given ?? (name.startsWith('1,500') ? {...baseCircuit, instructions: [{op: 'assert', cond: '%x'}, ...baseCircuit.instructions]} : variant(baseCircuit));
  const baseBytes = encode(baseCircuit), candidateBytes = encode(candidateCircuit);
  const analyses = [];
  for (let run = 0; run < 3; run++) analyses.push(await time(() => analyzeArtifact(baseBytes, 'a.zkir', 'bench')));
  const baseline = analyses[0][1];
  const candidate = await analyzeArtifact(candidateBytes, 'b.zkir', 'bench');
  const compares = [];
  for (let run = 0; run < 3; run++) compares.push(await time(() => compareArtifacts(baseline, candidate)));
  const comparison = compares[0][1];
  const [workerMs] = await time(() => runWorker({bytes: baseBytes, name: 'a.zkir', maxBytes: 16 * 1024 * 1024}));
  const payload = JSON.stringify({instructions: baseline.instructions.map(row => ({raw: row.raw, operands: row.operands,
    definitions: row.definitions, decoded: row.decoded})), edges: baseline.edges});
  rows.push({name, bytes: baseBytes.byteLength, instructions: baseline.instructions.length, edges: baseline.edges.length,
    analyzeMs: median(analyses.map(([ms]) => ms)), compareMs: median(compares.map(([ms]) => ms)), workerMs,
    alignment: `${comparison.method}${comparison.approximate ? ' (approximate)' : ''}: ${comparison.counts.matched} matched, ` +
      `${comparison.counts.added} added, ${comparison.counts.removed} removed`,
    payloadBytes: payload.length, circuit: baseline});
}

if (chrome) {
  const work = await mkdtemp(path.join(tmpdir(), 'cirsie-bench-'));
  const host = await readFile(path.join(root, 'extension/extension.cjs'), 'utf8');
  const markup = host.match(/<body>([\s\S]+?)<script nonce=/)[1];
  const css = await readFile(path.join(root, 'extension/graph.css'), 'utf8');
  const script = await readFile(path.join(root, 'extension/graph.js'), 'utf8');
  for (const row of rows) {
    const {circuit} = row;
    const message = {type: 'load', name: 'bench', selected: 0, circuit: {version: '3.1', status: circuit.decoder.status,
      warningCount: circuit.diagnostics.length, edges: circuit.edges,
      instructions: circuit.instructions.map(item => ({raw: item.raw, operands: item.operands, definitions: item.definitions,
        decoded: item.decoded, partial: !item.decoded}))}};
    const page = path.join(work, 'bench.html');
    await writeFile(page, `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body>${markup}
<script>window.acquireVsCodeApi=()=>({postMessage(){},setState(){}});</script><script>${script}</script><script>
const message = ${JSON.stringify(message)};
let t = performance.now();
window.dispatchEvent(new MessageEvent('message', {data: message}));
document.body.getBoundingClientRect();
const loadMs = performance.now() - t;
const samples = [];
const count = message.circuit.instructions.length;
for (let i = 0; i < Math.min(200, count - 1); i++) {
  t = performance.now();
  document.getElementById('next').click();
  document.getElementById('lanes').getBoundingClientRect();
  samples.push(performance.now() - t);
}
samples.sort((a, b) => a - b);
document.title = JSON.stringify({loadMs, p95: samples[Math.floor(samples.length * 0.95)] ?? 0});
</script></body></html>`);
    const dom = execFileSync(chrome, ['--no-sandbox', '--disable-gpu', '--window-size=1200,900', '--virtual-time-budget=60000',
      '--dump-dom', 'file://' + page], {encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore']});
    const measured = JSON.parse(dom.match(/<title>(.*?)<\/title>/)[1].replaceAll('&quot;', '"'));
    row.renderMs = measured.loadMs;
    row.selectP95 = measured.p95;
  }
}

const fixed = value => value === undefined ? 'not measured' : value.toFixed(1);
console.log(`Node ${process.version}, ${cpus()[0].model} × ${cpus().length}, ${(totalmem() / 2 ** 30).toFixed(1)} GiB RAM\n`);
console.log('| Artifact | Bytes | Instructions | Edges | Analyze ms | Compare ms | Worker round trip ms | Graph payload bytes | Webview load ms | Selection p95 ms | Alignment |');
console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
for (const row of rows) {
  console.log(`| ${row.name} | ${row.bytes} | ${row.instructions} | ${row.edges} | ${fixed(row.analyzeMs)} | ${fixed(row.compareMs)} | ` +
    `${fixed(row.workerMs)} | ${row.payloadBytes} | ${fixed(row.renderMs)} | ${fixed(row.selectP95)} | ${row.alignment} |`);
}
console.log(`\nPeak RSS ${(process.memoryUsage().rss / 2 ** 20).toFixed(0)} MiB (Node process; excludes Chromium).`);
