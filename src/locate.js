// Finds where each instruction and input sits in the artifact text, so editors can point at it.
// It scans the same text JSON.parse accepted, so it only tracks strings, nesting and the two arrays.

/** @typedef {{line: number, character: number}} Position */
/** @typedef {{start: Position, end: Position}} Span */

/** @returns {{instructions: Span[], inputs: Span[]}} */
export function locate(text) {
  const lineStarts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n' || (text[i] === '\r' && text[i + 1] !== '\n')) lineStarts.push(i + 1);
  }
  const position = offset => {
    let low = 0, high = lineStarts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (lineStarts[middle] <= offset) low = middle; else high = middle - 1;
    }
    return {line: low, character: offset - lineStarts[low]};
  };
  /** @type {{instructions: Span[], inputs: Span[]}} */
  const result = {instructions: [], inputs: []};
  // stack frames: {kind: 'object'|'array', key?: string, target?: Span[], elementStart?: number}
  const stack = [];
  let lastString = '', pendingKey = '';
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    const parent = stack[stack.length - 1];
    if (char === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      if (parent?.target) parent.target.push({start: position(i), end: position(j + 1)});
      lastString = text.slice(i + 1, j);
      i = j;
      continue;
    }
    if (char === ':') {
      pendingKey = stack.length === 1 && lastString.includes('\\') ? JSON.parse('"' + lastString + '"') : lastString;
      continue;
    }
    if (parent?.target && /[tfn0-9-]/.test(char)) {
      const start = i;
      while (i + 1 < text.length && !/[\s,\]]/.test(text[i + 1])) i++;
      parent.target.push({start: position(start), end: position(i + 1)});
      continue;
    }
    const startsValue = char === '{' || char === '[';
    if (startsValue) {
      if (parent?.target && parent.elementStart === undefined) parent.elementStart = i;
      const target = stack.length === 1 && char === '[' && (pendingKey === 'instructions' || pendingKey === 'inputs')
        ? result[pendingKey] : undefined;
      if (target) target.length = 0; // JSON.parse keeps the last occurrence of a repeated key.
      stack.push({kind: char === '{' ? 'object' : 'array', target});
      pendingKey = '';
      continue;
    }
    if (char === '}' || char === ']') {
      stack.pop();
      const owner = stack[stack.length - 1];
      if (owner?.target && owner.elementStart !== undefined) {
        owner.target.push({start: position(owner.elementStart), end: position(i + 1)});
        owner.elementStart = undefined;
      }
      continue;
    }
  }
  return result;
}
