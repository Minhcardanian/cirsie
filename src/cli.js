import {applyConfig, describeSelector} from './config.js';
import {readProjectConfig} from './config-node.js';
import {sarifReport} from './sarif.js';
// Command-line front end for scripts, CI and agents. Every command can print JSON.
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {analysisJson, analysisJsonParts, analyzeArtifact, compareArtifacts, comparisonMarkdown} from './analysis.js';
import {checkArtifactSize, limits, limitsFor, maxInstructionLimit} from './parser.js';
import {engineAnalysis, enginePath, runEngine} from './engine-node.js';
import {trace} from './trace.js';
import {describeProvingSize, sizeProblem} from './keys.js';
import {readProvingSize} from './keys-node.js';

export const usage = `Usage: cirsie <command> [options]

Commands
  analyze <file>                 Summarize an artifact
  lint <file>                    List values that never reach a constraint
  diff <baseline> <candidate>    Compare two builds
  trace <file> <#index>          Follow dependencies from one instruction
  mcp                            Serve these tools to an agent over stdio (Model Context Protocol)

Options
  --json                         Print machine-readable JSON
  --markdown                     diff: print the Markdown report
  --sarif                        lint or diff: print SARIF 2.1.0
  --fail-on <rules>              lint: warning | note (alias info)
                                 diff: comma-separated changes, metadata, lint,
                                 opcode:<name>, instructions:+<n>, instructions:+<n>%
                                 or k (circuit size from the verifier keys rose)
  --direction backward|forward   trace direction (default backward)
  --depth <n>                    trace depth (default 2)
  --limit <n>                    trace node limit (default 200)
  --max-bytes <n>                Largest artifact to read (default ${limits.artifactBytes})
  --max-instructions <n>         Most instructions to analyze, up to ${maxInstructionLimit} (default ${limits.instructions})

Exit codes: 0 success, 1 a --fail-on rule matched, 2 usage or input error.`;

export class UsageError extends Error {}

export function parseArgs(argv) {
  const options = {json: false, markdown: false, failOn: [], direction: 'backward', depth: 2, limit: 200,
    maxBytes: limits.artifactBytes, maxInstructions: limits.instructions};
  const positional = [];
  const integer = (name, value, minimum, maximum = Number.MAX_SAFE_INTEGER) => {
    const number = Number(value);
    if (!Number.isInteger(number) || number < minimum || number > maximum) {
      throw new UsageError(maximum === Number.MAX_SAFE_INTEGER ? `${name} needs an integer of at least ${minimum}.`
        : `${name} needs an integer from ${minimum} to ${maximum}.`);
    }
    return number;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new UsageError(`${arg} needs a value.`);
      return argv[++i];
    };
    if (arg === '--json') options.json = true;
    else if (arg === '--markdown') options.markdown = true;
    else if (arg === '--sarif') options.sarif = true;
    else if (arg === '--fail-on') options.failOn.push(...value().split(',').map(rule => rule.trim()).filter(Boolean));
    else if (arg === '--direction') {
      options.direction = value();
      if (!['backward', 'forward'].includes(options.direction)) throw new UsageError('--direction is backward or forward.');
    } else if (arg === '--depth') options.depth = integer('--depth', value(), 1);
    else if (arg === '--limit') options.limit = integer('--limit', value(), 1);
    else if (arg === '--max-bytes') options.maxBytes = integer('--max-bytes', value(), 1024);
    else if (arg === '--max-instructions') options.maxInstructions = integer('--max-instructions', value(), 1, maxInstructionLimit);
    else if (arg === '-h' || arg === '--help') options.help = true;
    else if (arg.startsWith('--')) throw new UsageError(`Unknown option ${arg}.`);
    else positional.push(arg);
  }
  return {command: positional[0], args: positional.slice(1), options};
}

export async function loadArtifact(file, {cwd = process.cwd(), maxBytes = limits.artifactBytes,
  maxInstructions = limits.instructions, version = '0.0.0'} = {}) {
  const absolute = path.resolve(cwd, file);
  const bytes = await readFile(absolute);
  return analyzeArtifact(new Uint8Array(bytes), path.basename(absolute), version, {maxBytes, maxInstructions});
}

/** Evaluates --fail-on rules for diff. Returns the rules that matched, each with a reason. */
export function diffFailures(baseline, candidate, comparison, rules) {
  const failures = [];
  for (const rule of rules) {
    if (rule === 'changes') {
      if (comparison.changes.length) failures.push(`${comparison.changes.length} instruction differences`);
    } else if (rule === 'metadata') {
      const {version, commitment, inputs, outputs} = comparison.metadata;
      const changed = [version.changed && 'version', commitment.changed && 'commitment flag',
        inputs.changed && 'inputs', outputs.changed === true && 'output types'].filter(Boolean);
      if (changed.length) failures.push(`metadata changed: ${changed.join(', ')}`);
    } else if (rule === 'lint') {
      const added = comparison.lint?.newFindings;
      if (added === null || added === undefined) failures.push('lint could not run on both artifacts (partial decode)');
      else if (added.length) failures.push(`${added.length} new lint findings`);
    } else if (rule.startsWith('opcode:')) {
      const opcode = rule.slice(7);
      const row = comparison.histogramDelta.find(entry => entry.opcode === opcode);
      if (row && row.delta > 0) failures.push(`${opcode} count rose ${row.before} → ${row.after}`);
    } else if (/^instructions:\+\d+%?$/.test(rule)) {
      const before = baseline.summary.instructions, after = candidate.summary.instructions;
      const amount = Number(rule.slice(14).replace('%', ''));
      const allowed = rule.endsWith('%') ? before * (1 + amount / 100) : before + amount;
      if (after > allowed) failures.push(`instructions grew ${before} → ${after}, above ${rule.slice(13)}`);
    } else if (rule === 'k') {
      const size = comparison.provingSize;
      if (!size) {
        const problems = [['baseline', baseline], ['candidate', candidate]]
          .flatMap(([side, analysis]) => sizeProblem(analysis.provingSize) ? [`${side} has ${sizeProblem(analysis.provingSize)}`] : []);
        failures.push(`circuit size unknown: ${problems.join('; ')}`);
      }
      else if (size.delta > 0) failures.push(`circuit size rose k ${size.before} → ${size.after} (proving domain ×${size.domainFactor})`);
    } else throw new UsageError(`Unknown --fail-on rule ${rule}.`);
  }
  return failures;
}

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

function lintText(analysis) {
  const {lint} = analysis;
  if (lint.status === 'skipped') return `${analysis.artifact.name}: lint skipped because the artifact only partly decoded.`;
  const lines = [`${analysis.artifact.name}: ${plural(lint.counts.warning, 'warning')}, ${plural(lint.counts.info, 'note')}` +
    `, checked against ${plural(lint.sinks, 'sink')} (constraints, assertions, impacts and outputs)`];
  if (lint.accepted?.length) lines.push(`  ${plural(lint.accepted.length, 'accepted finding')} (.cirsie.json)`);
  for (const finding of lint.findings) {
    lines.push(`  ${(finding.severity === 'info' ? 'note' : finding.severity).padEnd(7)} ${finding.code.padEnd(22)} ${finding.message}`);
  }
  return lines.join('\n');
}

function sizeLines(size) {
  const text = describeProvingSize(size);
  return text ? [`  ${text.startsWith('circuit size') ? text : 'circuit size ' + text}`] : [];
}

function analyzeText(analysis) {
  const {artifact, decoder, summary, lint} = analysis;
  const top = [...summary.opcodes].sort((a, b) => b.count - a.count).slice(0, 8)
    .map(({opcode, count}) => `${opcode} ${count}`).join(', ');
  return [
    `${artifact.name} · ZKIR ${artifact.zkirVersion} · ${decoder.status} decode`,
    `  instructions ${summary.instructions} · inputs ${summary.inputs.length} · edges ${analysis.edgeCount ?? analysis.edges.length}`,
    `  opcodes ${top || 'none'}`,
    `  diagnostics ${analysis.diagnostics.length}` +
      ` · lint ${lint.status === 'complete' ? `${lint.counts.warning} warnings, ${lint.counts.info} notes` : 'skipped'}`,
    ...sizeLines(analysis.provingSize),
    `  sha256 ${artifact.sha256}`,
  ].join('\n');
}

function diffText(baseline, candidate, comparison) {
  const {counts, histogramDelta, provenance} = comparison;
  const lines = [`${baseline.artifact.name} → ${candidate.artifact.name} (${provenance.state})`,
    `  instructions ${baseline.summary.instructions} → ${candidate.summary.instructions}` +
      ` · matched ${counts.matched} · added ${counts.added} · removed ${counts.removed} · positional ${counts.positionalDifferences}`];
  if (comparison.provingSize) {
    const {before, after, delta, domainFactor} = comparison.provingSize;
    lines.push(`  circuit size k ${before} → ${after}${delta ? ` (proving domain ×${domainFactor})` : ''}, from the verifier keys`);
  } else if ([baseline, candidate].some(side => side.provingSize?.status === 'read' || side.provingSize?.status === 'unreadable')) {
    lines.push(`  circuit size not compared: ${[baseline, candidate].map(side => sizeProblem(side.provingSize) ?? `k = ${side.provingSize.k}`).join(' → ')}`);
  }
  for (const {opcode, before, after, delta} of histogramDelta) lines.push(`  ${opcode} ${before} → ${after} (${delta > 0 ? '+' : ''}${delta})`);
  const added = comparison.lint.newFindings;
  if (added?.length) lines.push(`  new lint findings: ${added.length}`, ...added.map(finding => `    ${finding.message}`));
  return lines.join('\n');
}

function traceText(result) {
  const name = node => node.input !== undefined ? `input ${node.input}` : `#${node.index} ${node.opcode}`;
  const lines = [`${result.direction} trace from #${result.start} ${result.nodes[0].opcode}, depth ${result.depth}`];
  for (const node of result.nodes.slice(1)) lines.push(`${'  '.repeat(node.depth)}${name(node)}`);
  if (result.truncated) lines.push('  (node limit reached)');
  if (result.beyondDepth) lines.push(`  ${result.beyondDepth} more beyond depth ${result.depth}`);
  return lines.join('\n');
}

export function parseIndex(value) {
  const index = Number(String(value ?? '').replace(/^#/, ''));
  if (!Number.isInteger(index) || index < 0) throw new UsageError('Give an instruction number such as #12.');
  return index;
}

/** Runs one command. Returns the exit code; never calls process.exit. */
export async function runCli(argv, {stdout, stderr, cwd = process.cwd(), version = '0.0.0', serve, engine = enginePath()} = {}) {
  const write = text => stdout.write(text.endsWith('\n') ? text : text + '\n');
  const writeParts = parts => { for (const part of parts) stdout.write(part); };
  try {
    const {command, args, options} = parseArgs(argv);
    if (options.help || !command) { write(usage); return command || options.help ? 0 : 2; }
    if (options.sarif && (!['lint', 'diff'].includes(command) || options.json || options.markdown)) {
      throw new UsageError('--sarif requires lint or diff and selects its own output format.');
    }
    const {maxBytes, maxInstructions} = options;
    // Analyzes the artifacts with the native engine when it is built, else with the JavaScript core.
    // Only the candidate of a comparison reports .cirsie.json entries that match nothing.
    const load = async (files, request = {}) => {
      for (const file of files) if (!file) throw new UsageError(`${command} needs an artifact path.`);
      const policy = readProjectConfig(cwd);
      let raws, engineResult;
      if (engine) {
        const read = async file => {
          const bytes = await readFile(path.resolve(cwd, file));
          checkArtifactSize(bytes.byteLength, limitsFor({maxBytes, maxInstructions}).artifactBytes);
          return bytes;
        };
        const analyzed = Promise.all(files.map(read)).then(inputs => runEngine(engine, inputs, {maxInstructions, ...request}));
        [engineResult] = await Promise.all([analyzed, policy]);
        raws = engineResult.sides.map((side, i) => engineAnalysis(side, path.basename(path.resolve(cwd, files[i])), version,
          engineResult.fragments.slice(2 * i, 2 * i + 2)));
      } else {
        raws = await Promise.all(files.map(file => Promise.all([loadArtifact(file, {cwd, maxBytes, maxInstructions, version}), policy])
          .then(([raw]) => raw)));
      }
      const config = await policy;
      const analyses = [];
      for (const [i, raw] of raws.entries()) {
        const analysis = {...applyConfig(raw, config), provingSize: await readProvingSize(path.resolve(cwd, files[i]))};
        for (const entry of i === raws.length - 1 ? analysis.lint.unmatched ?? [] : []) {
          stderr.write(`cirsie: .cirsie.json has no match in ${analysis.artifact.name} for ${describeSelector(entry)}\n`);
        }
        analyses.push(analysis);
      }
      return {analyses, comparison: engineResult?.comparison, trace: engineResult?.sides[0].trace};
    };
    const report = (baseline, candidate, comparison) => baseline.fragments
      ? writeParts(analysisJsonParts(baseline, candidate, comparison)) : write(analysisJson(baseline, candidate, comparison));
    const failRules = options.failOn;
    switch (command) {
      case 'analyze': {
        const {analyses: [analysis]} = await load([args[0]], {graph: options.json});
        if (options.json) report(analysis);
        else write(analyzeText(analysis));
        return 0;
      }
      case 'lint': {
        for (const rule of failRules) if (!['warning', 'note', 'info'].includes(rule)) throw new UsageError(`lint --fail-on takes warning or note, not ${rule}.`);
        const {analyses: [analysis]} = await load([args[0]]);
        const {lint} = analysis;
        if (options.sarif) write(JSON.stringify(sarifReport(analysis, args[0], cwd)));
        else write(options.json ? JSON.stringify({artifact: analysis.artifact.name, ...lint}) : lintText(analysis));
        const hit = failRules.includes('info') || failRules.includes('note') ? lint.findings.length
          : failRules.includes('warning') ? lint.counts.warning : 0;
        return hit ? 1 : 0;
      }
      case 'diff': {
        if (args.length < 2) throw new UsageError('diff needs a baseline and a candidate.');
        const loaded = await load(args.slice(0, 2), {graph: options.json});
        const [baseline, candidate] = loaded.analyses;
        const comparison = compareArtifacts(baseline, candidate, loaded.comparison);
        const failures = diffFailures(baseline, candidate, comparison, failRules);
        if (options.sarif) write(JSON.stringify(sarifReport(candidate, args[1], cwd, {baseline, comparison})));
        else if (options.markdown) write(comparisonMarkdown(baseline, candidate, comparison));
        else if (options.json) report(baseline, candidate, comparison);
        else write(diffText(baseline, candidate, comparison));
        for (const failure of failures) stderr.write(`fail-on: ${failure}\n`);
        return failures.length ? 1 : 0;
      }
      case 'trace': {
        // Load errors come before a bad instruction number, as without the engine.
        let start, badIndex;
        try { start = parseIndex(args[1]); } catch (error) { badIndex = error; }
        const {direction, depth, limit} = options;
        const loaded = await load([args[0]], badIndex ? {} : {trace: {start, direction, depth, limit}});
        if (badIndex) throw badIndex;
        if (loaded.trace?.error) throw new RangeError(loaded.trace.error);
        const result = loaded.trace ?? trace(loaded.analyses[0], start, options);
        write(options.json ? JSON.stringify(result) : traceText(result));
        return 0;
      }
      case 'mcp':
        if (!serve) throw new UsageError('The mcp command is only available from the cirsie executable.');
        await serve();
        return 0;
      default:
        throw new UsageError(`Unknown command ${command}.`);
    }
  } catch (error) {
    stderr.write(`cirsie: ${error.message}\n`);
    if (error.code === 'limit_exceeded') stderr.write('Raise the limits with --max-bytes and --max-instructions.\n');
    if (error instanceof UsageError) stderr.write('Run cirsie --help for usage.\n');
    return 2;
  }
}
