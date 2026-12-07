const {parentPort, workerData} = require('node:worker_threads');
const {webcrypto} = require('node:crypto');
const {version} = require('../package.json');

async function run() {
  try {
    const {analysisJson, analyzeArtifact, compareArtifacts, comparisonMarkdown} = await import('../src/analysis.js');
    const {format, bytes, name, maxBytes, maxInstructions, baseline, candidate} = workerData;
    if (format === 'json') {
      parentPort.postMessage({content: analysisJson(baseline, candidate, workerData.comparison)});
      return;
    }

    let analysis = await analyzeArtifact(bytes, name, version, {maxBytes, maxInstructions}, webcrypto);
    if (workerData.config) {
      const {applyConfig} = await import('../src/config.js');
      analysis = applyConfig(analysis, workerData.config);
    }
    if (workerData.configError) analysis.lint.configError = workerData.configError;
    if (workerData.provingSize) analysis.provingSize = workerData.provingSize;
    const comparison = baseline ? compareArtifacts(baseline, analysis) : undefined;
    const markdown = comparison ? comparisonMarkdown(baseline, analysis, comparison) : undefined;
    parentPort.postMessage({analysis, comparison, markdown});
  } catch (error) {
    parentPort.postMessage({error: error.message});
  }
}
run();
