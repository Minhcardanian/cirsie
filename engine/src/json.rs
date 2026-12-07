// JSON with the semantics of JavaScript's JSON.parse and JSON.stringify, so the engine's output matches the
// JavaScript core byte for byte. Strings are WTF-8: valid UTF-8 plus lone surrogates from \u escapes.
// Objects keep JavaScript's own-key order: array-index keys ascending, then the rest in insertion order,
// with a repeated key keeping its first position and its last value.
use std::cmp::Ordering;
use crate::fx::FxMap;

/// Strings borrow from the artifact text, which lives for the whole run; escaped strings are leaked copies.
pub type Str = &'static [u8];

pub enum Value {
    Null,
    Bool(bool),
    Num(f64),
    Str(Str),
    Arr(Vec<Value>),
    Obj(Vec<(Str, Value)>),
}

pub static NULL: Value = Value::Null;

impl Value {
    pub fn get(&self, key: &[u8]) -> Option<&Value> {
        match self {
            Value::Obj(entries) => entries.iter().find(|(k, _)| *k == key).map(|(_, v)| v),
            _ => None,
        }
    }
    pub fn is_record(&self) -> bool {
        matches!(self, Value::Obj(_))
    }
    pub fn as_arr(&self) -> Option<&Vec<Value>> {
        match self {
            Value::Arr(items) => Some(items),
            _ => None,
        }
    }
    pub fn as_num(&self) -> Option<f64> {
        match self {
            Value::Num(n) => Some(*n),
            _ => None,
        }
    }
}

pub const MAX_SAFE: f64 = 9007199254740991.0;
pub fn is_integer(n: f64) -> bool {
    n.is_finite() && n.trunc() == n
}
pub fn is_safe_integer(n: f64) -> bool {
    is_integer(n) && n.abs() <= MAX_SAFE
}

/// Whether a key is an array index, which JavaScript enumerates first in numeric order.
fn array_index(key: &[u8]) -> Option<u32> {
    if key.is_empty() || key.len() > 10 || (key.len() > 1 && key[0] == b'0') || !key.iter().all(u8::is_ascii_digit) {
        return None;
    }
    let value: u64 = std::str::from_utf8(key).ok()?.parse().ok()?;
    if value < 4294967295 { Some(value as u32) } else { None }
}

enum Frame {
    Arr(Vec<Value>),
    Obj { entries: Vec<(Str, Value)>, key: Str, index: Option<FxMap<Str, usize>> },
}

fn insert(entries: &mut Vec<(Str, Value)>, index: &mut Option<FxMap<Str, usize>>, key: Str, value: Value) {
    if let Some(map) = index {
        if let Some(&at) = map.get(&key) {
            entries[at].1 = value;
        } else {
            map.insert(key, entries.len());
            entries.push((key, value));
        }
        return;
    }
    if let Some(entry) = entries.iter_mut().find(|(k, _)| *k == key) {
        entry.1 = value;
        return;
    }
    entries.push((key, value));
    if entries.len() > 16 {
        *index = Some(entries.iter().enumerate().map(|(i, (k, _))| (*k, i)).collect());
    }
}

fn finish_object(mut entries: Vec<(Str, Value)>) -> Value {
    if entries.iter().any(|(k, _)| array_index(k).is_some()) {
        let (mut indexed, rest): (Vec<_>, Vec<_>) = entries.into_iter().partition(|(k, _)| array_index(k).is_some());
        indexed.sort_by_key(|(k, _)| array_index(k).unwrap());
        indexed.extend(rest);
        entries = indexed;
    }
    Value::Obj(entries)
}

struct Parser {
    b: &'static [u8],
    i: usize,
}

impl Parser {
    fn at(&self) -> u8 {
        *self.b.get(self.i).unwrap_or(&0)
    }
    fn ws(&mut self) {
        while matches!(self.at(), b' ' | b'\t' | b'\n' | b'\r') {
            self.i += 1;
        }
    }
    fn hex4(&self, at: usize) -> Option<u16> {
        let digits = self.b.get(at..at + 4)?;
        let mut value = 0u16;
        for &d in digits {
            value = value * 16 + (d as char).to_digit(16)? as u16;
        }
        Some(value)
    }
    fn string(&mut self) -> Result<Str, ()> {
        self.i += 1; // opening quote
        let start = self.i;
        // Fast path: no escapes.
        while let Some(&c) = self.b.get(self.i) {
            if c == b'"' {
                let s = &self.b[start..self.i];
                self.i += 1;
                return Ok(s);
            }
            if c == b'\\' || c < 0x20 {
                break;
            }
            self.i += 1;
        }
        let mut out = self.b[start..self.i].to_vec();
        loop {
            let c = *self.b.get(self.i).ok_or(())?;
            match c {
                b'"' => {
                    self.i += 1;
                    return Ok(Box::leak(out.into_boxed_slice()));
                }
                0..=0x1f => return Err(()),
                b'\\' => {
                    let e = *self.b.get(self.i + 1).ok_or(())?;
                    self.i += 2;
                    match e {
                        b'"' => out.push(b'"'),
                        b'\\' => out.push(b'\\'),
                        b'/' => out.push(b'/'),
                        b'b' => out.push(8),
                        b'f' => out.push(12),
                        b'n' => out.push(b'\n'),
                        b'r' => out.push(b'\r'),
                        b't' => out.push(b'\t'),
                        b'u' => {
                            let unit = self.hex4(self.i).ok_or(())?;
                            self.i += 4;
                            let mut code = unit as u32;
                            if (0xd800..0xdc00).contains(&unit) && self.b.get(self.i) == Some(&b'\\') && self.b.get(self.i + 1) == Some(&b'u') {
                                if let Some(low) = self.hex4(self.i + 2) {
                                    if (0xdc00..0xe000).contains(&low) {
                                        code = 0x10000 + ((unit as u32 - 0xd800) << 10) + (low as u32 - 0xdc00);
                                        self.i += 6;
                                    }
                                }
                            }
                            push_code_point(&mut out, code);
                        }
                        _ => return Err(()),
                    }
                }
                _ => {
                    out.push(c);
                    self.i += 1;
                }
            }
        }
    }
    fn number(&mut self) -> Result<f64, ()> {
        let start = self.i;
        if self.at() == b'-' {
            self.i += 1;
        }
        match self.at() {
            b'0' => self.i += 1,
            b'1'..=b'9' => {
                while self.at().is_ascii_digit() {
                    self.i += 1;
                }
            }
            _ => return Err(()),
        }
        if self.at() == b'.' {
            self.i += 1;
            if !self.at().is_ascii_digit() {
                return Err(());
            }
            while self.at().is_ascii_digit() {
                self.i += 1;
            }
        }
        if matches!(self.at(), b'e' | b'E') {
            self.i += 1;
            if matches!(self.at(), b'+' | b'-') {
                self.i += 1;
            }
            if !self.at().is_ascii_digit() {
                return Err(());
            }
            while self.at().is_ascii_digit() {
                self.i += 1;
            }
        }
        std::str::from_utf8(&self.b[start..self.i]).map_err(|_| ())?.parse::<f64>().map_err(|_| ())
    }
    fn literal(&mut self, word: &[u8], value: Value) -> Result<Value, ()> {
        if self.b.get(self.i..self.i + word.len()) == Some(word) {
            self.i += word.len();
            Ok(value)
        } else {
            Err(())
        }
    }
    fn key(&mut self) -> Result<Str, ()> {
        if self.at() != b'"' {
            return Err(());
        }
        let key = self.string()?;
        self.ws();
        if self.at() != b':' {
            return Err(());
        }
        self.i += 1;
        self.ws();
        Ok(key)
    }
}

pub fn push_code_point(out: &mut Vec<u8>, code: u32) {
    // Generalized UTF-8: surrogate code points get the same three-byte form as other BMP characters.
    if code < 0x80 {
        out.push(code as u8);
    } else if code < 0x800 {
        out.extend([0xc0 | (code >> 6) as u8, 0x80 | (code & 0x3f) as u8]);
    } else if code < 0x10000 {
        out.extend([0xe0 | (code >> 12) as u8, 0x80 | ((code >> 6) & 0x3f) as u8, 0x80 | (code & 0x3f) as u8]);
    } else {
        out.extend([0xf0 | (code >> 18) as u8, 0x80 | ((code >> 12) & 0x3f) as u8, 0x80 | ((code >> 6) & 0x3f) as u8, 0x80 | (code & 0x3f) as u8]);
    }
}

/// Parses JSON text as JSON.parse does. Nesting is handled with an explicit stack, so depth is unbounded.
pub fn parse(b: &'static [u8]) -> Result<Value, ()> {
    let mut p = Parser { b, i: 0 };
    let mut stack: Vec<Frame> = Vec::new();
    p.ws();
    loop {
        let mut value = match p.at() {
            b'{' => {
                p.i += 1;
                p.ws();
                if p.at() == b'}' {
                    p.i += 1;
                    Value::Obj(Vec::new())
                } else {
                    let key = p.key()?;
                    stack.push(Frame::Obj { entries: Vec::new(), key, index: None });
                    continue;
                }
            }
            b'[' => {
                p.i += 1;
                p.ws();
                if p.at() == b']' {
                    p.i += 1;
                    Value::Arr(Vec::new())
                } else {
                    stack.push(Frame::Arr(Vec::new()));
                    continue;
                }
            }
            b'"' => Value::Str(p.string()?),
            b't' => p.literal(b"true", Value::Bool(true))?,
            b'f' => p.literal(b"false", Value::Bool(false))?,
            b'n' => p.literal(b"null", Value::Null)?,
            b'-' | b'0'..=b'9' => Value::Num(p.number()?),
            _ => return Err(()),
        };
        // Attach the value to its parent, closing every container that ends here.
        loop {
            p.ws();
            match stack.last_mut() {
                None => return if p.i == b.len() { Ok(value) } else { Err(()) },
                Some(Frame::Arr(items)) => {
                    items.push(value);
                    match p.at() {
                        b',' => {
                            p.i += 1;
                            p.ws();
                            break;
                        }
                        b']' => {
                            p.i += 1;
                            let Some(Frame::Arr(items)) = stack.pop() else { unreachable!() };
                            value = Value::Arr(items);
                        }
                        _ => return Err(()),
                    }
                }
                Some(Frame::Obj { entries, key, index }) => {
                    let k = std::mem::take(key);
                    insert(entries, index, k, value);
                    match p.at() {
                        b',' => {
                            p.i += 1;
                            p.ws();
                            *key = p.key()?;
                            break;
                        }
                        b'}' => {
                            p.i += 1;
                            let Some(Frame::Obj { entries, .. }) = stack.pop() else { unreachable!() };
                            value = finish_object(entries);
                        }
                        _ => return Err(()),
                    }
                }
            }
        }
    }
}

/// Number to text as JavaScript's Number.prototype.toString does.
pub fn number_text(x: f64, out: &mut Vec<u8>) {
    if x.is_nan() {
        out.extend(b"NaN");
        return;
    }
    if x.is_infinite() {
        out.extend(if x > 0.0 { &b"Infinity"[..] } else { &b"-Infinity"[..] });
        return;
    }
    if x == 0.0 {
        out.push(b'0');
        return;
    }
    if x < 0.0 {
        out.push(b'-');
    }
    let text = format!("{:e}", x.abs());
    let (mantissa, exponent) = text.split_once('e').unwrap();
    let digits: Vec<u8> = mantissa.bytes().filter(|&c| c != b'.').collect();
    let k = digits.len() as i32;
    let n = exponent.parse::<i32>().unwrap() + 1;
    if k <= n && n <= 21 {
        out.extend(&digits);
        out.extend(std::iter::repeat(b'0').take((n - k) as usize));
    } else if 0 < n && n <= 21 {
        out.extend(&digits[..n as usize]);
        out.push(b'.');
        out.extend(&digits[n as usize..]);
    } else if -6 < n && n <= 0 {
        out.extend(b"0.");
        out.extend(std::iter::repeat(b'0').take((-n) as usize));
        out.extend(&digits);
    } else {
        out.push(digits[0]);
        if k > 1 {
            out.push(b'.');
            out.extend(&digits[1..]);
        }
        out.push(b'e');
        out.push(if n - 1 >= 0 { b'+' } else { b'-' });
        out.extend((n - 1).abs().to_string().bytes());
    }
}

/// Number as JSON.stringify writes it: non-finite values become null.
pub fn write_number(x: f64, out: &mut Vec<u8>) {
    if x.is_finite() { number_text(x, out) } else { out.extend(b"null") }
}

const HEX: &[u8; 16] = b"0123456789abcdef";

// Bytes that start an escape: control characters, quote, backslash, and 0xED (which leads a lone surrogate).
static SPECIAL: [bool; 256] = {
    let mut table = [false; 256];
    let mut c = 0;
    while c < 0x20 {
        table[c] = true;
        c += 1;
    }
    table[b'"' as usize] = true;
    table[b'\\' as usize] = true;
    table[0xed] = true;
    table
};

/// A string literal as JSON.stringify writes it, including \u escapes for lone surrogates.
pub fn write_string(s: &[u8], out: &mut Vec<u8>) {
    out.reserve(s.len() + 2);
    out.push(b'"');
    let mut run = 0;
    let mut i = 0;
    while i < s.len() {
        let c = s[i];
        if !SPECIAL[c as usize] {
            i += 1;
            continue;
        }
        let escape: &[u8] = match c {
            b'"' => b"\\\"",
            b'\\' => b"\\\\",
            8 => b"\\b",
            12 => b"\\f",
            b'\n' => b"\\n",
            b'\r' => b"\\r",
            b'\t' => b"\\t",
            _ => b"",
        };
        if c == 0xed && !(i + 1 < s.len() && s[i + 1] >= 0xa0) {
            i += 1;
            continue;
        }
        out.extend(&s[run..i]);
        if !escape.is_empty() {
            out.extend(escape);
            i += 1;
        } else if c < 0x20 {
            out.extend([b'\\', b'u', b'0', b'0', HEX[(c >> 4) as usize], HEX[(c & 15) as usize]]);
            i += 1;
        } else {
            let unit = ((c as u32 & 0x0f) << 12) | ((s[i + 1] as u32 & 0x3f) << 6) | (s[i + 2] as u32 & 0x3f);
            out.extend(b"\\u");
            for shift in [12, 8, 4, 0] {
                out.push(HEX[((unit >> shift) & 15) as usize]);
            }
            i += 3;
        }
        run = i;
    }
    out.extend(&s[run..]);
    out.push(b'"');
}

/// JSON.stringify(value) with JavaScript key order.
pub fn write_value(v: &Value, out: &mut Vec<u8>) {
    match v {
        Value::Null => out.extend(b"null"),
        Value::Bool(b) => out.extend(if *b { &b"true"[..] } else { &b"false"[..] }),
        Value::Num(n) => write_number(*n, out),
        Value::Str(s) => write_string(s, out),
        Value::Arr(items) => {
            out.push(b'[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(b',');
                }
                write_value(item, out);
            }
            out.push(b']');
        }
        Value::Obj(entries) => {
            out.push(b'{');
            for (i, (k, item)) in entries.iter().enumerate() {
                if i > 0 {
                    out.push(b',');
                }
                write_string(k, out);
                out.push(b':');
                write_value(item, out);
            }
            out.push(b'}');
        }
    }
}

/// UTF-16 code units of a WTF-8 string, for JavaScript's default string ordering.
pub fn utf16_units(s: &[u8]) -> impl Iterator<Item = u16> + '_ {
    let mut i = 0;
    let mut pending: Option<u16> = None;
    std::iter::from_fn(move || {
        if let Some(low) = pending.take() {
            return Some(low);
        }
        let c = *s.get(i)? as u32;
        let (code, len) = if c < 0x80 {
            (c, 1)
        } else if c < 0xe0 {
            (((c & 0x1f) << 6) | (s[i + 1] as u32 & 0x3f), 2)
        } else if c < 0xf0 {
            (((c & 0x0f) << 12) | ((s[i + 1] as u32 & 0x3f) << 6) | (s[i + 2] as u32 & 0x3f), 3)
        } else {
            (((c & 0x07) << 18) | ((s[i + 1] as u32 & 0x3f) << 12) | ((s[i + 2] as u32 & 0x3f) << 6) | (s[i + 3] as u32 & 0x3f), 4)
        };
        i += len;
        if code >= 0x10000 {
            let v = code - 0x10000;
            pending = Some(0xdc00 + (v & 0x3ff) as u16);
            Some(0xd800 + (v >> 10) as u16)
        } else {
            Some(code as u16)
        }
    })
}

pub fn js_cmp(a: &[u8], b: &[u8]) -> Ordering {
    utf16_units(a).cmp(utf16_units(b))
}

/// JSON text with object keys sorted at every level, as the JavaScript canonicalJson writes it.
pub fn write_canonical(v: &Value, out: &mut Vec<u8>) {
    match v {
        Value::Arr(items) => {
            out.push(b'[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(b',');
                }
                write_canonical(item, out);
            }
            out.push(b']');
        }
        Value::Obj(entries) => {
            let mut order: Vec<&(Str, Value)> = entries.iter().collect();
            if order.iter().any(|(k, _)| k.iter().any(|&c| c >= 0xee)) {
                order.sort_by(|a, b| js_cmp(&a.0, &b.0));
            } else {
                // Below U+E000, UTF-8 byte order equals UTF-16 code unit order.
                order.sort_by(|a, b| a.0.cmp(&b.0));
            }
            out.push(b'{');
            for (i, (k, item)) in order.into_iter().enumerate() {
                if i > 0 {
                    out.push(b',');
                }
                write_string(k, out);
                out.push(b':');
                write_canonical(item, out);
            }
            out.push(b'}');
        }
        other => write_value(other, out),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(x: f64) -> String {
        let mut out = Vec::new();
        number_text(x, &mut out);
        String::from_utf8(out).unwrap()
    }

    #[test]
    fn numbers_print_as_javascript_does() {
        for (value, expected) in [(0.0, "0"), (-0.0, "0"), (1.0, "1"), (-12.5, "-12.5"), (0.1 + 0.2, "0.30000000000000004"),
            (1e21, "1e+21"), (1e20, "100000000000000000000"), (1.5e-7, "1.5e-7"), (0.000001, "0.000001"), (123.456e5, "12345600"),
            (2.5e-321, "2.5e-321"), (f64::MAX, "1.7976931348623157e+308"), (9007199254740991.0, "9007199254740991")] {
            assert_eq!(text(value), expected);
        }
    }

    #[test]
    fn parse_keeps_javascript_key_order_and_last_duplicate() {
        let value = parse(b"{\"b\":1,\"10\":2,\"a\":3,\"2\":4,\"b\":5,\"4294967295\":6}").unwrap();
        let mut out = Vec::new();
        write_value(&value, &mut out);
        assert_eq!(out, b"{\"2\":4,\"10\":2,\"b\":5,\"a\":3,\"4294967295\":6}");
        let mut canonical = Vec::new();
        write_canonical(&value, &mut canonical);
        assert_eq!(canonical, b"{\"10\":2,\"2\":4,\"4294967295\":6,\"a\":3,\"b\":5}");
    }

    #[test]
    fn strings_round_trip_with_javascript_escapes() {
        let value = parse(b"[\"\\ud83d\\ude00\\ud800\\u0001\\u2028\\\"\\/\"]").unwrap();
        let mut out = Vec::new();
        write_value(&value, &mut out);
        assert_eq!(String::from_utf8(out).unwrap(), "[\"😀\\ud800\\u0001\u{2028}\\\"/\"]");
        for bad in [&b"[01]"[..], b"[1.]", b"{\"a\" 1}", b"[\"\x01\"]", b"tru", b"[1,]", b"\"\\x\"", b"1 2"] {
            assert!(parse(bad).is_err(), "{:?}", String::from_utf8_lossy(bad));
        }
        // Deep nesting is parsed without recursion (and rejected here only because it never closes).
        assert!(parse(Box::leak(b"[".repeat(100_000).into_boxed_slice())).is_err());
    }
}
