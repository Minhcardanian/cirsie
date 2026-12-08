// A minimal in-process VS Code host for extension tests. Every activate() call starts a fresh session.
import {createRequire} from 'node:module';
import {lstat, readFile, stat} from 'node:fs/promises';
import path from 'node:path';
import {editorApis} from './vscode-extras.mjs';

const require = createRequire(import.meta.url);
const Module = require('node:module');

export function createHost() {
  const host = {
    commands: new Map(), contexts: new Map(), documents: [], posted: [], infos: [], errors: [],
    state: new Map(), exported: new Map(), gates: new Map(),
    receive: undefined, tree: undefined, serializer: undefined, provider: undefined,
    folders: [], autoReload: true, settings: {maxArtifactBytes: 4 * 1024 * 1024, maxInstructions: 20_000}, sourceFiles: [], sourceSearches: [], openDocuments: [],
    saveDialog: async () => undefined, quickPick: async items => items[0],
  };
  class EventEmitter { event = () => {}; fire() {} dispose() {} }
  class TreeItem { constructor(label, collapsibleState) { this.label = label; this.collapsibleState = collapsibleState; } }
  const uri = (file, scheme = 'file', authority = '') => ({scheme, authority, path: file, fsPath: file,
    toString: () => scheme === 'file' ? file : `${scheme}://${authority}${file}`});
  const workspaceFolder = file => host.folders.filter(({uri: folder}) =>
    file.scheme === folder.scheme && file.authority === folder.authority &&
    (file.fsPath === folder.fsPath || file.fsPath.startsWith(folder.fsPath + path.sep)))
    .sort((a, b) => b.uri.fsPath.length - a.uri.fsPath.length)[0];
  const editor = editorApis(host);
  const disposable = () => ({dispose() {}});
  const panel = () => ({
    webview: {asWebviewUri: value => value, onDidReceiveMessage: callback => { host.receive = callback; return disposable(); },
      postMessage: message => host.posted.push(message), cspSource: 'test:'},
    reveal() {}, onDidDispose() {},
  });
  // A gate holds readFile for one path until the test releases it.
  const gated = async file => {
    const gate = host.gates.get(file.fsPath);
    if (gate) await gate.promise;
    return readFile(file.fsPath);
  };
  const mock = {
    env: {clipboard: {writeText: async () => {}}},
    EventEmitter, TreeItem, TreeItemCollapsibleState: {None: 0, Collapsed: 1},
    ...editor, ViewColumn: {Active: 1},
    Uri: {joinPath: (base, ...parts) => uri(path.join(base.fsPath, ...parts), base.scheme, base.authority), parse: uri},
    workspace: {
      getConfiguration: () => ({get: key => key === 'autoReload' ? host.autoReload : host.settings[key]}),
      getWorkspaceFolder: workspaceFolder,
      onDidChangeTextDocument: fn => { host.documentEdited = fn; return disposable(); },
      onDidCloseTextDocument: fn => { host.documentClosed = fn; return disposable(); },
      onDidChangeWorkspaceFolders: callback => { host.foldersChanged = callback; return disposable(); },
      onDidChangeConfiguration: callback => { host.configChanged = callback; return disposable(); },
      fs: {
        // The shape of vscode.FileStat: a FileType bit mask and times in milliseconds.
        stat: async file => {
          const [info, link] = await Promise.all([stat(file.fsPath), lstat(file.fsPath)]);
          const type = (info.isFile() ? 1 : 0) | (info.isDirectory() ? 2 : 0) | (link.isSymbolicLink() ? 64 : 0);
          return {type, size: info.size, mtime: info.mtimeMs, ctime: info.ctimeMs};
        },
        readFile: gated,
        writeFile: async (file, bytes) => host.exported.set(file.path, bytes.toString('utf8')),
      },
      workspaceFolders: undefined, textDocuments: host.openDocuments,
      findFiles: async (pattern, exclude, max) => {
        host.sourceSearches.push(pattern);
        return host.sourceFiles.slice(0, max);
      },
      asRelativePath: file => path.relative(workspaceFolder(file).uri.fsPath, file.fsPath),
      createFileSystemWatcher: editor.createFileSystemWatcher,
      registerTextDocumentContentProvider: (_, value) => { host.provider = value; return disposable(); },
      openTextDocument: async target => {
        if (target.path.endsWith('.compact')) {
          const open = host.openDocuments.find(doc => doc.uri.toString() === target.toString());
          if (open) return open;
          const text = await readFile(target.fsPath, 'utf8');
          return {uri: target, getText: () => text};
        }
        host.documents.push({uri: target, content: host.provider.provideTextDocumentContent(target)});
        return target;
      },
    },
    window: {
      withProgress: async (_, run) => run({}, {onCancellationRequested: disposable}),
      registerWebviewPanelSerializer: (_, value) => { host.serializer = value; return disposable(); },
      createTreeView: (_, options) => { host.tree = options.treeDataProvider; return disposable(); },
      showSaveDialog: (...args) => host.saveDialog(...args),
      showQuickPick: (...args) => host.quickPick(...args),
      showTextDocument: async (doc, options) => { host.shown = {uri: doc.uri ?? doc, options}; },
      setStatusBarMessage: message => { host.status = message; return disposable(); },
      showOpenDialog: async () => undefined,
      showInformationMessage: message => { host.infos.push(message); },
      showErrorMessage: message => { host.errors.push(message); },
      createWebviewPanel: panel,
    },
    commands: {
      registerCommand: (name, command) => { host.commands.set(name, command); return disposable(); },
      executeCommand: async (name, ...args) => {
        if (name === 'setContext') { host.contexts.set(args[0], args[1]); return; }
        return host.commands.get(name)?.(...args);
      },
    },
  };
  const original = Module._load;
  Module._load = function (id, ...args) { return id === 'vscode' ? mock : original.call(this, id, ...args); };
  // Each host loads the extension afresh, so its `vscode` is this host's mock and not an earlier one.
  const entry = require.resolve('../../extension/extension.cjs');
  delete require.cache[entry];
  const extension = require(entry);

  Object.assign(host, {
    mock, uri, panel,
    execute: mock.commands.executeCommand,
    example: name => uri(path.join(process.cwd(), 'public/examples', name)),
    async activate() {
      Object.assign(host, {documents: [], posted: [], infos: [], errors: [], receive: undefined, shown: undefined, sourceSearches: []});
      host.contexts.clear();
      await extension.activate({
        extensionUri: uri(process.cwd()),
        workspaceState: {get: key => host.state.get(key), update: async (key, value) => host.state.set(key, value)},
        subscriptions: [],
      });
    },
    hold(file) {
      let release;
      const promise = new Promise(resolve => { release = resolve; });
      host.gates.set(file.fsPath, {promise});
      return () => { host.gates.delete(file.fsPath); release(); };
    },
    root: () => host.tree.getChildren(),
    child: (node, label) => host.tree.getChildren(node).find(row => String(row.label).startsWith(label)),
    lastLoad: () => host.posted.findLast(message => message.type === 'load'),
    restore() { Module._load = original; },
  });
  return host;
}
