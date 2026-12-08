// Editor APIs the extension uses beyond the tree, webview and commands: Problems, hovers,
// definitions and file watching. Both extension test hosts share these.
export function editorApis(record = {}) {
  Object.assign(record, {problems: new Map(), hoverProvider: undefined, definitionProvider: undefined, watchers: []});
  class Range { constructor(startLine, startCharacter, endLine, endCharacter) {
    Object.assign(this, {start: {line: startLine, character: startCharacter}, end: {line: endLine, character: endCharacter}});
  } }
  class Diagnostic { constructor(range, message, severity) { Object.assign(this, {range, message, severity}); } }
  class Location { constructor(uri, range) { Object.assign(this, {uri, range}); } }
  class DiagnosticRelatedInformation { constructor(location, message) { Object.assign(this, {location, message}); } }
  class Hover { constructor(contents, range) { Object.assign(this, {contents, range}); } }
  class MarkdownString { constructor(value, supportThemeIcons) { Object.assign(this, {value, supportThemeIcons}); } }
  class RelativePattern { constructor(base, pattern) { Object.assign(this, {base, pattern}); } }
  const disposable = () => ({dispose() {}});
  return {
    DocumentLink: class { constructor(range, target) { Object.assign(this, {range, target}); } },
    Range, Diagnostic, DiagnosticRelatedInformation, Location, FileType: {File: 1, Directory: 2, SymbolicLink: 64}, Hover, MarkdownString, RelativePattern,
    DiagnosticSeverity: {Error: 0, Warning: 1, Information: 2, Hint: 3},
    ProgressLocation: {Notification: 15, Window: 10},
    languages: {
      createDiagnosticCollection: () => ({
        set: (uri, entries) => record.problems.set(uri.toString(), entries),
        clear: () => record.problems.clear(),
        dispose() {},
      }),
      registerDocumentLinkProvider: (_, provider) => { record.linkProvider = provider; return disposable(); },
      registerHoverProvider: (_, provider) => { record.hoverProvider = provider; return disposable(); },
      registerDefinitionProvider: (_, provider) => { record.definitionProvider = provider; return disposable(); },
    },
    createFileSystemWatcher: pattern => {
      const watcher = {pattern, listeners: [], created: [], deleted: [], disposed: false,
        onDidCreate: listener => { watcher.created.push(listener); return disposable(); },
        onDidDelete: listener => { watcher.deleted.push(listener); return disposable(); },
        onDidChange: listener => { watcher.listeners.push(listener); return disposable(); },
        dispose() { watcher.disposed = true; }};
      record.watchers.push(watcher);
      return watcher;
    },
  };
}
