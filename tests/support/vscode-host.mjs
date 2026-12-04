// A minimal in-process VS Code host for extension tests. Each test file runs in its own process,
// so the extension module captures this mock once and every activate() call starts a fresh session.
import {createRequire} from 'node:module';
import {readFile, stat} from 'node:fs/promises';
import path from 'node:path';
import {editorApis} from './vscode-extras.mjs';

const require = createRequire(import.meta.url);
const Module = require('node:module');

export function createHost() {
  const host = {
    commands: new Map(), contexts: new Map(), documents: [], posted: [], infos: [], errors: [],
    state: new Map(), exported: new Map(), gates: new Map(),
    receive: undefined, tree: undefined, serializer: undefined, provider: undefined,
    folders: [], autoReload: true,
    saveDialog: async () => undefined, quickPick: async items => items[0],
  };
  class EventEmitter { event = () => {}; fire() {} dispose() {} }
  class TreeItem { constructor(label, collapsibleState) { this.label = label; this.collapsibleState = collapsibleState; } }
  const uri = file => ({scheme: 'file', path: file, fsPath: file, toString: () => file});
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
    Uri: {joinPath: (base, ...parts) => uri(path.join(base.fsPath, ...parts)), parse: uri},
    workspace: {
      getConfiguration: () => ({get: key => key === 'autoReload' ? host.autoReload : 4 * 1024 * 1024}),
      getWorkspaceFolder: file => host.folders.find(folder => file.fsPath === folder.uri.fsPath ||
        file.fsPath.startsWith(folder.uri.fsPath + path.sep)),
      onDidChangeWorkspaceFolders: callback => { host.foldersChanged = callback; return disposable(); },
      onDidChangeConfiguration: callback => { host.configChanged = callback; return disposable(); },
      fs: {
        stat: async file => stat(file.fsPath),
        readFile: gated,
        writeFile: async (file, bytes) => host.exported.set(file.path, bytes.toString('utf8')),
      },
      workspaceFolders: undefined,
      createFileSystemWatcher: editor.createFileSystemWatcher,
      registerTextDocumentContentProvider: (_, value) => { host.provider = value; return disposable(); },
      openTextDocument: async target => {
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
      showTextDocument: async () => {},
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
  const extension = require('../../extension/extension.cjs');

  Object.assign(host, {
    mock, uri, panel,
    execute: mock.commands.executeCommand,
    example: name => uri(path.join(process.cwd(), 'public/examples', name)),
    async activate() {
      Object.assign(host, {documents: [], posted: [], infos: [], errors: [], receive: undefined});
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
