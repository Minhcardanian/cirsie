// cirsie-engine: the native analysis engine behind the Cirsie CLI (src/engine-node.js runs it).
// It reads one or two artifacts from stdin and writes one JSON header line, then the graph fragments
// (instructions and edges as JSON arrays) whose byte lengths the header lists. The CLI writes those
// fragments straight to stdout, so a large circuit never becomes millions of JavaScript objects.
//
//   cirsie-engine analyze|diff --lengths <n>[,<m>] [--max-instructions <k>] [--graph]
//                 [--trace <start> <backward|forward> <depth> <limit>]
mod compare;
mod decode;
mod fx;
mod json;
mod lint;
mod locate;
mod schema;
mod sha256;
mod trace;

use decode::{Decoded, Definition, Failure, Inputs, Label, Limits, Node};
use fx::FxMap;
use json::{js_cmp, number_text, write_canonical, write_string, write_value, Value};
use lint::{InputName, Lint};
use std::collections::BTreeSet;
use std::io::{Read, Write};

struct Side<'a> {
    bytes: usize,
    sha256: String,
    content_sha256: String,
    decoded: Decoded<'a>,
    lint: Lint<'a>,
    locations: locate::Locations,
}

fn fail(failure: Failure) -> ! {
    let mut out = Vec::new();
    out.extend(b"{\"error\":{\"code\":");
    write_string(failure.code.as_bytes(), &mut out);
    out.extend(b",\"message\":");
    write_string(&failure.message, &mut out);
    out.extend(b"}}\n");
    std::io::stdout().write_all(&out).unwrap();
    std::process::exit(3);
}

fn usage(message: &str) -> ! {
    eprintln!("cirsie-engine: {message}");
    std::process::exit(2);
}

/// Parses an artifact. Deep values are never dropped: the process exits instead, so drop recursion cannot overflow.
fn parse(bytes: &'static [u8]) -> &'static Value {
    let text = std::str::from_utf8(bytes).unwrap_or_else(|_| fail(Failure { code: "invalid_input", message: b"Invalid UTF-8. Save the artifact as UTF-8 JSON.".to_vec() }));
    // TextDecoder drops a leading byte order mark before JSON.parse sees the text.
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    match json::parse(text.as_bytes()) {
        Ok(value) => Box::leak(Box::new(value)),
        Err(()) => fail(Failure { code: "invalid_input", message: b"Invalid JSON. Choose a UTF-8 JSON .zkir artifact.".to_vec() }),
    }
}

/// Decodes and lints one artifact. Hashing and locating run on other threads meanwhile.
fn side(bytes: &'static [u8], caps: &Limits) -> Side<'static> {
    std::thread::scope(|scope| {
        let text = std::str::from_utf8(bytes).unwrap_or_else(|_| fail(Failure { code: "invalid_input", message: b"Invalid UTF-8. Save the artifact as UTF-8 JSON.".to_vec() }));
        let sha256 = scope.spawn(|| sha256::hex(bytes));
        let locations = scope.spawn(move || {
            let units: Vec<u16> = text.strip_prefix('\u{feff}').unwrap_or(text).encode_utf16().collect();
            locate::locate(&units)
        });
        let raw = parse(bytes);
        let content_sha256 = scope.spawn(|| {
            let mut canonical = Vec::new();
            write_canonical(raw, &mut canonical);
            sha256::hex(&canonical)
        });
        let decoded = decode::decode(raw, caps).unwrap_or_else(|failure| fail(failure));
        let lint = lint::lint(&decoded);
        Side { bytes: bytes.len(), sha256: sha256.join().unwrap(), content_sha256: content_sha256.join().unwrap(), decoded, lint, locations: locations.join().unwrap() }
    })
}

fn key(out: &mut Vec<u8>, first: &mut bool, name: &str) {
    if !*first {
        out.push(b',');
    }
    *first = false;
    out.push(b'"');
    out.extend(name.as_bytes());
    out.extend(b"\":");
}

fn uint(out: &mut Vec<u8>, mut n: usize) {
    let mut digits = [0u8; 20];
    let mut at = digits.len();
    loop {
        at -= 1;
        digits[at] = b'0' + (n % 10) as u8;
        n /= 10;
        if n == 0 {
            break;
        }
    }
    out.extend(&digits[at..]);
}

fn node(out: &mut Vec<u8>, n: &Node) {
    match n {
        Node::Instr(i) => {
            out.push(b'"');
            uint(out, *i);
            out.push(b'"');
        }
        Node::InputIndex(i) => {
            out.extend(b"\"input:");
            uint(out, *i);
            out.push(b'"');
        }
        Node::Input(name) => {
            let mut text = b"input:".to_vec();
            text.extend(*name);
            write_string(&text, out);
        }
    }
}

fn label(out: &mut Vec<u8>, edge: &decode::Edge) {
    match edge.label {
        Label::Name(name) => write_string(name, out),
        Label::Memory(index) => {
            let mut text = edge.field.as_bytes().to_vec();
            text.extend(b": [");
            number_text(index, &mut text);
            text.push(b']');
            write_string(&text, out);
        }
    }
}

fn span(out: &mut Vec<u8>, locations: &locate::Locations, (start, end): (usize, usize)) {
    let (sl, sc) = locations.position(start);
    let (el, ec) = locations.position(end);
    out.extend(format!("{{\"start\":{{\"line\":{sl},\"character\":{sc}}},\"end\":{{\"line\":{el},\"character\":{ec}}}}}").bytes());
}

fn write_instructions(d: &Decoded, out: &mut Vec<u8>) {
    out.push(b'[');
    for (n, row) in d.instructions.iter().enumerate() {
        if n > 0 {
            out.push(b',');
        }
        out.extend(b"{\"index\":");
        uint(out, row.index);
        out.extend(b",\"opcode\":");
        write_string(row.opcode, out);
        out.extend(b",\"raw\":");
        write_value(row.raw, out);
        out.extend(b",\"operands\":[");
        for (m, operand) in row.operands.iter().enumerate() {
            if m > 0 {
                out.push(b',');
            }
            out.extend(b"{\"field\":\"");
            out.extend(operand.field.as_bytes());
            out.push(b'"');
            if let Some(element) = operand.element {
                out.extend(b",\"element\":");
                uint(out, element);
            }
            out.extend(b",\"value\":");
            write_value(operand.value, out);
            out.extend(b",\"kind\":\"");
            out.extend(operand.kind.name().as_bytes());
            out.push(b'"');
            if let Some(issue) = operand.issue {
                out.extend(b",\"issue\":\"");
                out.extend(issue.as_bytes());
                out.push(b'"');
            }
            if let Some(producer) = &operand.producer {
                out.extend(b",\"producer\":");
                node(out, producer);
            }
            out.push(b'}');
        }
        out.extend(b"],\"definitions\":[");
        for (m, definition) in row.definitions.iter().enumerate() {
            if m > 0 {
                out.push(b',');
            }
            match definition {
                Definition::Name(name) => write_string(name, out),
                Definition::Memory(slot) => uint(out, *slot),
            }
        }
        out.extend(b"],\"known\":");
        out.extend(if row.known { &b"true"[..] } else { &b"false"[..] });
        out.extend(b",\"decoded\":");
        out.extend(if row.decoded { &b"true"[..] } else { &b"false"[..] });
        if row.memory_indeterminate {
            out.extend(b",\"skipReason\":\"memory_indeterminate\"");
        }
        out.push(b'}');
    }
    out.push(b']');
}

fn write_edges(d: &Decoded, out: &mut Vec<u8>) {
    out.push(b'[');
    for (n, edge) in d.edges.iter().enumerate() {
        if n > 0 {
            out.push(b',');
        }
        out.extend(b"{\"source\":");
        node(out, &edge.source);
        out.extend(b",\"target\":\"");
        uint(out, edge.target);
        out.extend(b"\",\"label\":");
        label(out, edge);
        out.extend(b",\"field\":\"");
        out.extend(edge.field.as_bytes());
        out.push(b'"');
        if let Some(element) = edge.element {
            out.extend(b",\"element\":");
            uint(out, element);
        }
        out.push(b'}');
    }
    out.push(b']');
}

fn write_lint(lint: &Lint, out: &mut Vec<u8>) {
    if !lint.complete {
        out.extend(b"{\"status\":\"skipped\",\"reason\":\"partial_decode\",\"sinks\":0,\"counts\":{\"warning\":0,\"info\":0},\"findings\":[]}");
        return;
    }
    let warnings = lint.findings.iter().filter(|f| f.warning).count();
    out.extend(format!("{{\"status\":\"complete\",\"sinks\":{},\"counts\":{{\"warning\":{},\"info\":{}}},\"findings\":[", lint.sinks, warnings, lint.findings.len() - warnings).bytes());
    for (n, finding) in lint.findings.iter().enumerate() {
        if n > 0 {
            out.push(b',');
        }
        out.extend(format!("{{\"code\":\"{}\",\"severity\":\"{}\",", finding.code, if finding.warning { "warning" } else { "info" }).bytes());
        match (finding.input, finding.instruction) {
            (Some(InputName::Named(name)), _) => {
                out.extend(b"\"input\":");
                write_string(name, out);
            }
            (Some(InputName::Position(i)), _) => out.extend(format!("\"input\":\"{i}\"").bytes()),
            (None, Some(i)) => out.extend(format!("\"instructionIndex\":{i}").bytes()),
            (None, None) => unreachable!(),
        }
        out.extend(format!(",\"consumers\":{},\"message\":", finding.consumers).bytes());
        write_string(&finding.message, out);
        out.push(b'}');
    }
    out.extend(b"]}");
}

fn write_header(s: &Side, rows: &BTreeSet<usize>, trace: Option<&Result<trace::Trace, String>>, out: &mut Vec<u8>) {
    let d = &s.decoded;
    out.extend(format!("{{\"artifact\":{{\"sha256\":\"{}\",\"contentSha256\":\"{}\",\"bytes\":{},\"zkirVersion\":\"{}\"}}",
        s.sha256, s.content_sha256, s.bytes, d.version).bytes());
    out.extend(b",\"decoder\":{");
    let mut first = true;
    for (name, value) in d.schema.provenance {
        key(out, &mut first, name);
        out.extend(value.as_bytes());
    }
    let status = if d.complete() { "complete" } else { "partial" };
    out.extend(format!(",\"status\":\"{status}\",\"decodedInstructions\":{},\"totalInstructions\":{}}}", d.decoded_instructions, d.instructions.len()).bytes());
    out.extend(format!(",\"hasOutputSignature\":{}", d.has_output_signature).bytes());
    out.extend(b",\"version\":");
    write_value(d.raw.get(b"version").unwrap(), out);

    out.extend(b",\"summary\":{\"inputs\":");
    match d.inputs {
        Inputs::Typed(items) => {
            out.push(b'[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(b',');
                }
                write_value(item, out);
            }
            out.push(b']');
        }
        Inputs::Count(n) => {
            out.push(b'[');
            for i in 0..n {
                if i > 0 {
                    out.push(b',');
                }
                out.extend(format!("{{\"name\":\"input {i}\"}}").bytes());
            }
            out.push(b']');
        }
    }
    out.extend(b",\"outputs\":");
    if d.has_output_signature {
        out.push(b'[');
        for (i, item) in d.outputs.iter().enumerate() {
            if i > 0 {
                out.push(b',');
            }
            write_value(item, out);
        }
        out.push(b']');
    } else {
        out.extend(b"null");
    }
    let mut counts: FxMap<&[u8], usize> = FxMap::default();
    for row in &d.instructions {
        *counts.entry(row.opcode).or_default() += 1;
    }
    let mut opcodes: Vec<(&[u8], usize)> = counts.into_iter().collect();
    opcodes.sort_by(|a, b| js_cmp(a.0, b.0));
    out.extend(format!(",\"instructions\":{},\"opcodes\":[", d.instructions.len()).bytes());
    for (i, (opcode, count)) in opcodes.iter().enumerate() {
        if i > 0 {
            out.push(b',');
        }
        out.extend(b"{\"opcode\":");
        write_string(opcode, out);
        out.extend(format!(",\"count\":{count}}}").bytes());
    }
    out.extend(format!("],\"communicationsCommitment\":{}}}", d.commitment).bytes());

    out.extend(b",\"diagnostics\":[");
    let mut warnings = Vec::new();
    for (i, diagnostic) in d.diagnostics.iter().enumerate() {
        if i > 0 {
            out.push(b',');
        }
        out.extend(format!("{{\"severity\":\"warning\",\"code\":\"{}\"", diagnostic.code).bytes());
        if let Some(index) = diagnostic.index {
            out.extend(format!(",\"instructionIndex\":{index}").bytes());
        }
        if let Some(field) = &diagnostic.field {
            out.extend(b",\"field\":");
            write_string(field, out);
        }
        out.extend(b",\"message\":");
        write_string(&diagnostic.message, out);
        out.push(b'}');
        let mut text = Vec::new();
        if let Some(index) = diagnostic.index {
            text.extend(format!("Instruction {index}: ").bytes());
        }
        text.extend(&diagnostic.message);
        if let Some(field) = diagnostic.field.as_ref().filter(|f| !f.is_empty()) {
            text.extend(b" [");
            text.extend(field);
            text.push(b']');
        }
        warnings.push(text);
    }
    out.extend(b"],\"warnings\":[");
    for (i, text) in warnings.iter().enumerate() {
        if i > 0 {
            out.push(b',');
        }
        write_string(text, out);
    }
    out.extend(b"],\"lint\":");
    write_lint(&s.lint, out);
    out.extend(format!(",\"edgeCount\":{}", d.edges.len()).bytes());

    out.extend(b",\"locations\":{\"inputs\":[");
    for (i, &input) in s.locations.inputs.iter().enumerate() {
        if i > 0 {
            out.push(b',');
        }
        span(out, &s.locations, input);
    }
    out.extend(b"],\"instructions\":{");
    let findings: BTreeSet<usize> = s.lint.findings.iter().filter_map(|f| f.instruction).collect();
    for (i, index) in findings.iter().enumerate() {
        if i > 0 {
            out.push(b',');
        }
        out.extend(format!("\"{index}\":").bytes());
        match s.locations.instructions.get(*index) {
            Some(&found) => span(out, &s.locations, found),
            None => out.extend(b"null"),
        }
    }
    out.extend(b"}},\"rows\":{");
    for (i, index) in rows.iter().chain(findings.difference(rows)).enumerate() {
        if i > 0 {
            out.push(b',');
        }
        out.extend(format!("\"{index}\":").bytes());
        write_value(d.instructions[*index].raw, out);
    }
    out.push(b'}');
    if let Some(Err(message)) = trace {
        out.extend(b",\"trace\":{\"error\":");
        write_string(message.as_bytes(), out);
        out.push(b'}');
    }
    if let Some(Ok(t)) = trace {
        out.extend(format!(",\"trace\":{{\"start\":{},\"direction\":\"{}\",\"depth\":{},\"nodes\":[", t.nodes[0].0.instr(), if t.backward { "backward" } else { "forward" }, t.depth).bytes());
        for (i, (id, depth)) in t.nodes.iter().enumerate() {
            if i > 0 {
                out.push(b',');
            }
            out.extend(b"{\"id\":");
            node(out, id);
            match id {
                Node::Instr(index) => {
                    out.extend(format!(",\"index\":{index},\"opcode\":").bytes());
                    write_string(d.instructions[*index].opcode, out);
                }
                Node::Input(name) => {
                    out.extend(b",\"input\":");
                    write_string(name, out);
                }
                Node::InputIndex(index) => out.extend(format!(",\"input\":\"{index}\"").bytes()),
            }
            out.extend(format!(",\"depth\":{depth}}}").bytes());
        }
        out.extend(b"],\"edges\":[");
        for (i, &e) in t.edges.iter().enumerate() {
            if i > 0 {
                out.push(b',');
            }
            let edge = &d.edges[e];
            out.extend(b"{\"source\":");
            node(out, &edge.source);
            out.extend(format!(",\"target\":\"{}\",\"label\":", edge.target).bytes());
            label(out, edge);
            out.extend(format!(",\"field\":\"{}\"}}", edge.field).bytes());
        }
        out.extend(format!("],\"truncated\":{},\"beyondDepth\":{}}}", t.truncated, t.beyond_depth).bytes());
    }
    out.push(b'}');
}

impl Node<'_> {
    fn instr(&self) -> usize {
        match self {
            Node::Instr(i) => *i,
            _ => unreachable!(),
        }
    }
}

fn write_all_headers(sides: &[Side], rows: &[BTreeSet<usize>], trace: Option<&Result<trace::Trace, String>>, comparison: Option<&compare::Comparison>, out: &mut Vec<u8>) {
    out.extend(b"{\"sides\":[");
    for (i, s) in sides.iter().enumerate() {
        if i > 0 {
            out.push(b',');
        }
        write_header(s, &rows[i], if i == 0 { trace } else { None }, out);
    }
    out.push(b']');
    if let Some(c) = comparison {
        out.extend(format!(",\"comparison\":{{\"method\":\"{}\",\"fallback\":{},\"approximate\":{},\"maxCells\":{},\"matches\":[",
            c.method, c.fallback, c.fallback, compare::MAX_ALIGNMENT_CELLS).bytes());
        for (i, (before, after)) in c.matches.iter().enumerate() {
            if i > 0 {
                out.push(b',');
            }
            out.extend(format!("{{\"beforeIndex\":{before},\"afterIndex\":{after}}}").bytes());
        }
        out.extend(b"],\"changes\":[");
        let optional = |n: &Option<usize>| n.map_or("null".to_string(), |v| v.to_string());
        for (i, (before, after)) in c.changes.iter().enumerate() {
            if i > 0 {
                out.push(b',');
            }
            out.extend(format!("{{\"beforeIndex\":{},\"afterIndex\":{}}}", optional(before), optional(after)).bytes());
        }
        out.extend(format!("],\"sections\":{{\"anchors\":{},\"exact\":{},\"positional\":{}}}}}", c.anchors, c.exact, c.positional).bytes());
    }
}

fn identities(sides: &[&Side]) -> Vec<Vec<u32>> {
    let mut ids: FxMap<Vec<u8>, u32> = FxMap::default();
    sides.iter().map(|s| {
        s.decoded.raw.get(b"instructions").and_then(Value::as_arr).unwrap().iter().map(|row| {
            let mut text = Vec::new();
            write_canonical(row, &mut text);
            let next = ids.len() as u32;
            *ids.entry(text).or_insert(next)
        }).collect()
    }).collect()
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(mode) = args.first().cloned() else { usage("expected analyze or diff") };
    let (mut lengths, mut max_instructions, mut graph, mut trace_request) = (Vec::new(), 20_000usize, false, None);
    let mut i = 1;
    let number = |text: Option<&String>| -> usize { text.and_then(|t| t.parse().ok()).unwrap_or_else(|| usage("expected a number")) };
    while i < args.len() {
        match args[i].as_str() {
            "--lengths" => {
                lengths = args.get(i + 1).map(|t| t.split(',').map(|n| number(Some(&n.to_string()))).collect()).unwrap_or_default();
                i += 2;
            }
            "--max-instructions" => {
                max_instructions = number(args.get(i + 1));
                if max_instructions < 1 || max_instructions as u64 > decode::MAX_INSTRUCTION_LIMIT {
                    usage("--max-instructions is out of range");
                }
                i += 2;
            }
            "--graph" => {
                graph = true;
                i += 1;
            }
            "--trace" => {
                let backward = match args.get(i + 2).map(String::as_str) {
                    Some("backward") => true,
                    Some("forward") => false,
                    _ => usage("--trace direction is backward or forward"),
                };
                trace_request = Some((number(args.get(i + 1)), backward, number(args.get(i + 3)), number(args.get(i + 4))));
                i += 5;
            }
            other => usage(&format!("unknown argument {other}")),
        }
    }
    let expected = if mode == "diff" { 2 } else if mode == "analyze" { 1 } else { usage("expected analyze or diff") };
    if lengths.len() != expected {
        usage("--lengths needs one length per artifact");
    }
    let mut input = Vec::new();
    std::io::stdin().read_to_end(&mut input).unwrap();
    let input: &'static [u8] = Box::leak(input.into_boxed_slice());
    if lengths.iter().sum::<usize>() != input.len() {
        usage("stdin does not match --lengths");
    }
    let caps = Limits::new(max_instructions);
    let mut sides = Vec::new();
    let mut offset = 0;
    for &length in &lengths {
        let bytes = &input[offset..offset + length];
        offset += length;
        sides.push(side(bytes, &caps));
    }

    let mut out = Vec::new();
    let mut rows: Vec<BTreeSet<usize>> = sides.iter().map(|_| BTreeSet::new()).collect();
    let comparison = if sides.len() == 2 {
        let ids = identities(&[&sides[0], &sides[1]]);
        let result = compare::compare(&ids[0], &ids[1], compare::MAX_ALIGNMENT_CELLS);
        // The Markdown report shows the first 100 changed instructions.
        for &(before, after) in result.changes.iter().take(100) {
            if let Some(b) = before {
                rows[0].insert(b);
            }
            if let Some(a) = after {
                rows[1].insert(a);
            }
        }
        Some(result)
    } else {
        None
    };
    // An out-of-range start is reported in the header, so the CLI can finish loading first as it does without the engine.
    let trace = trace_request.map(|(start, backward, depth, limit)| {
        let d = &sides[0].decoded;
        if start >= d.instructions.len() {
            Err(format!("Instruction {start} does not exist. The artifact has {} instructions.", d.instructions.len()))
        } else {
            Ok(trace::trace(d, start, backward, depth, limit))
        }
    });

    // The graph fragments are written on their own threads while this one writes the header.
    let fragments: Vec<Vec<u8>> = std::thread::scope(|scope| {
        let workers: Vec<_> = if graph {
            sides.iter().flat_map(|s| {
                let d = &s.decoded;
                [scope.spawn(move || {
                    let mut instructions = Vec::with_capacity(400 * d.instructions.len() + 2);
                    write_instructions(d, &mut instructions);
                    instructions
                }), scope.spawn(move || {
                    let mut edges = Vec::with_capacity(96 * d.edges.len() + 2);
                    write_edges(d, &mut edges);
                    edges
                })]
            }).collect()
        } else {
            Vec::new()
        };
        write_all_headers(&sides, &rows, trace.as_ref(), comparison.as_ref(), &mut out);
        workers.into_iter().map(|w| w.join().unwrap()).collect()
    });
    out.extend(b",\"fragments\":[");
    for (i, fragment) in fragments.iter().enumerate() {
        if i > 0 {
            out.push(b',');
        }
        uint(&mut out, fragment.len());
    }
    out.extend(b"]}\n");
    let stdout = std::io::stdout();
    let mut lock = stdout.lock();
    lock.write_all(&out).unwrap();
    for fragment in &fragments {
        lock.write_all(fragment).unwrap();
    }
    lock.flush().unwrap();
    // Exit without dropping the parsed values; see parse.
    std::process::exit(0);
}
