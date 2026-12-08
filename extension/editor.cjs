// Editor features: hover and go-to-definition for identifiers in a loaded artifact's own editor, and links
// from a comparison report to the instructions it lists.

const identifierPattern = /%[^\s",\]}]+/;

/** The instruction targets a report line names, such as "### Baseline #3 · Candidate #4". */
function reportTargets(text) {
  if (!/^### (?:Baseline|Candidate) #\d+/.test(text)) return [];
  return [...text.matchAll(/(Baseline|Candidate) #(\d+)/g)].map(match => ({side: match[1].toLowerCase(), index: Number(match[2]),
    start: match.index, end: match.index + match[0].length}));
}

function hoverLines(analysis, {name, side, inputIndex, producer}) {
  const link = row => `[#${row.index} ${row.opcode}](command:zkirExplorer.inspect?${encodeURIComponent(JSON.stringify([{side, index: row.index}]))})`;
  const lines = [];
  if (inputIndex >= 0) lines.push(`**${name}** · circuit input ${inputIndex} · \`${analysis.summary.inputs[inputIndex].type}\``);
  else if (producer) lines.push(`**${name}** · defined by ${link(producer)}`);
  else return [];
  const readers = analysis.instructions.filter(row => row.operands.some(operand => operand.value === name));
  lines.push(readers.length
    ? `Read by ${readers.slice(0, 8).map(link).join(', ')}${readers.length > 8 ? ` and ${readers.length - 8} more` : ''}`
    : 'Not read by any instruction.');
  const findings = (analysis.lint?.findings ?? []).filter(finding => inputIndex >= 0
    ? finding.input === name : finding.instructionIndex === producer.index);
  return [...lines, ...findings.map(finding => `$(warning) ${finding.message}`)];
}

function createEditorFeatures(vscode, {getState, spanRange}) {

  function identifierAt(document, position) {
    if (document.isDirty) return;
    const {baseline, candidate} = getState(), key = document.uri.toString();
    const side = baseline?.uri.toString() === key ? 'baseline' : candidate?.uri.toString() === key ? 'candidate' : undefined;
    const analysis = side === 'baseline' ? baseline : candidate?.analysis;
    const found = analysis && document.getWordRangeAtPosition(position, identifierPattern);
    if (!found) return;
    const name = document.getText(found);
    return {analysis, name, range: found, side, inputIndex: analysis.summary.inputs.findIndex(input => input?.name === name),
      producer: analysis.instructions.find(row => row.definitions.includes(name))};
  }

  const hovers = {
    provideHover(document, position) {
      const found = identifierAt(document, position);
      const lines = found ? hoverLines(found.analysis, found) : [];
      if (!lines.length) return;
      const markdown = new vscode.MarkdownString(lines.join('\n\n'), true);
      markdown.isTrusted = {enabledCommands: ['zkirExplorer.inspect']};
      return new vscode.Hover(markdown, found.range);
    },
  };

  const definitions = {
    provideDefinition(document, position) {
      const found = identifierAt(document, position);
      if (!found) return;
      const {analysis, inputIndex, producer} = found;
      const span = inputIndex >= 0 ? analysis.locations?.inputs[inputIndex] : producer && analysis.locations?.instructions[producer.index];
      return span && new vscode.Location(document.uri, spanRange(span));
    },
  };

  const reportLinks = reportUri => ({
    provideDocumentLinks(document) {
      const generation = getState().candidate?.generation;
      if (generation === undefined || document.uri.toString() !== reportUri(generation).toString()) return [];
      const links = [];
      for (let line = 0; line < document.lineCount; line++) {
        for (const {side, index, start, end} of reportTargets(document.lineAt(line).text)) {
          const target = vscode.Uri.parse('command:zkirExplorer.openReportInstruction?' +
            encodeURIComponent(JSON.stringify([{generation, side, index}])));
          const link = new vscode.DocumentLink(new vscode.Range(line, start, line, end), target);
          link.tooltip = `Inspect ${side} instruction #${index} in the graph`;
          links.push(link);
        }
      }
      return links;
    },
  });

  return {hovers, definitions, reportLinks};
}

module.exports = {createEditorFeatures, reportTargets};
