import {describeSelector} from './config.js';
import {rules} from './lint-rules.js';
// SARIF uses one-based line and column numbers and an exclusive end column.
import path from 'node:path';

const schema = 'https://docs.oasis-open.org/sarif/sarif/v2.1.0/errata01/os/schemas/sarif-schema-2.1.0.json';
// Braces in SARIF message text otherwise introduce argument placeholders.
const message = text => ({text: text.replace(/[{}]/g, brace => brace + brace)});

export function sarifReport(analysis, file, cwd, {baseline, comparison} = {}) {
  const relative = path.relative(cwd, path.resolve(cwd, file));
  const uri = (path.isAbsolute(relative) ? analysis.artifact.name : relative).split(path.sep).map(encodeURIComponent).join('/');
  const inputSpans = new Map(analysis.data.inputs.map((input, i) => [input?.name, analysis.locations.inputs[i]]));
  const introduced = comparison?.lint.newStructuralFindings ?? comparison?.lint.newFindings;
  const newResults = Array.isArray(introduced) ? new Set(introduced) : undefined;

  const results = (analysis.lint.allFindings ?? analysis.lint.findings).map(finding => {
    const span = finding.instructionIndex === undefined
      ? inputSpans.get(finding.input) : analysis.locations.instructions[finding.instructionIndex];
    const physicalLocation = {artifactLocation: {uri}};
    if (span) physicalLocation.region = {startLine: span.start.line + 1, startColumn: span.start.character + 1,
      endLine: span.end.line + 1, endColumn: span.end.character + 1};
    return {ruleId: finding.code, level: finding.severity === 'info' ? 'note' : 'warning',
      message: message(finding.message), locations: [{physicalLocation}],
      ...(finding.reason ? {suppressions: [{kind: 'external', status: 'accepted', justification: finding.reason}]} : {}),
      ...(newResults ? {baselineState: newResults.has(finding) ? 'new' : 'unchanged'} : {})};
  });
  const notifications = [];
  for (const [side, subject] of [['baseline', baseline], [baseline ? 'candidate' : 'artifact', analysis]]) {
    for (const entry of subject === analysis ? subject.lint.unmatched ?? [] : []) {
      notifications.push({level: 'warning', message: message(`.cirsie.json has no match for ${describeSelector(entry)} in ${side} ${subject.artifact.name}.`)});
    }
    if (subject?.lint.status === 'skipped') notifications.push({level: 'warning',
      message: message(`Lint skipped for ${side} ${subject.artifact.name} because the decode is partial.`)});
  }
  return {$schema: schema, version: '2.1.0', runs: [{tool: {driver: {name: 'Cirsie', version: analysis.decoder.version, rules}},
    columnKind: 'utf16CodeUnits', newlineSequences: ['\r\n', '\n', '\r'], results, invocations: [{executionSuccessful: true, toolExecutionNotifications: notifications}]}]};
}
