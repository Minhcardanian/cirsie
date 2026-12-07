// Structural decoder: a port of src/parser.js that keeps its checks, messages and their order.
use crate::json::{is_integer, is_safe_integer, number_text, write_value, Value, NULL};
use crate::schema::{Schema, V2_0, V3_0, V3_0_SIGNATURE, V3_1, V3_2};
use crate::fx::FxMap;

pub const MAX_INSTRUCTION_LIMIT: u64 = 500_000;

pub struct Limits {
    pub instructions: usize,
    pub signature_items: usize,
    pub entries_per_instruction: usize,
    pub instruction_bytes: usize,
    pub edges: usize,
    pub json_values: usize,
    pub json_depth: usize,
}

impl Limits {
    /// The limits of limitsFor in src/parser.js: edge and JSON value caps scale with the instruction limit.
    pub fn new(max_instructions: usize) -> Limits {
        Limits {
            instructions: max_instructions,
            signature_items: 10_000,
            entries_per_instruction: 65_536,
            instruction_bytes: 1024 * 1024,
            edges: 60_000.max(3 * max_instructions),
            json_values: 250_000.max((25 * max_instructions + 1) / 2),
            json_depth: 40,
        }
    }
}

pub struct Failure {
    pub code: &'static str,
    pub message: Vec<u8>,
}

fn invalid(message: &str) -> Failure {
    Failure { code: "invalid_input", message: message.as_bytes().to_vec() }
}
fn exceeded(what: &str, maximum: usize) -> Failure {
    Failure { code: "limit_exceeded", message: format!("Artifact exceeds the {what} limit ({maximum}).").into_bytes() }
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub enum Node<'a> {
    Instr(usize),
    Input(&'a [u8]),
    InputIndex(usize),
}

#[derive(Clone, Copy, PartialEq)]
pub enum Kind {
    MemoryIndex,
    Identifier,
    Constant,
    Invalid,
}

impl Kind {
    pub fn name(self) -> &'static str {
        match self {
            Kind::MemoryIndex => "memory_index",
            Kind::Identifier => "identifier",
            Kind::Constant => "constant",
            Kind::Invalid => "invalid",
        }
    }
}

pub struct Operand<'a> {
    pub field: &'static str,
    pub element: Option<usize>,
    pub value: &'a Value,
    pub kind: Kind,
    pub issue: Option<&'static str>,
    pub producer: Option<Node<'a>>,
}

pub enum Definition<'a> {
    Name(&'a [u8]),
    Memory(usize),
}

pub struct Instruction<'a> {
    pub index: usize,
    pub opcode: &'a [u8],
    pub raw: &'a Value,
    pub operands: Vec<Operand<'a>>,
    pub definitions: Vec<Definition<'a>>,
    pub known: bool,
    pub decoded: bool,
    pub memory_indeterminate: bool,
}

pub struct Diagnostic {
    pub code: &'static str,
    pub index: Option<usize>,
    pub field: Option<Vec<u8>>,
    pub message: Vec<u8>,
}

/// An edge label: the identifier for named operands, or `field: [index]` for 2.0 memory operands.
pub enum Label<'a> {
    Name(&'a [u8]),
    Memory(f64),
}

pub struct Edge<'a> {
    pub source: Node<'a>,
    pub target: usize,
    pub label: Label<'a>,
    pub field: &'static str,
    pub element: Option<usize>,
}

pub enum Inputs<'a> {
    Typed(&'a [Value]),
    Count(usize),
}

pub struct Decoded<'a> {
    pub raw: &'a Value,
    pub version: String,
    pub schema: &'static Schema,
    pub has_output_signature: bool,
    pub inputs: Inputs<'a>,
    pub outputs: &'a [Value],
    pub commitment: bool,
    pub instructions: Vec<Instruction<'a>>,
    pub edges: Vec<Edge<'a>>,
    pub diagnostics: Vec<Diagnostic>,
    pub decoded_instructions: usize,
}

impl Decoded<'_> {
    pub fn complete(&self) -> bool {
        self.diagnostics.is_empty()
    }
}

#[derive(Clone, Copy)]
struct Spec {
    field: &'static str,
    optional: bool,
    list: bool,
    pair: bool,
}

fn compile_spec(spec: &'static str) -> Spec {
    // fieldName in src/parser.js: drop the first bracket group, or else a trailing "?".
    let field = match spec.find('[') {
        Some(open) => {
            let close = spec.rfind(']').unwrap();
            if close + 1 == spec.len() { &spec[..open] } else { spec }
        }
        None => spec.strip_suffix('?').unwrap_or(spec),
    };
    Spec { field, optional: spec.ends_with('?'), list: spec.contains('['), pair: spec.ends_with("[2]") }
}

fn specs(fields: &'static str) -> Vec<&'static str> {
    if fields.is_empty() { Vec::new() } else { fields.split(' ').collect() }
}

struct Plan {
    operands: Vec<Spec>,
    definitions: Vec<Spec>,
    metadata: Vec<&'static str>,
    literal: Option<Spec>,
    expected: Vec<&'static str>,
    outputs: usize,
}

fn plan_for(row: &(&'static str, &'static str, &'static str, &'static str), indexed: bool) -> Plan {
    let (opcode, operands, definitions, metadata) = *row;
    let operands: Vec<Spec> = specs(operands).into_iter().map(compile_spec).collect();
    let definitions: Vec<Spec> = if indexed { Vec::new() } else { specs(definitions).into_iter().map(compile_spec).collect() };
    let metadata = specs(metadata);
    let literal = match opcode {
        "load_imm" => Some(compile_spec("imm")),
        "load_constant" => Some(compile_spec("encoding[]")),
        _ => None,
    };
    let mut expected = vec!["op"];
    expected.extend(operands.iter().map(|s| s.field));
    expected.extend(definitions.iter().map(|s| s.field));
    expected.extend(metadata.iter().copied());
    let outputs = if indexed { row.2.parse().unwrap_or(0) } else { 0 };
    Plan { operands, definitions, metadata, literal, expected, outputs }
}

pub fn is_name(v: &Value) -> bool {
    matches!(v, Value::Str(s) if s.len() > 1 && s[0] == b'%')
}
fn hex_pairs(s: &[u8]) -> bool {
    !s.is_empty() && s.len() % 2 == 0 && s.iter().all(u8::is_ascii_hexdigit)
}
fn is_hex(s: &[u8]) -> bool {
    let s = s.strip_prefix(b"-").unwrap_or(s);
    s.len() > 2 && s[0] == b'0' && (s[1] == b'x' || s[1] == b'X') && hex_pairs(&s[2..])
}
fn is_legacy_hex(s: &[u8]) -> bool {
    hex_pairs(s.strip_prefix(b"-").unwrap_or(s))
}

fn inspect_json(v: &Value, caps: &Limits, depth: usize, budget: &mut usize) -> Result<(), Failure> {
    *budget += 1;
    if *budget > caps.json_values {
        return Err(exceeded("JSON value count", caps.json_values));
    }
    if depth > caps.json_depth {
        return Err(exceeded("JSON depth", caps.json_depth));
    }
    match v {
        Value::Num(n) if !n.is_finite() || (is_integer(*n) && !is_safe_integer(*n)) => {
            Err(invalid("A JSON number is outside the safely representable range."))
        }
        Value::Arr(items) => items.iter().try_for_each(|item| inspect_json(item, caps, depth + 1, budget)),
        Value::Obj(entries) => entries.iter().try_for_each(|(_, item)| inspect_json(item, caps, depth + 1, budget)),
        _ => Ok(()),
    }
}

fn message(parts: &[&[u8]]) -> Vec<u8> {
    parts.concat()
}

/// An upper bound on the bytes JSON.stringify writes for a value: at most 6 per string byte (a \\u escape),
/// 32 per number or literal, plus punctuation. The exact size is only computed when this bound is too high.
fn size_bound(v: &Value) -> usize {
    match v {
        Value::Str(s) => 6 * s.len() + 2,
        Value::Arr(items) => 2 + items.iter().map(|item| size_bound(item) + 1).sum::<usize>(),
        Value::Obj(entries) => 2 + entries.iter().map(|(k, item)| 6 * k.len() + 4 + size_bound(item)).sum::<usize>(),
        _ => 32,
    }
}

struct Diagnostics(Vec<Diagnostic>);
impl Diagnostics {
    fn add(&mut self, code: &'static str, message: Vec<u8>, index: Option<usize>, field: Option<&[u8]>) {
        self.0.push(Diagnostic { code, index, field: field.map(<[u8]>::to_vec), message });
    }
}

fn inspect_instruction<'a>(raw: &'a Value, opcode: &'a [u8], index: usize, indexed: bool, plan: Option<&Plan>, diagnostics: &mut Diagnostics, found: &mut Vec<(&'a Value, Option<usize>)>) -> Instruction<'a> {
    let mut operands = Vec::with_capacity(plan.map_or(0, |p| p.operands.len() + 1));
    let mut definitions = Vec::with_capacity(plan.map_or(0, |p| p.definitions.len()));
    let Value::Obj(entries) = raw else { unreachable!() };
    let mut warn = |code: &'static str, field: &[u8], text: Vec<u8>| diagnostics.add(code, text, Some(index), Some(field));
    let Some(plan) = plan else {
        warn("unknown_opcode", b"op", if indexed {
            b"unknown opcode; subsequent memory indices cannot be decoded.".to_vec()
        } else {
            b"unsupported opcode; dependencies may be incomplete.".to_vec()
        });
        return Instruction { index, opcode, raw, operands, definitions, known: false, decoded: false, memory_indeterminate: false };
    };
    for (field, _) in entries {
        if !plan.expected.iter().any(|e| e.as_bytes() == &field[..]) {
            warn("unknown_field", field, b"unrecognized instruction field.".to_vec());
        }
    }
    for &field in &plan.metadata {
        match raw.get(field.as_bytes()) {
            None => warn("missing_field", field.as_bytes(), b"missing instruction field.".to_vec()),
            Some(value) => {
                let unsigned = matches!(field, "bits" | "count" | "start" | "len" | "index");
                let bad = (unsigned && !matches!(value, Value::Num(n) if is_integer(*n) && *n >= 0.0 && *n <= 4294967295.0))
                    || (field == "type" && !matches!(value, Value::Str(_)))
                    || (field == "alignment" && !matches!(value, Value::Arr(_)));
                if bad {
                    warn("invalid_field", field.as_bytes(), b"invalid instruction field.".to_vec());
                }
            }
        }
    }
    // readField: each element of a list field, or the field itself.
    fn read_field<'a>(raw: &'a Value, spec: Spec, warn: &mut dyn FnMut(&'static str, &[u8], Vec<u8>), read: &mut dyn FnMut(&'a Value, Option<usize>)) {
        let value = raw.get(spec.field.as_bytes());
        if matches!(value, None | Some(Value::Null)) && spec.optional {
            return;
        }
        let list = value.and_then(Value::as_arr);
        if list.is_some() != spec.list || (spec.pair && list.map_or(0, Vec::len) != 2) {
            warn("invalid_operand_shape", spec.field.as_bytes(), message(&[b"invalid field shape in ", spec.field.as_bytes(), b"."]));
            return;
        }
        match list {
            Some(items) => items.iter().enumerate().for_each(|(i, item)| read(item, Some(i))),
            None => read(value.unwrap_or(&NULL), None),
        }
    }
    for &spec in &plan.operands {
        found.clear();
        read_field(raw, spec, &mut warn, &mut |value, element| found.push((value, element)));
        for &(value, element) in found.iter() {
            let kind = if indexed {
                if matches!(value, Value::Num(n) if is_safe_integer(*n) && *n >= 0.0) { Kind::MemoryIndex } else { Kind::Invalid }
            } else if is_name(value) {
                Kind::Identifier
            } else if matches!(value, Value::Str(s) if is_hex(s)) {
                Kind::Constant
            } else {
                Kind::Invalid
            };
            operands.push(Operand { field: spec.field, element, value, kind, issue: None, producer: None });
            if kind == Kind::Invalid {
                warn("invalid_operand", spec.field.as_bytes(), message(&[b"invalid operand in ", spec.field.as_bytes(), b"."]));
            }
        }
    }
    if let Some(spec) = plan.literal {
        found.clear();
        read_field(raw, spec, &mut warn, &mut |value, element| found.push((value, element)));
        for &(value, element) in found.iter() {
            let valid = matches!(value, Value::Str(s) if if indexed { is_legacy_hex(s) } else { is_hex(s) });
            operands.push(Operand { field: spec.field, element, value, kind: if valid { Kind::Constant } else { Kind::Invalid }, issue: None, producer: None });
            if !valid {
                warn("invalid_operand", spec.field.as_bytes(), message(&[b"invalid constant in ", spec.field.as_bytes(), b"."]));
            }
        }
    }
    for &spec in &plan.definitions {
        found.clear();
        read_field(raw, spec, &mut warn, &mut |value, element| found.push((value, element)));
        for &(value, _) in found.iter() {
            match value {
                Value::Str(s) if is_name(value) => definitions.push(Definition::Name(s)),
                _ => warn("invalid_definition", spec.field.as_bytes(), b"invalid output identifier.".to_vec()),
            }
        }
    }
    Instruction { index, opcode, raw, operands, definitions, known: true, decoded: false, memory_indeterminate: false }
}

/// Decodes a parsed artifact as parse() in src/parser.js does, after JSON.parse succeeded.
pub fn decode<'a>(raw: &'a Value, caps: &Limits) -> Result<Decoded<'a>, Failure> {
    let version = raw.get(b"version");
    let major = version.and_then(|v| v.get(b"major")).and_then(Value::as_num);
    let minor = version.and_then(|v| v.get(b"minor")).and_then(Value::as_num);
    let (Some(major), Some(minor)) = (major, minor) else {
        return Err(invalid("Invalid circuit. Expected an object with integer ZKIR major and minor versions."));
    };
    if !raw.is_record() || !version.unwrap().is_record() || !is_integer(major) || !is_integer(minor) {
        return Err(invalid("Invalid circuit. Expected an object with integer ZKIR major and minor versions."));
    }
    let mut text = Vec::new();
    number_text(major, &mut text);
    text.push(b'.');
    number_text(minor, &mut text);
    let version = String::from_utf8(text).unwrap();
    let has_outputs_field = raw.get(b"outputs").is_some();
    let schema: &'static Schema = match version.as_str() {
        "2.0" => &V2_0,
        "3.0" if has_outputs_field => &V3_0_SIGNATURE,
        "3.0" => &V3_0,
        "3.1" => &V3_1,
        "3.2" => &V3_2,
        _ => {
            return Err(Failure {
                code: "unsupported_version",
                message: format!("Unsupported ZKIR version {version}. Structural decoding supports 2.0, 3.0, 3.1 and 3.2.").into_bytes(),
            })
        }
    };
    let indexed = version == "2.0";
    let has_output_signature = schema.output_signature;
    let instructions_value = raw.get(b"instructions").and_then(Value::as_arr);
    let commitment = match raw.get(b"do_communications_commitment") {
        Some(Value::Bool(b)) => Some(*b),
        _ => None,
    };
    let num_inputs = raw.get(b"num_inputs").and_then(Value::as_num);
    let typed_inputs = raw.get(b"inputs").and_then(Value::as_arr);
    let outputs = raw.get(b"outputs").and_then(Value::as_arr);
    let signature_ok = if indexed {
        matches!(num_inputs, Some(n) if is_safe_integer(n) && n >= 0.0)
    } else {
        typed_inputs.is_some() && (!has_output_signature || outputs.is_some())
    };
    let (Some(rows), Some(commitment), true) = (instructions_value, commitment, signature_ok) else {
        return Err(invalid(&format!("Invalid ZKIR {version} circuit. Check its signature, instructions and commitment flag.")));
    };
    if rows.len() > caps.instructions {
        return Err(Failure {
            code: "limit_exceeded",
            message: format!("Artifact has {} instructions, above the instruction limit ({}). Raise the instruction limit to open it.", rows.len(), caps.instructions).into_bytes(),
        });
    }
    let inputs = if indexed { Inputs::Count(num_inputs.unwrap() as usize) } else { Inputs::Typed(typed_inputs.unwrap()) };
    let input_count = match inputs {
        Inputs::Typed(items) => items.len(),
        Inputs::Count(n) => n,
    };
    let outputs: &[Value] = if has_output_signature { outputs.unwrap() } else { &[] };
    if input_count > caps.signature_items || outputs.len() > caps.signature_items {
        return Err(exceeded("signature item count", caps.signature_items));
    }
    inspect_json(raw, caps, 0, &mut 0)?;

    let mut diagnostics = Diagnostics(Vec::new());
    let Value::Obj(envelope) = raw else { unreachable!() };
    let known_envelope = |field: &[u8]| {
        matches!(field, b"version" | b"instructions" | b"do_communications_commitment")
            || field == if indexed { &b"num_inputs"[..] } else { &b"inputs"[..] }
            || (has_output_signature && field == b"outputs")
    };
    for (field, _) in envelope {
        if !known_envelope(field) {
            diagnostics.add("unknown_field", b"Unrecognized artifact field.".to_vec(), None, Some(field));
        }
    }

    let by_opcode: FxMap<&[u8], usize> = schema.instructions.iter().enumerate().map(|(i, row)| (row.0.as_bytes(), i)).collect();
    let mut plans: Vec<Option<Plan>> = (0..schema.instructions.len()).map(|_| None).collect();
    let mut scratch = Vec::new();
    let mut found = Vec::new();
    let mut instructions = Vec::with_capacity(rows.len());
    for (index, row) in rows.iter().enumerate() {
        let opcode = match (row, row.get(b"op")) {
            (Value::Obj(_), Some(Value::Str(op))) if !op.is_empty() => &op[..],
            _ => return Err(invalid(&format!("Instruction {index} has no opcode."))),
        };
        let too_large = size_bound(row) > caps.instruction_bytes && {
            scratch.clear();
            write_value(row, &mut scratch);
            scratch.len() > caps.instruction_bytes
        };
        if too_large {
            return Err(exceeded("serialized instruction size", caps.instruction_bytes));
        }
        let Value::Obj(fields) = row else { unreachable!() };
        let entries: usize = fields.iter().map(|(_, v)| v.as_arr().map_or(1, Vec::len)).sum();
        if entries > caps.entries_per_instruction {
            return Err(exceeded("entries per instruction", caps.entries_per_instruction));
        }
        let plan = by_opcode.get(opcode).map(|&at| &*plans[at].get_or_insert_with(|| plan_for(&schema.instructions[at], indexed)));
        instructions.push(inspect_instruction(row, opcode, index, indexed, plan, &mut diagnostics, &mut found));
    }

    let mut producers: FxMap<&[u8], Option<Node>> = FxMap::default();
    let mut define = |name: &'a [u8], producer: Node<'a>, index: Option<usize>, diagnostics: &mut Diagnostics| {
        if producers.contains_key(name) {
            diagnostics.add("duplicate_identifier", message(&[b"duplicate identifier ", name, b"."]), index, None);
            producers.insert(name, None);
        } else {
            producers.insert(name, Some(producer));
        }
    };
    if let Inputs::Typed(items) = inputs {
        for (index, input) in items.iter().enumerate() {
            match (input.is_record(), input.get(b"name"), input.get(b"type")) {
                (true, Some(name @ Value::Str(s)), Some(Value::Str(_))) if is_name(name) => define(s, Node::Input(s), None, &mut diagnostics),
                _ => diagnostics.add("invalid_input_signature", format!("Invalid typed input at index {index}.").into_bytes(), None, None),
            }
        }
        for (index, output) in outputs.iter().enumerate() {
            if !matches!(output, Value::Str(_)) {
                diagnostics.add("invalid_output_signature", format!("Invalid output type at index {index}.").into_bytes(), None, None);
            }
        }
        for instruction in &instructions {
            for definition in &instruction.definitions {
                if let Definition::Name(name) = definition {
                    define(name, Node::Instr(instruction.index), Some(instruction.index), &mut diagnostics);
                }
            }
        }
    }

    let mut memory: Vec<Node> = if indexed { (0..input_count).map(Node::InputIndex).collect() } else { Vec::new() };
    let mut memory_available = true;
    let mut memory_lost_at: Option<usize> = None;
    let mut decoded_instructions = 0;
    let mut edges = Vec::new();
    for instruction in instructions.iter_mut() {
        let index = instruction.index;
        if indexed && !instruction.known && memory_available {
            memory_available = false;
            memory_lost_at = Some(index);
        }
        instruction.decoded = instruction.known && (!indexed || memory_available);
        if instruction.known && !instruction.decoded {
            instruction.memory_indeterminate = true;
        }
        if !instruction.decoded {
            continue;
        }
        decoded_instructions += 1;
        for operand in instruction.operands.iter_mut() {
            if matches!(operand.kind, Kind::Invalid | Kind::Constant) {
                continue;
            }
            let field = operand.field.as_bytes();
            let producer: Option<Option<Node>> = match operand.value {
                Value::Num(n) => Some(memory.get(*n as usize).copied()),
                Value::Str(s) => producers.get(&s[..]).copied(),
                _ => unreachable!(),
            };
            let value_text = || {
                let mut text = Vec::new();
                match operand.value {
                    Value::Num(n) => number_text(*n, &mut text),
                    Value::Str(s) => text.extend(&s[..]),
                    _ => unreachable!(),
                }
                text
            };
            let issue: Option<(&'static str, Vec<u8>)> = match producer {
                Some(None) if !indexed => Some(("ambiguous_identifier", message(&[b"ambiguous identifier ", &value_text(), b" in ", field, b"."]))),
                Some(None) | None => Some(if indexed {
                    ("invalid_memory_index", message(&[b"invalid memory index ", &value_text(), b" in ", field, b"."]))
                } else {
                    ("unresolved_identifier", message(&[b"unresolved identifier ", &value_text(), b" in ", field, b"."]))
                }),
                Some(Some(Node::Instr(p))) if !indexed && p >= index => {
                    Some(("forward_reference", message(&[b"forward or self reference to ", &value_text(), b" in ", field, b"."])))
                }
                _ => None,
            };
            if let Some((code, text)) = issue {
                operand.issue = Some(code);
                diagnostics.add(code, text, Some(index), Some(field));
                continue;
            }
            let source = producer.unwrap().unwrap();
            operand.producer = Some(source);
            let label = match operand.value {
                Value::Num(n) => Label::Memory(*n),
                Value::Str(s) => Label::Name(s),
                _ => unreachable!(),
            };
            edges.push(Edge { source, target: index, label, field: operand.field, element: operand.element });
            if edges.len() > caps.edges {
                return Err(exceeded("dependency edge count", caps.edges));
            }
        }
        if indexed {
            let plan = plans[by_opcode[instruction.opcode]].as_ref().unwrap();
            for _ in 0..plan.outputs {
                instruction.definitions.push(Definition::Memory(memory.len()));
                memory.push(Node::Instr(index));
            }
        }
    }
    if let Some(lost) = memory_lost_at {
        if lost + 1 < instructions.len() {
            let (first, last) = (lost + 1, instructions.len() - 1);
            diagnostics.add("undecoded_after_unknown",
                format!("Instructions {first}–{last} were not decoded because the memory layout became unknown at instruction {lost}.").into_bytes(),
                Some(first), None);
        }
    }
    Ok(Decoded {
        raw, version, schema, has_output_signature, inputs, outputs, commitment,
        instructions, edges, diagnostics: diagnostics.0, decoded_instructions,
    })
}
