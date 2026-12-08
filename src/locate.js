// Finds where each instruction and input sits in the artifact text, so editors can point at it.
// It scans the same text JSON.parse accepted, so it only tracks strings, nesting and the two arrays.
// The scan uses character codes and indexOf because large circuits are tens of megabytes of text.

/** @typedef {{line: number, character: number}} Position */
/** @typedef {{start: Position, end: Position}} Span */

const QUOTE = 34, BACKSLASH = 92, COLON = 58, COMMA = 44, OPEN_BRACE = 123, CLOSE_BRACE = 125;
const OPEN_BRACKET = 91, CLOSE_BRACKET = 93, NEWLINE = 10, RETURN = 13, MINUS = 45;
// The first characters of true, false, null and numbers.
const startsLiteral = code => code === 116 || code === 102 || code === 110 || code === MINUS || (code >= 48 && code <= 57);
const endsLiteral = code => code === COMMA || code === CLOSE_BRACKET || code === 32 || code === 9 || code === NEWLINE ||
  code === RETURN || code === 11 || code === 12 || code === 0xa0 || code === 0xfeff || code === 0x2028 || code === 0x2029;

function lineStartsOf(text) {
  const starts = [0];
  if (!text.includes('\r')) {
    for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) starts.push(at + 1);
    return starts;
  }
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === NEWLINE || (code === RETURN && text.charCodeAt(i + 1) !== NEWLINE)) starts.push(i + 1);
  }
  return starts;
}

/** Index of the quote that closes the string opened at `open`, or text.length when unterminated. */
function closingQuote(text, open) {
  let at = open + 1;
  for (;;) {
    const quote = text.indexOf('"', at);
    if (quote === -1) return text.length;
    let slashes = 0;
    while (text.charCodeAt(quote - 1 - slashes) === BACKSLASH) slashes++;
    if (slashes % 2 === 0) return quote;
    at = quote + 1;
  }
}

/** Maps an offset in `text` to its zero-based line and UTF-16 character. */
export function positionsOf(text) {
  const lineStarts = lineStartsOf(text);
  return offset => {
    let low = 0, high = lineStarts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (lineStarts[middle] <= offset) low = middle; else high = middle - 1;
    }
    return {line: low, character: offset - lineStarts[low]};
  };
}

/** @returns {{instructions: Span[], inputs: Span[]}} */
export function locate(text) {
  const position = positionsOf(text);
  /** @type {{instructions: Span[], inputs: Span[]}} */
  const result = {instructions: [], inputs: []};
  // stack frames: {target?: Span[], elementStart?: number}
  const stack = [];
  let stringStart = 0, stringEnd = 0, pendingKey = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const parent = stack[stack.length - 1];
    if (code === QUOTE) {
      const j = closingQuote(text, i);
      if (parent?.target) parent.target.push({start: position(i), end: position(j + 1)});
      stringStart = i + 1; stringEnd = j;
      i = j;
      continue;
    }
    if (code === COLON) {
      // Only top-level keys select the instructions and inputs arrays, so only they are copied.
      if (stack.length === 1) {
        const key = text.slice(stringStart, stringEnd);
        pendingKey = key.includes('\\') ? JSON.parse('"' + key + '"') : key;
      }
      continue;
    }
    if (parent?.target && startsLiteral(code)) {
      const start = i;
      while (i + 1 < text.length && !endsLiteral(text.charCodeAt(i + 1))) i++;
      parent.target.push({start: position(start), end: position(i + 1)});
      continue;
    }
    if (code === OPEN_BRACE || code === OPEN_BRACKET) {
      if (parent?.target && parent.elementStart === undefined) parent.elementStart = i;
      const target = stack.length === 1 && code === OPEN_BRACKET && (pendingKey === 'instructions' || pendingKey === 'inputs')
        ? result[pendingKey] : undefined;
      if (target) target.length = 0; // JSON.parse keeps the last occurrence of a repeated key.
      stack.push({target});
      pendingKey = '';
      continue;
    }
    if (code === CLOSE_BRACE || code === CLOSE_BRACKET) {
      stack.pop();
      const owner = stack[stack.length - 1];
      if (owner?.target && owner.elementStart !== undefined) {
        owner.target.push({start: position(owner.elementStart), end: position(i + 1)});
        owner.elementStart = undefined;
      }
    }
  }
  return result;
}
