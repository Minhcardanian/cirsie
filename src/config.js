import {rules} from './lint-rules.js';

export const maxConfigBytes = 256 * 1024;
const codes = new Set(rules.map(rule => rule.id));
const fields = new Set(['code', 'input', 'instruction', 'reason']);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function parseConfig(text) {
  if (new TextEncoder().encode(text).length > maxConfigBytes) throw Error('.cirsie.json exceeds 256 KiB.');
  let config;
  try { config = JSON.parse(text); }
  catch { throw Error('.cirsie.json must contain valid JSON.'); }
  if (!record(config) || !Array.isArray(config.ignore) || Object.keys(config).some(key => key !== 'ignore')) {
    throw Error('.cirsie.json needs an object with an ignore array.');
  }
  for (const [i, entry] of config.ignore.entries()) {
    const at = `.cirsie.json ignore[${i}]`;
    if (!record(entry) || Object.keys(entry).some(key => !fields.has(key))) throw Error(`${at} has an unknown field or shape.`);
    if (!codes.has(entry.code)) throw Error(`${at} needs a known lint code.`);
    if (typeof entry.reason !== 'string' || !entry.reason.trim()) throw Error(`${at} needs a nonblank reason.`);
    if ('input' in entry && (typeof entry.input !== 'string' || !entry.input.length)) throw Error(`${at}.input needs a nonempty input name.`);
    if ('instruction' in entry && (!Number.isSafeInteger(entry.instruction) || entry.instruction < 0)) {
      throw Error(`${at}.instruction needs a nonnegative instruction index.`);
    }
  }
  return config;
}

export function parseConfigBytes(bytes) {
  if (bytes.byteLength > maxConfigBytes) throw Error('.cirsie.json exceeds 256 KiB.');
  let text;
  try { text = new TextDecoder('utf-8', {fatal: true}).decode(bytes); }
  catch { throw Error('.cirsie.json must contain valid UTF-8.'); }
  return parseConfig(text);
}

export function describeSelector({code, input, instruction}) {
  return [code, input === undefined ? '' : `input ${input}`,
    instruction === undefined ? '' : `instruction #${instruction}`].filter(Boolean).join(' · ');
}

const selector = (code, input, instruction) => JSON.stringify([code, input, instruction]);

/** Project raw lint into active and accepted findings, preserving structural evidence for export. */
export function applyConfig(analysis, config) {
  if (!config?.ignore.length) return analysis;
  const lint = analysis.lint;
  const entries = new Map();
  for (const entry of config.ignore) {
    const key = selector(entry.code, entry.input, entry.instruction);
    if (!entries.has(key)) entries.set(key, entry);
  }
  const matched = new Set(), active = [], accepted = [], allFindings = [];
  const counts = {warning: 0, info: 0};
  for (const f of lint.findings) {
    const exact = selector(f.code, f.input, f.instructionIndex), general = selector(f.code);
    const entry = entries.get(exact) ?? entries.get(general);
    if (entry) {
      matched.add(exact);
      matched.add(general);
      const item = {...f, reason: entry.reason};
      accepted.push(item);
      allFindings.push(item);
    } else {
      active.push(f);
      counts[f.severity]++;
      allFindings.push(f);
    }
  }
  const unmatched = lint.status === 'complete' ? config.ignore.filter(e => !matched.has(selector(e.code, e.input, e.instruction))) : [];
  return {...analysis, lint: {...lint, findings: active, counts, accepted, unmatched, allFindings, allCounts: lint.counts}};
}
