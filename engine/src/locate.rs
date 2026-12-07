// Where each instruction and input sits in the artifact text: a port of src/locate.js over UTF-16 code units,
// which is how editors and SARIF count columns. Spans are kept as offsets and turned into lines on demand.

const QUOTE: u16 = 34;
const BACKSLASH: u16 = 92;
const COLON: u16 = 58;
const COMMA: u16 = 44;
const OPEN_BRACE: u16 = 123;
const CLOSE_BRACE: u16 = 125;
const OPEN_BRACKET: u16 = 91;
const CLOSE_BRACKET: u16 = 93;
const NEWLINE: u16 = 10;
const RETURN: u16 = 13;

fn starts_literal(c: u16) -> bool {
    c == 116 || c == 102 || c == 110 || c == 45 || (48..=57).contains(&c)
}
fn ends_literal(c: u16) -> bool {
    matches!(c, COMMA | CLOSE_BRACKET | 32 | 9 | NEWLINE | RETURN | 11 | 12 | 0xa0 | 0xfeff | 0x2028 | 0x2029)
}

pub struct Locations {
    line_starts: Vec<usize>,
    pub instructions: Vec<(usize, usize)>,
    pub inputs: Vec<(usize, usize)>,
}

impl Locations {
    pub fn position(&self, offset: usize) -> (usize, usize) {
        let line = self.line_starts.partition_point(|&start| start <= offset) - 1;
        (line, offset - self.line_starts[line])
    }
    fn spans(&mut self, target: Target) -> &mut Vec<(usize, usize)> {
        if target == Target::Instructions { &mut self.instructions } else { &mut self.inputs }
    }
}

fn closing_quote(text: &[u16], open: usize) -> usize {
    let mut at = open + 1;
    loop {
        let Some(found) = text[at.min(text.len())..].iter().position(|&c| c == QUOTE) else { return text.len() };
        let quote = at + found;
        let mut slashes = 0;
        while quote > slashes && text[quote - 1 - slashes] == BACKSLASH {
            slashes += 1;
        }
        if slashes % 2 == 0 {
            return quote;
        }
        at = quote + 1;
    }
}

/// The key text with JSON escapes decoded, as UTF-16 units.
fn unescape(key: &[u16]) -> Vec<u16> {
    if !key.contains(&BACKSLASH) {
        return key.to_vec();
    }
    let mut out = Vec::with_capacity(key.len());
    let mut i = 0;
    while i < key.len() {
        if key[i] != BACKSLASH {
            out.push(key[i]);
            i += 1;
            continue;
        }
        let e = key.get(i + 1).copied().unwrap_or(0);
        i += 2;
        out.push(match e {
            98 => 8,
            102 => 12,
            110 => 10,
            114 => 13,
            116 => 9,
            117 => {
                let unit = key.get(i..i + 4).and_then(|d| String::from_utf16(d).ok()).and_then(|d| u16::from_str_radix(&d, 16).ok()).unwrap_or(0);
                i += 4;
                unit
            }
            other => other,
        });
    }
    out
}

#[derive(Clone, Copy, PartialEq)]
enum Target {
    None,
    Instructions,
    Inputs,
}

struct Frame {
    target: Target,
    element_start: Option<usize>,
}

pub fn locate(text: &[u16]) -> Locations {
    let mut line_starts = vec![0];
    for i in 0..text.len() {
        let c = text[i];
        if c == NEWLINE || (c == RETURN && text.get(i + 1) != Some(&NEWLINE)) {
            line_starts.push(i + 1);
        }
    }
    let instructions_key: Vec<u16> = "instructions".encode_utf16().collect();
    let inputs_key: Vec<u16> = "inputs".encode_utf16().collect();
    let mut result = Locations { line_starts, instructions: Vec::new(), inputs: Vec::new() };
    let mut stack: Vec<Frame> = Vec::new();
    let (mut string_start, mut string_end) = (0, 0);
    let mut pending = Target::None;
    let mut i = 0;
    while i < text.len() {
        let c = text[i];
        let parent_target = stack.last().map_or(Target::None, |f| f.target);
        if c == QUOTE {
            let j = closing_quote(text, i);
            if parent_target != Target::None {
                result.spans(parent_target).push((i, j + 1));
            }
            string_start = i + 1;
            string_end = j;
            i = j + 1;
            continue;
        }
        if c == COLON {
            if stack.len() == 1 {
                let key = unescape(&text[string_start..string_end.min(text.len())]);
                pending = if key == instructions_key { Target::Instructions } else if key == inputs_key { Target::Inputs } else { Target::None };
            }
            i += 1;
            continue;
        }
        if parent_target != Target::None && starts_literal(c) {
            let start = i;
            while i + 1 < text.len() && !ends_literal(text[i + 1]) {
                i += 1;
            }
            result.spans(parent_target).push((start, i + 1));
            i += 1;
            continue;
        }
        if c == OPEN_BRACE || c == OPEN_BRACKET {
            if let Some(parent) = stack.last_mut() {
                if parent.target != Target::None && parent.element_start.is_none() {
                    parent.element_start = Some(i);
                }
            }
            let target = if stack.len() == 1 && c == OPEN_BRACKET { pending } else { Target::None };
            if target != Target::None {
                // JSON.parse keeps the last occurrence of a repeated key.
                result.spans(target).clear();
            }
            stack.push(Frame { target, element_start: None });
            pending = Target::None;
            i += 1;
            continue;
        }
        if c == CLOSE_BRACE || c == CLOSE_BRACKET {
            stack.pop();
            if let Some(owner) = stack.last_mut() {
                if owner.target != Target::None {
                    if let Some(start) = owner.element_start.take() {
                        result.spans(owner.target).push((start, i + 1));
                    }
                }
            }
        }
        i += 1;
    }
    result
}
