// Bounded breadth-first trace over dependency edges: a port of traceFrom in src/trace.js.
// Each node appears once, at its shortest distance from the start.
use crate::decode::{Decoded, Node};
use crate::fx::{FxMap, FxSet};

pub struct Trace<'a> {
    pub backward: bool,
    pub depth: usize,
    pub nodes: Vec<(Node<'a>, usize)>,
    pub edges: Vec<usize>,
    pub truncated: bool,
    pub beyond_depth: usize,
}

pub fn trace<'a>(d: &Decoded<'a>, start: usize, backward: bool, depth: usize, limit: usize) -> Trace<'a> {
    let mut links: FxMap<Node, Vec<usize>> = FxMap::default();
    for (i, edge) in d.edges.iter().enumerate() {
        let from = if backward { Node::Instr(edge.target) } else { edge.source };
        links.entry(from).or_default().push(i);
    }
    let root = Node::Instr(start);
    let mut nodes = vec![(root, 0)];
    let mut seen: FxSet<Node> = FxSet::default();
    seen.insert(root);
    let mut visited = Vec::new();
    let mut beyond: FxSet<Node> = FxSet::default();
    let mut frontier = vec![root];
    let mut truncated = false;
    let mut level = 1;
    while !frontier.is_empty() {
        let mut next = Vec::new();
        for id in &frontier {
            for &e in links.get(id).map_or(&[][..], Vec::as_slice) {
                let edge = &d.edges[e];
                let other = if backward { edge.source } else { Node::Instr(edge.target) };
                if level > depth {
                    if !seen.contains(&other) {
                        beyond.insert(other);
                    }
                    continue;
                }
                if !seen.contains(&other) {
                    if nodes.len() >= limit {
                        truncated = true;
                        continue;
                    }
                    seen.insert(other);
                    nodes.push((other, level));
                    next.push(other);
                }
                visited.push(e);
            }
        }
        if level > depth {
            break;
        }
        frontier = next;
        level += 1;
    }
    Trace { backward, depth, nodes, edges: visited, truncated, beyond_depth: beyond.len() }
}
