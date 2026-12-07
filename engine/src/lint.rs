// Structural lint: a port of lintAnalysis in src/lint.js. Values that never reach a constraint, assertion,
// impact or output are review candidates, not proven bugs.
use crate::decode::{Decoded, Inputs, Node};
use crate::json::Value;
use crate::fx::{FxMap, FxSet};

pub struct Finding<'a> {
    pub code: &'static str,
    pub warning: bool,
    pub instruction: Option<usize>,
    pub input: Option<InputName<'a>>,
    pub consumers: usize,
    pub message: Vec<u8>,
}

#[derive(Clone, Copy)]
pub enum InputName<'a> {
    Named(&'a [u8]),
    Position(usize),
}

pub struct Lint<'a> {
    pub complete: bool,
    pub sinks: usize,
    pub findings: Vec<Finding<'a>>,
}

const SINKS: &str = "a constraint, assertion, impact or output";

pub fn lint<'a>(d: &Decoded<'a>) -> Lint<'a> {
    if !d.complete() {
        return Lint { complete: false, sinks: 0, findings: Vec::new() };
    }
    // Instruction nodes are counted in arrays; input nodes, which are few, in maps.
    let n = d.instructions.len();
    let mut instruction_consumers = vec![0usize; n];
    let mut input_consumers: FxMap<Node, usize> = FxMap::default();
    let mut first = vec![0usize; n + 1];
    for edge in &d.edges {
        first[edge.target + 1] += 1;
        match edge.source {
            Node::Instr(i) => instruction_consumers[i] += 1,
            other => *input_consumers.entry(other).or_default() += 1,
        }
    }
    for i in 0..n {
        first[i + 1] += first[i];
    }
    let mut fill = first.clone();
    let mut sources = vec![Node::Instr(0); d.edges.len()];
    for edge in &d.edges {
        sources[fill[edge.target]] = edge.source;
        fill[edge.target] += 1;
    }
    let consumers = |id: &Node| match id {
        Node::Instr(i) => instruction_consumers[*i],
        other => input_consumers.get(other).copied().unwrap_or(0),
    };
    let sink = |i: usize| d.instructions[i].decoded && d.instructions[i].definitions.is_empty();
    let sinks: Vec<usize> = (0..n).filter(|&i| sink(i)).collect();
    // Walk backwards from every sink, marking every producer reachable in the decoded graph.
    let mut anchored = vec![false; n];
    let mut anchored_inputs: FxSet<Node> = FxSet::default();
    let mut queue: Vec<usize> = sinks.clone();
    for &i in &sinks {
        anchored[i] = true;
    }
    while let Some(target) = queue.pop() {
        for &source in &sources[first[target]..first[target + 1]] {
            match source {
                Node::Instr(i) if !anchored[i] => {
                    anchored[i] = true;
                    queue.push(i);
                }
                Node::Instr(_) => {}
                other => {
                    anchored_inputs.insert(other);
                }
            }
        }
    }

    let mut findings = Vec::new();
    let positions: Vec<(Node, InputName, Vec<u8>)> = match d.inputs {
        Inputs::Count(n) => (0..n).map(|i| (Node::InputIndex(i), InputName::Position(i), format!("Input {i}").into_bytes())).collect(),
        Inputs::Typed(items) => items.iter().filter_map(|input| match input.get(b"name") {
            Some(Value::Str(name)) if input.is_record() => Some((Node::Input(name), InputName::Named(name), [&b"Input "[..], name].concat())),
            _ => None,
        }).collect(),
    };
    for (id, name, label) in positions {
        let count = consumers(&id);
        if count == 0 {
            findings.push(Finding { code: "unused_input", warning: true, instruction: None, input: Some(name), consumers: 0,
                message: [&label[..], b" is never read. Check whether the circuit should use it."].concat() });
        } else if !anchored_inputs.contains(&id) {
            findings.push(Finding { code: "unconstrained_input", warning: true, instruction: None, input: Some(name), consumers: count,
                message: [&label[..], format!(" is read, but nothing it feeds reaches {SINKS}. Constrain it or remove it.").as_bytes()].concat() });
        }
    }
    for row in &d.instructions {
        if sink(row.index) || anchored[row.index] {
            continue;
        }
        let count = instruction_consumers[row.index];
        let index = row.index;
        if row.opcode == b"private_input" {
            findings.push(Finding { code: "unconstrained_witness", warning: true, instruction: Some(index), input: None, consumers: count,
                message: format!("Private input #{index} never reaches {SINKS}. Constrain it or remove it.").into_bytes() });
        } else if count > 0 {
            let plural = if count == 1 { "" } else { "s" };
            findings.push(Finding { code: "no_effect", warning: false, instruction: Some(index), input: None, consumers: count,
                message: [format!("#{index} ").as_bytes(), row.opcode, format!(" feeds {count} instruction{plural}, but none of them reach {SINKS}.").as_bytes()].concat() });
        } else {
            findings.push(Finding { code: "unused_result", warning: false, instruction: Some(index), input: None, consumers: 0,
                message: [format!("The result of #{index} ").as_bytes(), row.opcode, b" is never read."].concat() });
        }
    }
    Lint { complete: true, sinks: sinks.len(), findings }
}
