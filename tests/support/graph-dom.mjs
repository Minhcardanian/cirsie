import {readFileSync} from 'node:fs';
import {JSDOM} from 'jsdom';
import {parse} from '../../src/parser.js';
import {lintAnalysis} from '../../src/lint.js';

// Loads the webview markup and script into jsdom and delivers a parsed circuit as the host would.
export function openGraph(circuit, selected = 0) {
  const host = readFileSync('extension/extension.cjs', 'utf8');
  const markup = host.match(/<body>([\s\S]+?)<script nonce=/)[1];
  const dom = new JSDOM(markup, {runScripts: 'outside-only'});
  const {window} = dom;
  const messages = [];
  window.requestAnimationFrame = run => run();
  window.acquireVsCodeApi = () => ({postMessage: message => messages.push(message), setState() {}});
  window.eval(readFileSync('extension/graph.js', 'utf8'));
  const get = id => window.document.getElementById(id);
  const parsed = parse(JSON.stringify(circuit));
  const rows = parsed.instructions.map(row => ({raw: row.raw, operands: row.operands, definitions: row.definitions,
    decoded: row.decoded, partial: !row.decoded || parsed.diagnostics.some(d => d.instructionIndex === row.index)}));
  // Mirror the host: findings travel with their instruction and as a list for the summary panel.
  const lint = lintAnalysis(parsed);
  for (const finding of lint.findings) {
    if (Number.isInteger(finding.instructionIndex)) (rows[finding.instructionIndex].findings ??= []).push(finding);
  }
  window.dispatchEvent(new window.MessageEvent('message', {data: {type: 'load', name: 'big.zkir', selected, circuit: {
    instructions: rows, edges: parsed.edges, status: parsed.decoder.status, warningCount: parsed.diagnostics.length, version: '3.1', lint,
  }}}));
  const type = (id, value) => { get(id).value = value; get(id).dispatchEvent(new window.Event(id === 'search' || id === 'jump' ? 'input' : 'change')); };
  const press = (id, key) => get(id).dispatchEvent(new window.KeyboardEvent('keydown', {key, bubbles: true, cancelable: true}));
  return {dom, window, get, messages, type, press};
}

