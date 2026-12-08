// Command-line front end for scripts, CI and agents. Every command can print JSON.
import {describeSelector} from './config.js';
import {readProjectConfig} from './config-node.js';
import {sarifReport} from './sarif.js';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {analysisJsonParts, analyzeArtifact, compareArtifacts, comparisonMarkdown, withContext} from './analysis.js';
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

const switches = {'--json': 'json', '--markdown': 'markdown', '--sarif': 'sarif', '-h': 'help', '--help': 'help'};
const integers = {'--depth': ['depth', 1], '--limit': ['limit', 1], '--max-bytes': ['maxBytes', 1024],
  '--max-instructions': ['maxInstructions', 1, maxInstructionLimit]};

export function parseArgs(argv) {
  const options = {json: false, markdown: false, failOn: [], direction: 'backward', depth: 2, limit: 200,
    maxBytes: limits.artifactBytes, maxInstructions: limits.instructions};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new UsageError(`${arg} needs a value.`);
      return argv[++i];
    };
    if (Object.hasOwn(switches, arg)) options[switches[arg]] = true;
    else if (Object.hasOwn(integers, arg)) {
      const [key, minimum, maximum] = integers[arg], number = Number(value());
      if (!Number.isInteger(number) || number < minimum || number > (maximum ?? Number.MAX_SAFE_INTEGER)) {
        throw new UsageError(maximum ? `${arg} needs an integer from ${minimum} to ${maximum}.` : `${arg} needs an integer of at least ${minimum}.`);
      }
      options[key] = number;
    } else if (arg === '--fail-on') options.failOn.push(...value().split(',').map(rule => rule.trim()).filter(Boolean));
    else if (arg === '--direction') {
      options.direction = value();
      if (!['backward', 'forward'].includes(options.direction)) throw new UsageError('--direction is backward or forward.');
    } else if (arg.startsWith('--')) throw new UsageError(`Unknown option ${arg}.`);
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

/** @typedef {{code: number, stdout: (string | Uint8Array)[], stderr?: string[]}} Outcome what a command prints */

const line = text => text.endsWith('\n') ? text : text + '\n';

// Only the last artifact, the candidate of a comparison, reports .cirsie.json entries that match nothing.
async function loadAnalyses({files, request = {}}, {cwd, engine, version, maxBytes, maxInstructions}) {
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
    analyses.push(withContext(raw, {config, provingSize: await readProvingSize(path.resolve(cwd, files[i]))}));
  }
  const last = analyses[analyses.length - 1];
  const notices = (last.lint.unmatched ?? []).map(entry =>
    `cirsie: .cirsie.json has no match in ${last.artifact.name} for ${describeSelector(entry)}\n`);
  return {analyses, notices, comparison: engineResult?.comparison, trace: engineResult?.sides[0].trace};
}

// A command's only I/O is `load`. runCli prints the load notices first, even when the command then fails.
/** @type {Record<string, (args: string[], options: any, load: Function) => Promise<Outcome>>} */
const commands = {
  async analyze([file], options, load) {
    const {analyses: [analysis]} = await load({files: [file], request: {graph: options.json}});
    return {code: 0, stdout: options.json ? analysisJsonParts(analysis) : [line(analyzeText(analysis))]};
  },
  async lint([file], options, load) {
    const rules = options.failOn;
    for (const rule of rules) if (!['warning', 'note', 'info'].includes(rule)) throw new UsageError(`lint --fail-on takes warning or note, not ${rule}.`);
    const {analyses: [analysis]} = await load({files: [file]});
    const {lint} = analysis;
    const text = options.sarif ? JSON.stringify(sarifReport(analysis, file, options.cwd))
      : options.json ? JSON.stringify({artifact: analysis.artifact.name, ...lint}) : lintText(analysis);
    const hit = rules.includes('info') || rules.includes('note') ? lint.findings.length
      : rules.includes('warning') ? lint.counts.warning : 0;
    return {code: hit ? 1 : 0, stdout: [line(text)]};
  },
  async diff(args, options, load) {
    if (args.length < 2) throw new UsageError('diff needs a baseline and a candidate.');
    const loaded = await load({files: args.slice(0, 2), request: {graph: options.json}});
    const [baseline, candidate] = loaded.analyses;
    const comparison = compareArtifacts(baseline, candidate, loaded.comparison);
    const failures = diffFailures(baseline, candidate, comparison, options.failOn);
    // Markdown wins over JSON, as it always has.
    const stdout = options.sarif ? [line(JSON.stringify(sarifReport(candidate, args[1], options.cwd, {baseline, comparison})))]
      : options.markdown ? [line(comparisonMarkdown(baseline, candidate, comparison))]
      : options.json ? analysisJsonParts(baseline, candidate, comparison) : [line(diffText(baseline, candidate, comparison))];
    return {code: failures.length ? 1 : 0, stdout, stderr: failures.map(failure => `fail-on: ${failure}\n`)};
  },
  async trace([file, index], options, load) {
    // Load errors come before a bad instruction number, as without the engine.
    let start, badIndex;
    try { start = parseIndex(index); } catch (error) { badIndex = error; }
    const {direction, depth, limit} = options;
    const loaded = await load({files: [file], request: badIndex ? {} : {trace: {start, direction, depth, limit}}});
    if (badIndex) throw badIndex;
    if (loaded.trace?.error) throw new RangeError(loaded.trace.error);
    const result = loaded.trace ?? trace(loaded.analyses[0], start, options);
    return {code: 0, stdout: [line(options.json ? JSON.stringify(result) : traceText(result))]};
  },
};

/** Runs one command. Returns the exit code; never calls process.exit. */
export async function runCli(argv, {stdout, stderr, cwd = process.cwd(), version = '0.0.0', serve, engine = enginePath()} = {}) {
  const notices = [];
  const print = outcome => {
    for (const text of notices) stderr.write(text);
    for (const text of outcome.stdout) stdout.write(text);
    for (const text of outcome.stderr ?? []) stderr.write(text);
    return outcome.code;
  };
  try {
    const {command, args, options} = parseArgs(argv);
    if (options.help || !command) return print({code: command || options.help ? 0 : 2, stdout: [line(usage)]});
    if (options.sarif && (!['lint', 'diff'].includes(command) || options.json || options.markdown)) {
      throw new UsageError('--sarif requires lint or diff and selects its own output format.');
    }
    if (command === 'mcp') {
      if (!serve) throw new UsageError('The mcp command is only available from the cirsie executable.');
      await serve();
      return 0;
    }
    if (!Object.hasOwn(commands, command)) throw new UsageError(`Unknown command ${command}.`);
    const load = request => {
      for (const file of request.files) if (!file) throw new UsageError(`${command} needs an artifact path.`);
      return loadAnalyses(request, {cwd, engine, version, maxBytes: options.maxBytes, maxInstructions: options.maxInstructions})
        .then(loaded => { notices.push(...loaded.notices); return loaded; });
    };
    return print(await commands[command](args, {...options, cwd}, load));
  } catch (error) {
    return print({code: 2, stdout: [], stderr: [`cirsie: ${error.message}\n`,
      ...(error.code === 'limit_exceeded' ? ['Raise the limits with --max-bytes and --max-instructions.\n'] : []),
      ...(error instanceof UsageError ? ['Run cirsie --help for usage.\n'] : [])]});
  }
}
