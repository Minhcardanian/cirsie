// Bounded breadth-first trace over dependency edges, shared by the CLI and the agent server.
// Each node appears once, at its shortest distance from the start.

const indexed = new WeakMap();

/**
 * The edges into and out of each node id, cached per edges array.
 * @template {{source: string, target: string}} E @param {E[]} edges @returns {{incoming: Map<string, E[]>, outgoing: Map<string, E[]>}}
 */
export function connections(edges) {
  if (indexed.has(edges)) return indexed.get(edges);
  const incoming = new Map(), outgoing = new Map();
  for (const edge of edges) {
    for (const [links, id] of [[incoming, edge.target], [outgoing, edge.source]]) (links.get(id) ?? links.set(id, []).get(id)).push(edge);
  }
  indexed.set(edges, {incoming, outgoing});
  return {incoming, outgoing};
}

/**
 * @param {{instructions: any[], edges: {source: string, target: string, label: string, field: string}[]}} analysis
 * @param {number} start instruction index
 * @param {{direction?: 'backward'|'forward', depth?: number, limit?: number}} options
 */
export function trace(analysis, start, options = {}) {
  const {instructions} = analysis;
  if (!Number.isInteger(start) || start < 0 || start >= instructions.length) {
    throw new RangeError(`Instruction ${start} does not exist. The artifact has ${instructions.length} instructions.`);
  }
  return traceFrom(analysis, start, options);
}

/** Trace a structural lint finding, including a named input with no reader. */
export function traceFinding(analysis, finding, limit = 80) {
  const root = finding.input === undefined ? finding.instructionIndex : 'input:' + finding.input;
  return traceFrom(analysis, root, {direction: 'forward', depth: limit, limit});
}

function traceFrom({instructions, edges}, start, {direction = 'backward', depth = 2, limit = 200} = {}) {
  const backward = direction === 'backward';
  const {incoming, outgoing} = connections(edges);
  const links = backward ? incoming : outgoing;
  const describe = id => id.startsWith('input:') ? {id, input: id.slice(6)}
    : {id, index: Number(id), opcode: instructions[Number(id)].opcode};
  const root = String(start);
  const nodes = new Map([[root, {...describe(root), depth: 0}]]);
  const visited = [];
  const beyond = new Set();
  let frontier = [root], truncated = false;
  for (let level = 1; frontier.length; level++) {
    const next = [];
    for (const id of frontier) {
      for (const edge of links.get(id) ?? []) {
        const other = backward ? edge.source : edge.target;
        if (level > depth) { if (!nodes.has(other)) beyond.add(other); continue; }
        if (!nodes.has(other)) {
          if (nodes.size >= limit) { truncated = true; continue; }
          nodes.set(other, {...describe(other), depth: level});
          next.push(other);
        }
        visited.push({source: edge.source, target: edge.target, label: edge.label, field: edge.field});
      }
    }
    if (level > depth) break;
    frontier = next;
  }
  return {start, direction: backward ? 'backward' : 'forward', depth, nodes: [...nodes.values()],
    edges: visited, truncated, beyondDepth: beyond.size};
}
