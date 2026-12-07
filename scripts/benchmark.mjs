// node scripts/benchmark.mjs [--artifact file.zkir] [--chrome /path/to/chrome-headless-shell]
//   [--max-bytes <n>] [--max-instructions <n>]   raise the analysis limits, as the CLI and editor settings do
import {spawn} from 'node:child_process';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {cpus, platform, release, tmpdir, totalmem} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {Worker} from 'node:worker_threads';
import {analyzeArtifact, compareArtifacts} from '../src/analysis.js';
import {ArtifactError, limits, limitsFor} from '../src/parser.js';
import {createHost} from '../tests/support/vscode-host.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const {values: {artifact, chrome = process.env.CHROME, ...raised}} = parseArgs({options: {
  artifact: {type: 'string'}, chrome: {type: 'string'}, 'max-bytes': {type: 'string'}, 'max-instructions': {type: 'string'},
}});
const caps = {maxBytes: Number(raised['max-bytes'] ?? limits.artifactBytes),
  maxInstructions: Number(raised['max-instructions'] ?? limits.instructions)};
try { limitsFor(caps); } catch (error) { console.error(`benchmark: ${error.message}`); process.exit(2); }
const encode = value => new TextEncoder().encode(JSON.stringify(value));

async function threeRuns(run) {
  const times = [];
  let value;
  for (let i = 0; i < 3; i++) {
    const start = performance.now();
    value = await run();
    times.push(performance.now() - start);
  }
  return {ms: times.sort((a, b) => a - b)[1], value};
}

function synthetic(count) {
  const instructions = [];
  for (let i = 0; i < count; i++) {
    const a = i ? `%v${i - 1}` : '%x', b = i > 1 ? `%v${i - 2}` : '0x01';
    instructions.push({op: i % 3 ? 'add' : 'mul', a, b, output: `%v${i}`});
  }
  return {version: {major: 3, minor: 1}, do_communications_commitment: false,
    inputs: [{name: '%x', type: 'Scalar<BLS12-381>'}], outputs: [], instructions};
}

async function* cases(work) {
  if (artifact) {
    yield {file: path.resolve(artifact), name: path.basename(artifact), comparison: 'same artifact'};
    return;
  }
  yield {file: path.join(root, 'public/examples/baseline.zkir'), name: 'bundled example', comparison: 'bundled candidate',
    candidate: await readFile(path.join(root, 'public/examples/changed.zkir'))};
  for (const count of [1500, 10000, 19999]) {
    const circuit = synthetic(count), file = path.join(work, `chain-${count}.zkir`);
    await writeFile(file, encode(circuit));
    const instructions = circuit.instructions.slice();
    if (count !== 1500) {
      for (const fraction of [0.25, 0.5, 0.75]) {
        const index = Math.floor(count * fraction);
        instructions[index] = {...instructions[index], op: 'neg', b: undefined};
      }
    }
    instructions.unshift({op: 'assert', cond: '%x'});
    yield {file, name: `synthetic ${count}`, comparison: count === 1500 ? 'front insertion' : 'front insertion and 3 edits',
      candidate: encode({...circuit, instructions})};
  }
}

function freshWorker(bytes, name) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('../extension/analyze.cjs', import.meta.url), {workerData: {bytes, name, ...caps}});
    worker.once('message', message => message.error ? reject(Error(message.error)) : resolve());
    worker.once('error', reject);
  });
}

// This function runs inside Chromium against the extension's HTML, stylesheet, script and published message.
async function measureView(message) {
  const frame = () => new Promise(requestAnimationFrame);
  const layout = () => document.body.getBoundingClientRect();
  const get = id => document.getElementById(id);
  const rows = () => get('list').querySelectorAll('[role="option"]').length;
  async function measure(action) {
    const start = performance.now();
    action();
    layout();
    const sync = performance.now() - start;
    await frame(); // The graph schedules its connector layout on this frame.
    layout();
    return {sync, frame: performance.now() - start};
  }
  await frame();
  const load = await measure(() => dispatchEvent(new MessageEvent('message', {data: message})));
  const count = message.circuit.instructions.length;
  let maxRows = rows();
  const samples = [];
  for (let i = 1; i <= Math.min(200, count - 1); i++) {
    samples.push(await measure(() => get('next').click()));
    if (get('list').querySelector('[aria-current="true"]')?.dataset.index !== String(i)) {
      throw Error(`Instruction ${i} was not revealed in the list`);
    }
    maxRows = Math.max(maxRows, rows());
  }
  const p95 = key => samples.map(sample => sample[key]).sort((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1];
  return {width: innerWidth, height: innerHeight, loadSync: load.sync, loadFrame: load.frame,
    selectSync: p95('sync'), selectFrame: p95('frame'), samples: samples.length, maxRows};
}

// The DevTools pipe stays local. One command is outstanding at a time; CDP events have no id.
async function* replies(stream) {
  stream.setEncoding('utf8');
  let buffer = '';
  for await (const chunk of stream) {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\0')) !== -1) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (message.id) yield message;
    }
  }
}

async function chromium(work, markup, message) {
  const [css, script] = await Promise.all(['graph.css', 'graph.js'].map(name => readFile(path.join(root, 'extension', name), 'utf8')));
  const child = spawn(chrome, ['--headless', '--no-sandbox', '--disable-gpu', '--remote-debugging-pipe',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', `--user-data-dir=${path.join(work, 'profile')}`],
  {stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], timeout: 120000});
  const exited = new Promise(resolve => { child.once('exit', resolve); child.once('error', resolve); });
  let startupError, id = 0;
  child.on('error', error => { startupError = error; });
  child.stdio[3].on('error', error => { startupError = error; });
  const messages = replies(child.stdio[4]);
  async function send(method, params = {}, sessionId) {
    const request = JSON.stringify({id: ++id, method, params, sessionId}) + '\0';
    await new Promise((resolve, reject) => child.stdio[3].write(request, error => error ? reject(error) : resolve()));
    const {value} = await messages.next();
    if (!value || value.id !== id) throw startupError ?? Error(`Chromium stopped during ${method}`);
    if (value.error) throw Error(`${method}: ${value.error.message}`);
    return value.result;
  }
  try {
    const {product} = await send('Browser.getVersion');
    const results = [];
    for (const [width, height] of [[1200, 900], [375, 800]]) {
      const {targetId} = await send('Target.createTarget', {url: 'about:blank'});
      const {sessionId} = await send('Target.attachToTarget', {targetId, flatten: true});
      await send('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: 1, mobile: false}, sessionId);
      const {result, exceptionDetails} = await send('Runtime.evaluate', {awaitPromise: true, returnByValue: true, expression: `
        document.head.appendChild(document.createElement('style')).textContent = ${JSON.stringify(css)};
        document.body.innerHTML = ${JSON.stringify(markup)};
        window.acquireVsCodeApi = () => ({postMessage() {}, setState() {}});
        ${script}
        (${measureView})(JSON.parse(${JSON.stringify(JSON.stringify(message))}));`}, sessionId);
      if (exceptionDetails) throw Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      results.push({...result.value, product});
      await send('Target.closeTarget', {targetId});
    }
    return results;
  } finally {
    child.kill();
    child.stdio[3].destroy();
    child.stdio[4].destroy();
    await exited;
  }
}

const fixed = value => value === undefined ? 'n/a' : value.toFixed(1);
const work = await mkdtemp(path.join(tmpdir(), 'cirsie-benchmark-'));
const host = createHost();
host.settings = {maxArtifactBytes: caps.maxBytes, maxInstructions: caps.maxInstructions};
let panel;
host.mock.window.createWebviewPanel = () => (panel = host.panel());
try {
  const views = [];
  console.log(`Node ${process.version}, ${platform()} ${release()}, ${cpus()[0].model} × ${cpus().length}, ${(totalmem() / 2 ** 30).toFixed(1)} GiB RAM\n`);
  console.log('| Artifact | Bytes | Instructions | Edges | Analyze ms | Compare ms | Fresh worker ms | Graph message bytes | Lint findings | Comparison and alignment |');
  console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
  for await (const {file, name, candidate, comparison} of cases(work)) {
    const bytes = await readFile(file);
    const title = name.replaceAll('|', '\\|').replace(/[\r\n]/g, ' ');
    let analyzed;
    try {
      analyzed = await threeRuns(() => analyzeArtifact(bytes, path.basename(file), 'bench', caps));
    } catch (error) {
      // A refused artifact is a result, not a crash: report it and measure the rest.
      if (!(error instanceof ArtifactError)) throw error;
      console.log(`| ${title} | ${bytes.byteLength} | refused | | | | | | | ${error.code}: ${error.message} |`);
      process.exitCode = 1;
      continue;
    }
    const comparedTo = await analyzeArtifact(candidate ?? bytes, 'candidate.zkir', 'bench', caps);
    const compared = await threeRuns(() => compareArtifacts(analyzed.value, comparedTo));
    const worker = await threeRuns(() => freshWorker(bytes, path.basename(file)));
    host.state.clear();
    await host.activate();
    if (!await host.execute('zkirExplorer.openFile', host.uri(file))) throw Error(host.errors.join('\n') || 'Open failed');
    await host.execute('zkirExplorer.graph');
    await host.receive({type: 'ready'});
    const message = host.lastLoad();
    const {instructions, edges, lint} = message.circuit;
    const {method, approximate, counts} = compared.value;
    console.log(`| ${title} | ${bytes.byteLength} | ${instructions.length} | ${edges.length} | ${fixed(analyzed.ms)} | ${fixed(compared.ms)} | ` +
      `${fixed(worker.ms)} | ${Buffer.byteLength(JSON.stringify(message))} | ${lint.findings.length} | ${comparison}, ` +
      `${method}${approximate ? ' (approximate)' : ''}, ${counts.matched} matched, ${counts.added} added, ${counts.removed} removed |`);
    if (chrome) {
      const markup = panel.webview.html.match(/<body>([\s\S]*?)<script nonce=/)[1];
      for (const view of await chromium(work, markup, message)) views.push({name: title, ...view});
    }
  }
  console.log('\nNode timings are medians of three runs. Graph bytes measure the baseline-only extension load message serialized as UTF-8 JSON, including lint.');
  if (views.length) {
    console.log(`\n${views[0].product}, device scale factor 1, one fresh page per viewport. Timing starts at webview message dispatch or Next activation. Sync includes DOM and forced layout. Frame includes the next animation frame and connector layout. VS Code IPC and display paint are outside both timings.\n`);
    console.log('| Artifact | Viewport | Load sync ms | Load frame ms | Selection sync p95 ms | Selection frame p95 ms | Selections | Max mounted rows |');
    console.log('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const view of views) console.log(`| ${view.name} | ${view.width}×${view.height} | ${fixed(view.loadSync)} | ${fixed(view.loadFrame)} | ` +
      `${fixed(view.selectSync)} | ${fixed(view.selectFrame)} | ${view.samples} | ${view.maxRows} |`);
  } else console.log('\nWebview rendering was skipped. Pass --chrome or set CHROME to a Chromium executable.');
  console.log(`\nPeak Node RSS ${(process.resourceUsage().maxRSS / 1024).toFixed(0)} MiB, including worker threads and excluding Chromium.`);
} finally {
  host.restore();
  await rm(work, {recursive: true, force: true});
}
