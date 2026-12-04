// SARIF uses one-based line and column numbers and an exclusive end column.
import path from 'node:path';

const schema = 'https://docs.oasis-open.org/sarif/sarif/v2.1.0/errata01/os/schemas/sarif-schema-2.1.0.json';
const rules = [
  ['unused_input', 'warning', 'Unused circuit input', 'Check whether the circuit should read the named input.'],
  ['unconstrained_input', 'warning', 'Input has no path to a sink', 'Follow the consumers of the input. Check the intended constraint or remove the input.'],
  ['unconstrained_witness', 'warning', 'Witness has no path to a sink', 'Trace the private input and check where its value should be used.'],
  ['no_effect', 'note', 'Calculation has no path to a sink', 'Follow the consumers and check whether the result should reach an assertion, constraint, impact or output.'],
  ['unused_result', 'note', 'Instruction result is unused', 'Check whether another instruction should read this result.'],
].map(([id, level, title, help]) => ({id, defaultConfiguration: {level}, shortDescription: {text: title}, help: {text: help}}));

// Braces in SARIF message text otherwise introduce argument placeholders.
const message = text => ({text: text.replace(/[{}]/g, brace => brace + brace)});

export function sarifReport(analysis, file, cwd, {baseline, comparison} = {}) {
  const relative = path.relative(cwd, path.resolve(cwd, file));
  const uri = (path.isAbsolute(relative) ? analysis.artifact.name : relative).split(path.sep).map(encodeURIComponent).join('/');
  const inputSpans = new Map(analysis.data.inputs.map((input, i) => [input?.name, analysis.locations.inputs[i]]));
  const introduced = comparison?.lint.newFindings;
  const newResults = Array.isArray(introduced) ? new Set(introduced) : undefined;

  const results = analysis.lint.findings.map(finding => {
    const span = finding.instructionIndex === undefined
      ? inputSpans.get(finding.input) : analysis.locations.instructions[finding.instructionIndex];
    const physicalLocation = {artifactLocation: {uri}};
    if (span) physicalLocation.region = {startLine: span.start.line + 1, startColumn: span.start.character + 1,
      endLine: span.end.line + 1, endColumn: span.end.character + 1};
    return {ruleId: finding.code, level: finding.severity === 'info' ? 'note' : 'warning',
      message: message(finding.message), locations: [{physicalLocation}],
      ...(newResults ? {baselineState: newResults.has(finding) ? 'new' : 'unchanged'} : {})};
  });
  const notifications = [];
  for (const [side, subject] of [['baseline', baseline], [baseline ? 'candidate' : 'artifact', analysis]]) {
    if (subject?.lint.status === 'skipped') notifications.push({level: 'warning',
      message: message(`Lint skipped for ${side} ${subject.artifact.name} because the decode is partial.`)});
  }
  return {$schema: schema, version: '2.1.0', runs: [{tool: {driver: {name: 'Cirsie', version: analysis.decoder.version, rules}},
    columnKind: 'utf16CodeUnits', newlineSequences: ['\r\n', '\n', '\r'], results, invocations: [{executionSuccessful: true, toolExecutionNotifications: notifications}]}]};
}
