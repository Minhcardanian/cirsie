// Runs the native engine (engine/, Rust) for the CLI. It decodes, lints, compares and traces large circuits
// several times faster than the JavaScript core and returns the graph as pre-serialized JSON, which the CLI
// writes straight to stdout. Without a built engine, or with CIRSIE_ENGINE=off, the CLI uses the JavaScript core.
import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {ArtifactError} from './parser.js';

const built = fileURLToPath(new URL(`../engine/target/release/cirsie-engine${process.platform === 'win32' ? '.exe' : ''}`, import.meta.url));

/** The engine binary to use: CIRSIE_ENGINE (a path, or off), else the local cargo build, else null. */
export function enginePath(env = process.env) {
  const choice = env.CIRSIE_ENGINE;
  if (choice === 'off') return null;
  if (choice) return choice;
  return existsSync(built) ? built : null;
}

/**
 * @param {string} binary
 * @param {Uint8Array[]} artifacts one artifact to analyze, or a baseline and a candidate to compare
 * @param {{maxInstructions: number, graph?: boolean, trace?: {start: number, direction: string, depth: number, limit: number}}} request
 * @returns {Promise<{sides: any[], comparison?: any, fragments: Uint8Array[]}>}
 */
export function runEngine(binary, artifacts, {maxInstructions, graph = false, trace}) {
  const args = [artifacts.length === 2 ? 'diff' : 'analyze', '--lengths', artifacts.map(bytes => bytes.byteLength).join(','),
    '--max-instructions', String(maxInstructions), ...(graph ? ['--graph'] : []),
    ...(trace ? ['--trace', String(trace.start), trace.direction, String(trace.depth), String(trace.limit)] : [])];
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {stdio: ['pipe', 'pipe', 'pipe']});
    const chunks = [];
    let stderr = '';
    child.stdout.on('data', chunk => chunks.push(chunk));
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    // The engine stops reading after an input error; its exit code reports that, not the broken pipe.
    child.stdin.on('error', () => {});
    for (const bytes of artifacts) child.stdin.write(bytes);
    child.stdin.end();
    child.on('close', code => {
      const output = Buffer.concat(chunks);
      const end = output.indexOf(10);
      const header = end < 0 ? null : JSON.parse(output.subarray(0, end).toString('utf8'));
      if (code === 3 && header?.error) return reject(new ArtifactError(header.error.code, header.error.message));
      if (code !== 0 || !header) return reject(Error(`cirsie-engine exited with code ${code}. ${stderr.trim()}`.trim()));
      const fragments = [];
      let at = end + 1;
      for (const length of header.fragments) {
        fragments.push(output.subarray(at, at + length));
        at += length;
      }
      resolve({...header, fragments});
    });
  });
}

/**
 * @typedef {ReturnType<typeof engineAnalysis>} EngineAnalysis An Analysis with no `instructions` or `edges`.
 * `data.instructions` holds only the rows that findings and the first 100 changes name; the graph stays in
 * `fragments`. Only the CLI's text and JSON output accept it.
 */
export function engineAnalysis(side, name, toolVersion, fragments) {
  const {artifact, decoder, hasOutputSignature, version, summary, diagnostics, warnings, lint, edgeCount, locations, rows} = side;
  const instructions = new Array(summary.instructions), spans = new Array(summary.instructions);
  for (const [index, row] of Object.entries(rows)) instructions[index] = row;
  for (const [index, span] of Object.entries(locations.instructions)) spans[index] = span;
  return {
    data: {version, inputs: summary.inputs, outputs: hasOutputSignature ? summary.outputs : [], instructions},
    warnings, diagnostics, hasOutputSignature, lint,
    locations: {inputs: locations.inputs, instructions: spans},
    artifact: {name, ...artifact, compilerVersion: null},
    decoder: {...decoder, name: 'Cirsie structural decoder', version: toolVersion},
    summary, edgeCount, ...(fragments.length ? {fragments} : {}),
  };
}
