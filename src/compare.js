export const maxAlignmentCells = 2_000_000;

// Object field order and formatting are incidental to the parsed instruction.
// Array order and identifier spelling are preserved.

// The manual form: sorted keys at every level. It is the definition, and the fallback for integer-like keys.
function canonicalText(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    let text = '[';
    for (let index = 0; index < value.length; index++) text += (index ? ',' : '') + (canonicalText(value[index]) ?? '');
    return text + ']';
  }
  const keys = Object.keys(value).sort();
  let text = '{';
  for (let index = 0; index < keys.length; index++) {
    text += (index ? ',' : '') + JSON.stringify(keys[index]) + ':' + canonicalText(value[keys[index]]);
  }
  return text + '}';
}

// Engines enumerate integer-like keys first in numeric order, whatever the insertion order.
const integerKey = /^(?:0|[1-9]\d{0,9})$/;
const unordered = Symbol('unordered');

// A copy whose objects list their keys in sorted order, or `unordered` when the native serializer would differ.
// Null-prototype objects keep a "__proto__" key as an ordinary property.
function sortedCopy(value) {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  // undefined, functions, symbols and bigints are not JSON; the manual form keeps their historical rendering.
  if (typeof value !== 'object') return unordered;
  if (Array.isArray(value)) {
    const copy = new Array(value.length);
    for (let index = 0; index < value.length; index++) {
      const item = sortedCopy(value[index]);
      if (item === unordered) return unordered;
      copy[index] = item;
    }
    return copy;
  }
  const keys = Object.keys(value).sort();
  const copy = Object.create(null);
  for (const key of keys) {
    if (integerKey.test(key) && Number(key) < 2 ** 32 - 1) return unordered;
    const item = sortedCopy(value[key]);
    if (item === unordered) return unordered;
    copy[key] = item;
  }
  return copy;
}

/** JSON text with object keys sorted at every level. The native serializer does the work when key order allows it. */
export function canonicalJson(value) {
  if (value === undefined) return undefined;
  const copy = sortedCopy(value);
  return copy === unordered ? canonicalText(value) : JSON.stringify(copy);
}

// Exact longest common subsequence of a[i0..i1) and b[j0..j1). Deletions win ties.
function lcs(a, b, i0, i1, j0, j1, matches, changes) {
  const rows = i1 - i0, columns = j1 - j0, width = columns + 1;
  const lengths = new Uint32Array((rows + 1) * width);
  for (let i = rows - 1; i >= 0; i--) {
    for (let j = columns - 1; j >= 0; j--) {
      lengths[i * width + j] = a[i0 + i] === b[j0 + j] ? 1 + lengths[(i + 1) * width + j + 1]
        : Math.max(lengths[(i + 1) * width + j], lengths[i * width + j + 1]);
    }
  }
  let i = 0, j = 0;
  while (i < rows || j < columns) {
    if (i < rows && j < columns && a[i0 + i] === b[j0 + j]) {
      matches.push({beforeIndex: i0 + i++, afterIndex: j0 + j++});
    } else if (i === rows || (j < columns && lengths[i * width + j + 1] > lengths[(i + 1) * width + j])) {
      changes.push({beforeIndex: null, afterIndex: j0 + j++});
    } else {
      changes.push({beforeIndex: i0 + i++, afterIndex: null});
    }
  }
}

function positional(a, b, i0, i1, j0, j1, matches, changes) {
  for (let k = 0; k < Math.max(i1 - i0, j1 - j0); k++) {
    const pair = {beforeIndex: i0 + k < i1 ? i0 + k : null, afterIndex: j0 + k < j1 ? j0 + k : null};
    (pair.beforeIndex !== null && pair.afterIndex !== null && a[pair.beforeIndex] === b[pair.afterIndex]
      ? matches : changes).push(pair);
  }
}

// Instructions that occur exactly once on each side, reduced to the longest run whose positions increase
// on both sides (the anchors of patience diff).
function uniqueAnchors(a, b, i0, i1, j0, j1) {
  const positions = (values, from, to) => {
    const seen = new Map();
    for (let index = from; index < to; index++) seen.set(values[index], seen.has(values[index]) ? -1 : index);
    return seen;
  };
  const before = positions(a, i0, i1), after = positions(b, j0, j1);
  const pairs = [];
  for (let i = i0; i < i1; i++) {
    const j = after.get(a[i]);
    if (before.get(a[i]) === i && j !== undefined && j >= 0) pairs.push([i, j]);
  }
  const tails = [], previous = new Array(pairs.length);
  for (let k = 0; k < pairs.length; k++) {
    let low = 0, high = tails.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (pairs[tails[mid]][1] < pairs[k][1]) low = mid + 1; else high = mid;
    }
    previous[k] = low ? tails[low - 1] : -1;
    tails[low] = k;
  }
  const anchors = [];
  for (let k = tails.length ? tails[tails.length - 1] : -1; k >= 0; k = previous[k]) anchors.push(pairs[k]);
  return anchors.reverse();
}

/**
 * Aligns two instruction lists in order. The common prefix and suffix match first. If the rest fits the
 * cell budget it gets an exact longest common subsequence. Otherwise it is split on instructions that
 * occur once on each side, and each section between those anchors is aligned exactly when it fits.
 * A section that still exceeds the budget is compared by position, and the result is marked approximate.
 */
export function compareInstructions(before, after, maxCells = maxAlignmentCells) {
  const identities = new Map();
  const identify = instruction => {
    const key = canonicalJson(instruction);
    if (!identities.has(key)) identities.set(key, identities.size);
    return identities.get(key);
  };
  const a = before.map(identify), b = after.map(identify);
  const matches = [], changes = [], suffix = [];
  let start = 0, endA = a.length, endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) {
    matches.push({beforeIndex: start, afterIndex: start});
    start++;
  }
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) suffix.push({beforeIndex: --endA, afterIndex: --endB});

  const fits = (i0, i1, j0, j1) => (i1 - i0 + 1) * (j1 - j0 + 1) <= maxCells;
  let anchors = 0, exact = 0, approximate = 0;
  // Sections are visited left to right, so matches and changes stay in artifact order.
  const section = (i0, i1, j0, j1) => {
    if (i0 === i1 && j0 === j1) return;
    if (fits(i0, i1, j0, j1)) { lcs(a, b, i0, i1, j0, j1, matches, changes); exact++; }
    else { positional(a, b, i0, i1, j0, j1, matches, changes); approximate++; }
  };
  if (fits(start, endA, start, endB)) section(start, endA, start, endB);
  else {
    let i = start, j = start;
    for (const [anchorA, anchorB] of uniqueAnchors(a, b, start, endA, start, endB)) {
      section(i, anchorA, j, anchorB);
      matches.push({beforeIndex: anchorA, afterIndex: anchorB});
      anchors++;
      i = anchorA + 1;
      j = anchorB + 1;
    }
    section(i, endA, j, endB);
  }
  matches.push(...suffix.reverse());
  const fallback = approximate > 0;
  const method = fallback && !anchors && !exact ? 'positional' : anchors ? 'anchored' : 'sequence';
  return {method, fallback, approximate: fallback, maxCells, matches, changes,
    sections: {anchors, exact, positional: approximate}};
}
