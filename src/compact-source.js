// Compact 0.36.1 drops source positions when it serializes ZKIR.
// Index identifiers in one exported circuit and keep the reason for each approximate match.
const tokens = /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*(?:"|$)|[$_\p{ID_Start}][$_\p{ID_Continue}]*|[()[\]{}:,;=]/gu;
const identifier = /^[$_\p{ID_Start}][$_\p{ID_Continue}]*$/u;

export function indexCompactSource(text, circuitName) {
  const words = [];
  for (const match of text.matchAll(tokens)) {
    if (!['/', '"'].includes(match[0][0])) words.push({value: match[0], start: match.index});
  }
  const witnesses = new Set(), candidates = [], listedExports = new Set();
  const scopes = [0];
  for (let i = 0; i < words.length; i++) {
    const value = words[i].value, name = words[i + 1];
    const scope = scopes.at(-1);
    if (value === 'export' && name?.value === '{') {
      for (let j = i + 2; j < words.length && words[j].value !== '}'; j++) {
        if (words[j].value === circuitName && [',', '}'].includes(words[j + 1]?.value)) listedExports.add(scope);
      }
    }
    if (value === 'witness' && name) witnesses.add(name.value);
    if (value === 'circuit' && name?.value === circuitName) {
      const exported = words[i - 1]?.value === 'export' || (words[i - 1]?.value === 'pure' && words[i - 2]?.value === 'export');
      candidates.push({declaration: i + 1, scope, exported});
    }
    if (value === '{') scopes.push(i + 1);
    else if (value === '}') scopes.pop();
  }
  const declarations = candidates.filter(c => c.exported || listedExports.has(c.scope));
  if (declarations.length !== 1) return null;
  const {declaration} = declarations[0];
  const body = words.findIndex((token, i) => i > declaration && ['{', ';'].includes(token.value));
  if (body === -1 || words[body].value === ';') return null;

  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n' || (text[i] === '\r' && text[i + 1] !== '\n')) starts.push(i + 1);
  }
  function location(token, rank, detail) {
    let low = 0, high = starts.length - 1;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (starts[mid] <= token.start) low = mid;
      else high = mid - 1;
    }
    const character = token.start - starts[low];
    return {line: low, character, endCharacter: character + token.value.length, rank, detail};
  }
  const params = new Map(), bindings = new Map(), calls = [];
  let depth = 0;
  for (let i = declaration + 1; i < body; i++) {
    const word = words[i];
    if (word.value === '(') depth++;
    else if (word.value === ')') depth--;
    else if (depth === 1 && words[i + 1]?.value === ':' && identifier.test(word.value)) params.set(word.value, word);
  }
  depth = 1;
  for (let i = body + 1; i < words.length && depth; i++) {
    const word = words[i];
    if (word.value === '{') depth++;
    else if (word.value === '}') depth--;
    else if (['const', 'let'].includes(words[i - 1].value) && identifier.test(word.value)) {
      // A name reused in a nested scope cannot be attributed to one binding.
      bindings.set(word.value, bindings.has(word.value) ? null : word);
    }
    if (witnesses.has(word.value) && words[i + 1]?.value === '(') calls.push(word);
  }
  if (depth !== 0) return null;
  const fallback = location(words[declaration], 1, 'Exported circuit declaration');
  return (identifiers = [], {witness = false} = {}) => {
    for (const id of identifiers) {
      const name = typeof id === 'string' && /^%([$_\p{ID_Start}][$_\p{ID_Continue}]*)(?:\.\d+)?$/u.exec(id)?.[1];
      if (!name || name.startsWith('__compact') || (witness && name === 't')) continue;
      if (params.has(name)) return location(params.get(name), 4, `Matched parameter ${name}`);
      const binding = bindings.get(name);
      if (binding) return location(binding, 3, `Matched local binding ${name}`);
    }
    if (witness && calls.length === 1) return location(calls[0], 2, `Single witness call ${calls[0].value} in this circuit`);
    return fallback;
  };
}
