// The extension's state as immutable values. Each event returns the next state, and the views are drawn from it.

const initialState = Object.freeze({baseline: undefined, candidate: undefined, generation: 0, notice: '', lastError: ''});

function update(state, event) {
  switch (event.type) {
    case 'loadStarted':
      return {...state, lastError: ''};
    case 'loadFailed':
      return {...state, lastError: event.message};
    case 'baselineLoaded':
      return {...state, baseline: event.baseline, candidate: undefined,
        notice: state.candidate ? `Comparison cleared because the baseline was ${event.reload ? 'reloaded' : 'replaced'}.` : ''};
    case 'candidateLoaded': {
      const generation = state.generation + 1;
      return {...state, candidate: {...event.candidate, generation}, generation, notice: ''};
    }
    case 'candidateCleared':
      return {...state, candidate: undefined, notice: ''};
    case 'notice':
      return {...state, notice: event.notice};
    default:
      throw Error(`Unknown event ${event.type}.`);
  }
}

const analysisFor = (state, side) => side === 'candidate' ? state.candidate?.analysis : state.baseline;
const partialSet = analysis => new Set(analysis.diagnostics.map(diagnostic => diagnostic.instructionIndex).filter(Number.isInteger));
const shortHash = analysis => analysis.artifact.sha256.slice(0, 8);

function changeInfo(comparison, side) {
  const info = new Map();
  for (const {beforeIndex, afterIndex} of comparison?.changes ?? []) {
    if (side === 'baseline' && beforeIndex !== null) {
      info.set(beforeIndex, afterIndex === null ? {change: 'removed'} : {change: 'changed', counterpart: afterIndex});
    }
    if (side === 'candidate' && afterIndex !== null) {
      info.set(afterIndex, beforeIndex === null ? {change: 'added'} : {change: 'changed', counterpart: beforeIndex});
    }
  }
  return info;
}

function describeChange({beforeIndex, afterIndex}, baseline, candidate) {
  if (beforeIndex === null) {
    return {label: `+ #${afterIndex} ${candidate.instructions[afterIndex].opcode}`, description: 'added in candidate',
      target: {side: 'candidate', index: afterIndex}};
  }
  const before = baseline.instructions[beforeIndex].opcode;
  if (afterIndex === null) {
    return {label: `− #${beforeIndex} ${before}`, description: 'removed from baseline', target: {side: 'baseline', index: beforeIndex}};
  }
  return {label: `~ #${beforeIndex} ${before} → #${afterIndex} ${candidate.instructions[afterIndex].opcode}`,
    description: 'differs at this position', target: {side: 'baseline', index: beforeIndex}, positional: true};
}

module.exports = {initialState, update, analysisFor, partialSet, shortHash, changeInfo, describeChange};
