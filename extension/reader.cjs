// Reads an artifact and what sits beside it (the project's .cirsie.json and the verifier key) through
// vscode.workspace.fs, then analyzes it in a worker thread so the editor stays responsive.
const path = require('node:path');
const {Worker} = require('node:worker_threads');
const settings = require('../package.json').contributes.configuration.properties;

const byteSetting = settings['zkirExplorer.maxArtifactBytes'], instructionSetting = settings['zkirExplorer.maxInstructions'];
const missing = error => error.code === 'FileNotFound' || error.code === 'ENOENT';

function runWorker(input, token) {
  if (token?.isCancellationRequested) return Promise.resolve(undefined);
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'analyze.cjs'), {workerData: input});
    const cancellation = token?.onCancellationRequested(() => { resolve(undefined); void worker.terminate(); });
    worker.once('message', result => result.error ? reject(Error(result.error)) : resolve(result));
    worker.once('error', reject);
    worker.once('exit', code => {
      cancellation?.dispose();
      if (code !== 0) reject(Error(`Analysis worker exited with code ${code}.`));
    });
  });
}

function limitsFrom(configuration) {
  const clamp = (value, setting) => Number.isInteger(value) ? Math.max(setting.minimum, Math.min(value, setting.maximum)) : setting.default;
  return {maxBytes: clamp(configuration.get('maxArtifactBytes'), byteSetting),
    maxInstructions: clamp(configuration.get('maxInstructions'), instructionSetting)};
}

// The fields compareArtifacts and comparisonMarkdown read from the baseline, so the worker gets no more than it needs.
const comparable = ({data, artifact, summary, decoder, diagnostics, lint, provingSize}) =>
  ({data: {instructions: data.instructions}, artifact, summary, decoder, diagnostics, lint, provingSize});

function createReader(vscode, {configUri, isExample, core}) {
  const {parseConfigBytes, maxConfigBytes, maxKeyBytes, provingSizeFrom, proverKeyName, verifierKeyName} = core;
  const fs = vscode.workspace.fs;

  async function configOptions(uri) {
    const target = isExample(uri) ? undefined : configUri(uri);
    if (!target) return {};
    try {
      const {size} = await fs.stat(target);
      if (size > maxConfigBytes) throw Error(`The file exceeds ${maxConfigBytes} bytes.`);
      return {config: parseConfigBytes(await fs.readFile(target))};
    } catch (error) {
      return missing(error) ? {} : {configError: `Check .cirsie.json. ${error.message || error.code}`};
    }
  }

  function verifierUri(uri) {
    const parts = uri.path.split('/');
    const keyName = parts.length < 3 ? null : verifierKeyName(parts[parts.length - 2], parts[parts.length - 1]);
    return keyName && vscode.Uri.joinPath(uri, '..', '..', 'keys', keyName);
  }

  // vscode.workspace.fs cannot read part of a file, so a key small enough to be one is read whole.
  async function readProvingSize(uri, artifactStat) {
    const keyUri = verifierUri(uri);
    if (!keyUri) return {status: 'missing'};
    const keyName = path.posix.basename(keyUri.path);
    const statOf = target => Promise.resolve(fs.stat(target)).then(info =>
      ({isFile: (info.type & vscode.FileType.File) !== 0, size: info.size, mtime: info.mtime}));
    try {
      const key = await statOf(keyUri);
      const [header, prover] = await Promise.all([key.isFile && key.size <= maxKeyBytes ? fs.readFile(keyUri) : undefined,
        statOf(vscode.Uri.joinPath(keyUri, '..', proverKeyName(keyName))).catch(() => null)]);
      return provingSizeFrom({keyName, key, header, artifactMtime: artifactStat.mtime, prover});
    } catch (error) {
      if (missing(error)) return {status: 'missing'};
      return {status: 'unreadable', reason: error.message || String(error.code), source: `keys/${keyName}`};
    }
  }

  // Resolves undefined when cancelled.
  async function analyze(uri, token, baseline) {
    const {maxBytes, maxInstructions} = limitsFrom(vscode.workspace.getConfiguration('zkirExplorer'));
    const checkSize = bytes => {
      if (bytes > maxBytes) throw Error(`File is ${bytes} bytes. The configured limit is ${maxBytes} bytes.`);
    };
    const stat = await fs.stat(uri);
    checkSize(stat.size);
    if (token.isCancellationRequested) return;
    const bytes = await fs.readFile(uri);
    checkSize(bytes.byteLength);
    return runWorker({bytes, name: path.posix.basename(uri.path), maxBytes, maxInstructions, ...await configOptions(uri),
      provingSize: await readProvingSize(uri, stat), ...(baseline ? {baseline: comparable(baseline)} : {})}, token);
  }

  const exportJson = (baseline, candidate) => runWorker({format: 'json', baseline, candidate: candidate?.analysis,
    comparison: candidate?.comparison}).then(result => result.content);

  return {analyze, exportJson, verifierUri};
}

module.exports = {createReader};
