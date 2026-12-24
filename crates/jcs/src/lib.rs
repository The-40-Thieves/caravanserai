//! Plain JSON and RFC 8785 canonical bytes for caravanserai (spec/v1.md section 3).
//!
//! * [`parse`] reads raw bytes and refuses anything that is not plain JSON
//!   except the integer range: bad syntax, invalid UTF-8, duplicate member
//!   names, lone surrogates, nesting deeper than [`MAX_DEPTH`] and numbers
//!   that overflow to infinity.
//! * [`check_plain`] adds the integer range rule (and re-checks depth,
//!   duplicates and finiteness for values built in code).
//! * [`parse_plain`] is both, which is what a host runs on raw input.
//! * [`parse_bounded`] is [`parse`] for input with a size limit: it stops once
//!   the canonical form has to exceed the limit.
//! * [`canonicalize`] produces the RFC 8785 (JCS) serialization.
//!
//! No dependencies. Conformance is checked against the shared vectors in
//! `spec/vectors` (THE-1932).

#![forbid(unsafe_code)]

use std::cmp::Ordering;
use std::collections::HashSet;
use std::fmt::Write as _;

/// Deepest allowed nesting. The outermost object or array is depth 1.
pub const MAX_DEPTH: usize = 32;

/// 2^53 - 1. Numbers with no fractional part must lie within plus or minus this.
pub const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// A JSON value. Objects keep members in input order; canonicalization sorts them.
#[derive(Debug, Clone, PartialEq)]
pub enum Value {
    Null,
    Bool(bool),
    Number(f64),
    String(String),
    Array(Vec<Value>),
    Object(Vec<(String, Value)>),
}

/// Why input is not plain JSON. Every reason is the wire error `not_plain_json`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    Syntax,
    InvalidUtf8,
    DuplicateName,
    LoneSurrogate,
    TooDeep,
    NotFinite,
    IntegerOutOfRange,
}

impl Refusal {
    /// The reason string used in `spec/vectors/plain.json`.
    pub fn as_str(self) -> &'static str {
        match self {
            Refusal::Syntax => "syntax",
            Refusal::InvalidUtf8 => "invalid_utf8",
            Refusal::DuplicateName => "duplicate_name",
            Refusal::LoneSurrogate => "lone_surrogate",
            Refusal::TooDeep => "too_deep",
            Refusal::NotFinite => "not_finite",
            Refusal::IntegerOutOfRange => "integer_out_of_range",
        }
    }
}

impl std::fmt::Display for Refusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

impl std::error::Error for Refusal {}

/// Parse raw JSON bytes, then apply [`check_plain`].
pub fn parse_plain(bytes: &[u8]) -> Result<Value, Refusal> {
    parse_plain_within(bytes, MAX_DEPTH)
}

/// [`parse_plain`] with another nesting limit, for a container that wraps
/// plain JSON in a few levels of its own (a federation frame, section 3.1).
pub fn parse_plain_within(bytes: &[u8], max_depth: usize) -> Result<Value, Refusal> {
    let v = parse_within(bytes, max_depth)?;
    check(&v, 1, max_depth)?;
    Ok(v)
}

/// Parse raw JSON bytes (RFC 8259 grammar, UTF-8, no byte order mark).
/// Does not apply the integer range rule; see [`parse_plain`].
pub fn parse(bytes: &[u8]) -> Result<Value, Refusal> {
    parse_within(bytes, MAX_DEPTH)
}

/// Why [`parse_bounded`] gave no value.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Bounded {
    /// Not plain JSON, found before the limit was reached.
    NotPlain(Refusal),
    /// The value's canonical form has to be longer than the limit.
    TooLarge,
}

/// [`parse`], giving up as soon as the canonical form of what was read has to
/// exceed `max_canonical` bytes. A value holds many times its text in memory,
/// so a limit checked only after parsing does not bound the memory used.
///
/// Whitespace and escapes that canonicalization drops do not count, so any
/// text whose canonical form fits is parsed. A fault before the point where
/// the limit is passed is reported as that fault, the integer range rule
/// included; [`check_plain`] still applies to a returned value.
pub fn parse_bounded(bytes: &[u8], max_canonical: usize) -> Result<Value, Bounded> {
    let text = std::str::from_utf8(bytes).map_err(|_| Bounded::NotPlain(Refusal::InvalidUtf8))?;
    let mut p = Parser::new(text, MAX_DEPTH);
    p.left = Some(max_canonical);
    p.document().map_err(|e| match (p.over, p.out_of_range) {
        (true, false) => Bounded::TooLarge,
        (true, true) => Bounded::NotPlain(Refusal::IntegerOutOfRange),
        (false, _) => Bounded::NotPlain(e),
    })
}

fn parse_within(bytes: &[u8], max: usize) -> Result<Value, Refusal> {
    let text = std::str::from_utf8(bytes).map_err(|_| Refusal::InvalidUtf8)?;
    Parser::new(text, max).document()
}

struct Parser<'a> {
    s: &'a [u8],
    text: &'a str,
    i: usize,
    /// Deepest allowed nesting.
    max: usize,
    /// Canonical bytes the rest of the value may still take, when bounded.
    left: Option<usize>,
    /// The value passed its bound: the error that ended the parse is not a
    /// fault of the input.
    over: bool,
    /// A bounded parse read an integer outside the safe range.
    out_of_range: bool,
}

impl<'a> Parser<'a> {
    fn new(text: &'a str, max: usize) -> Self {
        Parser {
            s: text.as_bytes(),
            text,
            i: 0,
            max,
            left: None,
            over: false,
            out_of_range: false,
        }
    }

    fn document(&mut self) -> Result<Value, Refusal> {
        self.ws();
        let v = self.value(1)?;
        self.ws();
        if self.i != self.s.len() {
            return Err(Refusal::Syntax);
        }
        Ok(v)
    }

    /// Count `n` canonical bytes of what was just read. Past the bound the
    /// parse ends; `over` tells [`parse_bounded`] why.
    fn spend(&mut self, n: usize) -> Result<(), Refusal> {
        if let Some(left) = &mut self.left {
            match left.checked_sub(n) {
                Some(rest) => *left = rest,
                None => {
                    self.over = true;
                    return Err(Refusal::Syntax);
                }
            }
        }
        Ok(())
    }

    fn peek(&self) -> Option<u8> {
        self.s.get(self.i).copied()
    }

    fn ws(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.i += 1;
        }
    }

    fn eat(&mut self, b: u8) -> Result<(), Refusal> {
        if self.peek() == Some(b) {
            self.i += 1;
            Ok(())
        } else {
            Err(Refusal::Syntax)
        }
    }

    fn lit(&mut self, word: &[u8], v: Value) -> Result<Value, Refusal> {
        if self.s[self.i..].starts_with(word) {
            self.i += word.len();
            self.spend(word.len())?;
            Ok(v)
        } else {
            Err(Refusal::Syntax)
        }
    }

    /// `depth` is the depth a container starting here would have.
    fn value(&mut self, depth: usize) -> Result<Value, Refusal> {
        match self.peek().ok_or(Refusal::Syntax)? {
            b'{' => self.object(depth),
            b'[' => self.array(depth),
            b'"' => Ok(Value::String(self.string()?)),
            b't' => self.lit(b"true", Value::Bool(true)),
            b'f' => self.lit(b"false", Value::Bool(false)),
            b'n' => self.lit(b"null", Value::Null),
            b'-' | b'0'..=b'9' => self.number(),
            _ => Err(Refusal::Syntax),
        }
    }

    fn array(&mut self, depth: usize) -> Result<Value, Refusal> {
        if depth > self.max {
            return Err(Refusal::TooDeep);
        }
        self.i += 1;
        self.spend(2)?; // both brackets
        let mut items = Vec::new();
        self.ws();
        if self.peek() == Some(b']') {
            self.i += 1;
            return Ok(Value::Array(items));
        }
        loop {
            self.ws();
            items.push(self.value(depth + 1)?);
            self.ws();
            match self.peek() {
                Some(b',') => {
                    self.i += 1;
                    self.spend(1)?;
                }
                Some(b']') => {
                    self.i += 1;
                    return Ok(Value::Array(items));
                }
                _ => return Err(Refusal::Syntax),
            }
        }
    }

    fn object(&mut self, depth: usize) -> Result<Value, Refusal> {
        if depth > self.max {
            return Err(Refusal::TooDeep);
        }
        self.i += 1;
        self.spend(2)?; // both braces
        let mut members = Vec::new();
        let mut names = HashSet::new();
        self.ws();
        if self.peek() == Some(b'}') {
            self.i += 1;
            return Ok(Value::Object(members));
        }
        loop {
            self.ws();
            if self.peek() != Some(b'"') {
                return Err(Refusal::Syntax);
            }
            let name = self.string()?;
            if !names.insert(name.clone()) {
                return Err(Refusal::DuplicateName);
            }
            self.ws();
            self.eat(b':')?;
            self.spend(1)?;
            self.ws();
            let v = self.value(depth + 1)?;
            members.push((name, v));
            self.ws();
            match self.peek() {
                Some(b',') => {
                    self.i += 1;
                    self.spend(1)?;
                }
                Some(b'}') => {
                    self.i += 1;
                    return Ok(Value::Object(members));
                }
                _ => return Err(Refusal::Syntax),
            }
        }
    }

    fn hex4(&mut self) -> Result<u32, Refusal> {
        let h = self.s.get(self.i..self.i + 4).ok_or(Refusal::Syntax)?;
        let mut n = 0u32;
        for &c in h {
            n = n * 16 + (c as char).to_digit(16).ok_or(Refusal::Syntax)?;
        }
        self.i += 4;
        Ok(n)
    }

    fn string(&mut self) -> Result<String, Refusal> {
        self.i += 1; // opening quote
        self.spend(2)?; // both quotes
        let mut out = String::new();
        loop {
            let start = self.i;
            while let Some(c) = self.peek() {
                if c == b'"' || c == b'\\' || c < 0x20 {
                    break;
                }
                self.i += 1;
            }
            self.spend(self.i - start)?;
            out.push_str(&self.text[start..self.i]);
            match self.peek().ok_or(Refusal::Syntax)? {
                b'"' => {
                    self.i += 1;
                    return Ok(out);
                }
                b'\\' => {
                    self.i += 1;
                    let e = self.peek().ok_or(Refusal::Syntax)?;
                    self.i += 1;
                    let c = match e {
                        b'"' => '"',
                        b'\\' => '\\',
                        b'/' => '/',
                        b'b' => '\u{8}',
                        b'f' => '\u{c}',
                        b'n' => '\n',
                        b'r' => '\r',
                        b't' => '\t',
                        b'u' => {
                            let u = self.hex4()?;
                            let c = match u {
                                0xD800..=0xDBFF => {
                                    if !self.s[self.i..].starts_with(b"\\u") {
                                        return Err(Refusal::LoneSurrogate);
                                    }
                                    self.i += 2;
                                    let lo = self.hex4()?;
                                    if !(0xDC00..=0xDFFF).contains(&lo) {
                                        return Err(Refusal::LoneSurrogate);
                                    }
                                    0x10000 + ((u - 0xD800) << 10) + (lo - 0xDC00)
                                }
                                0xDC00..=0xDFFF => return Err(Refusal::LoneSurrogate),
                                _ => u,
                            };
                            char::from_u32(c).ok_or(Refusal::LoneSurrogate)?
                        }
                        _ => return Err(Refusal::Syntax),
                    };
                    self.spend(escaped_len(c))?;
                    out.push(c);
                }
                _ => return Err(Refusal::Syntax), // raw control character
            }
        }
    }

    fn digits(&mut self) -> usize {
        let start = self.i;
        while matches!(self.peek(), Some(b'0'..=b'9')) {
            self.i += 1;
        }
        self.i - start
    }

    fn number(&mut self) -> Result<Value, Refusal> {
        let start = self.i;
        if self.peek() == Some(b'-') {
            self.i += 1;
        }
        match self.peek() {
            Some(b'0') => {
                self.i += 1;
                if matches!(self.peek(), Some(b'0'..=b'9')) {
                    return Err(Refusal::Syntax);
                }
            }
            Some(b'1'..=b'9') => {
                self.digits();
            }
            _ => return Err(Refusal::Syntax),
        }
        if self.peek() == Some(b'.') {
            self.i += 1;
            if self.digits() == 0 {
                return Err(Refusal::Syntax);
            }
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.i += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.i += 1;
            }
            if self.digits() == 0 {
                return Err(Refusal::Syntax);
            }
        }
        // Rust's float parsing is correctly rounded, as RFC 8785 requires of the input side.
        let x: f64 = self.text[start..self.i]
            .parse()
            .map_err(|_| Refusal::Syntax)?;
        if !x.is_finite() {
            return Err(Refusal::NotFinite);
        }
        if self.left.is_some() {
            let whole = x.fract() == 0.0;
            self.out_of_range |= whole && x.abs() > MAX_SAFE_INTEGER;
            // A safe integer is written as its digits; only others need the
            // full number form to be measured.
            let len = if whole && x.abs() <= MAX_SAFE_INTEGER {
                (x as i64).to_string().len()
            } else {
                format_number(x).map_or(1, |s| s.len())
            };
            self.spend(len)?;
        }
        Ok(Value::Number(x))
    }
}

/// The rules of spec/v1.md section 3.1 that a parsed value can still break:
/// integer range, finiteness, depth and duplicate names. Lone surrogates
/// cannot occur in a Rust `String`.
pub fn check_plain(v: &Value) -> Result<(), Refusal> {
    check(v, 1, MAX_DEPTH)
}

fn check(v: &Value, depth: usize, max: usize) -> Result<(), Refusal> {
    match v {
        Value::Number(x) => {
            if !x.is_finite() {
                Err(Refusal::NotFinite)
            } else if x.fract() == 0.0 && x.abs() > MAX_SAFE_INTEGER {
                Err(Refusal::IntegerOutOfRange)
            } else {
                Ok(())
            }
        }
        Value::Array(items) => {
            if depth > max {
                return Err(Refusal::TooDeep);
            }
            items.iter().try_for_each(|i| check(i, depth + 1, max))
        }
        Value::Object(members) => {
            if depth > max {
                return Err(Refusal::TooDeep);
            }
            let mut names = HashSet::new();
            for (k, v) in members {
                if !names.insert(k.as_str()) {
                    return Err(Refusal::DuplicateName);
                }
                check(v, depth + 1, max)?;
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

/// RFC 8785 canonical serialization. Fails only on a non-finite number or a
/// duplicate member name, neither of which [`parse`] can produce.
pub fn canonicalize(v: &Value) -> Result<String, Refusal> {
    let mut out = String::new();
    write_value(v, &mut out)?;
    Ok(out)
}

fn write_value(v: &Value, out: &mut String) -> Result<(), Refusal> {
    match v {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(x) => out.push_str(&format_number(*x).ok_or(Refusal::NotFinite)?),
        Value::String(s) => write_string(s, out),
        Value::Array(items) => {
            out.push('[');
            for (n, item) in items.iter().enumerate() {
                if n > 0 {
                    out.push(',');
                }
                write_value(item, out)?;
            }
            out.push(']');
        }
        Value::Object(members) => {
            let mut sorted: Vec<&(String, Value)> = members.iter().collect();
            sorted.sort_by(|a, b| utf16_cmp(&a.0, &b.0));
            if sorted.windows(2).any(|w| w[0].0 == w[1].0) {
                return Err(Refusal::DuplicateName);
            }
            out.push('{');
            for (n, (k, v)) in sorted.into_iter().enumerate() {
                if n > 0 {
                    out.push(',');
                }
                write_string(k, out);
                out.push(':');
                write_value(v, out)?;
            }
            out.push('}');
        }
    }
    Ok(())
}

/// Member name order: UTF-16 code units, as RFC 8785 section 3.2.3 requires.
pub fn utf16_cmp(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

fn write_string(s: &str, out: &mut String) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{8}' => out.push_str("\\b"),
            '\t' => out.push_str("\\t"),
            '\n' => out.push_str("\\n"),
            '\u{c}' => out.push_str("\\f"),
            '\r' => out.push_str("\\r"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

/// The bytes `write_string` writes for `c`.
fn escaped_len(c: char) -> usize {
    match c {
        '"' | '\\' | '\u{8}' | '\t' | '\n' | '\u{c}' | '\r' => 2,
        c if (c as u32) < 0x20 => 6,
        c => c.len_utf8(),
    }
}

/// ECMAScript `Number.prototype.toString` for a finite double, which is the
/// number form RFC 8785 requires. `-0` gives `"0"`. `None` for NaN or infinity.
pub fn format_number(x: f64) -> Option<String> {
    if !x.is_finite() {
        return None;
    }
    if x == 0.0 {
        return Some("0".to_owned());
    }
    // `{:e}` gives the shortest digits that round-trip, closest to the value:
    // the digits ECMAScript's algorithm picks. Only the layout differs.
    let sci = format!("{:e}", x.abs());
    let (mantissa, exp) = sci.split_once('e')?;
    let digits: String = mantissa.chars().filter(|c| *c != '.').collect();
    let n = exp.parse::<i32>().ok()? + 1; // value = 0.digits * 10^n
    let (digits, n) = even_on_tie(x.abs(), digits, n);
    let k = digits.len() as i32;

    let mut out = String::new();
    if x < 0.0 {
        out.push('-');
    }
    if k <= n && n <= 21 {
        out.push_str(&digits);
        out.extend(std::iter::repeat_n('0', (n - k) as usize));
    } else if 0 < n && n <= 21 {
        out.push_str(&digits[..n as usize]);
        out.push('.');
        out.push_str(&digits[n as usize..]);
    } else if -6 < n && n <= 0 {
        out.push_str("0.");
        out.extend(std::iter::repeat_n('0', (-n) as usize));
        out.push_str(&digits);
    } else {
        let e = n - 1;
        out.push_str(&digits[..1]);
        if k > 1 {
            out.push('.');
            out.push_str(&digits[1..]);
        }
        let _ = write!(out, "e{}{}", if e < 0 { '-' } else { '+' }, e.abs());
    }
    Some(out)
}

/// ECMAScript breaks an exact tie between two shortest digit strings by
/// taking the one whose last digit is even; Rust's formatter rounds the tie
/// up. A tie happens only when the double's exact decimal value has one more
/// significant digit than the shortest form and that digit is 5.
fn even_on_tie(a: f64, digits: String, n: i32) -> (String, i32) {
    // Cheap filter first. A tie's exact value is the k shortest digits, a 5,
    // then zeros forever, so printed to 17 more digits it still shows a 5
    // followed by 17 zeros. A double that merely rounds to a 5 at that place
    // shows nonzero digits there, so it skips the exact expansion below.
    let k = digits.len();
    let wider = format!("{a:.prec$e}", prec = k + 17);
    let tail_is_tie = wider.split_once('e').is_some_and(|(m, _)| {
        let sig: Vec<u8> = m.bytes().filter(|b| *b != b'.').collect();
        sig.get(k) == Some(&b'5') && sig[k + 1..].iter().all(|b| *b == b'0')
    });
    if !tail_is_tie {
        return (digits, n);
    }
    #[cfg(test)]
    tests::EXACT_EXPANSIONS.with(|c| c.set(c.get() + 1));
    let exact = format!("{a:.1100e}"); // every finite double is exact within 1100 digits
    let Some((m, e)) = exact.split_once('e') else {
        return (digits, n);
    };
    let Ok(e) = e.parse::<i32>() else {
        return (digits, n);
    };
    let exact_digits: String = m.chars().filter(|c| *c != '.').collect();
    let exact_digits = exact_digits.trim_end_matches('0');
    if exact_digits.len() < 2 || !exact_digits.ends_with('5') {
        return (digits, n);
    }
    let lo = exact_digits[..exact_digits.len() - 1].to_owned();
    let (lo, lo_n) = (lo.trim_end_matches('0').to_owned(), e + 1);
    let (hi, hi_n) = increment(&exact_digits[..exact_digits.len() - 1], e + 1);
    let is_ours = |d: &str, nn: i32| d == digits && nn == n;
    if !is_ours(&lo, lo_n) && !is_ours(&hi, hi_n) {
        return (digits, n);
    }
    let round_trips = |d: &str, nn: i32| format!("0.{d}e{nn}").parse::<f64>().ok() == Some(a);
    let candidates: Vec<(String, i32)> = [(lo, lo_n), (hi, hi_n)]
        .into_iter()
        .filter(|(d, nn)| d.len() == k && round_trips(d, *nn))
        .collect();
    if candidates.len() == 2 {
        let even = |d: &str| (d.as_bytes()[d.len() - 1] - b'0').is_multiple_of(2);
        if let Some(c) = candidates.into_iter().find(|(d, _)| even(d)) {
            return c;
        }
    }
    (digits, n)
}

/// Adds one unit in the last place to a digit string; returns trimmed digits and the new n.
fn increment(d: &str, n: i32) -> (String, i32) {
    let mut b = d.as_bytes().to_vec();
    let mut i = b.len();
    loop {
        if i == 0 {
            b.insert(0, b'1');
            let s = String::from_utf8(b).unwrap_or_default();
            return (s.trim_end_matches('0').to_owned(), n + 1);
        }
        i -= 1;
        if b[i] == b'9' {
            b[i] = b'0';
        } else {
            b[i] += 1;
            break;
        }
    }
    let s = String::from_utf8(b).unwrap_or_default();
    (s.trim_end_matches('0').to_owned(), n)
}

#[cfg(test)]
mod tests {
    thread_local! {
        /// How many numbers reached the 1100-digit expansion in `even_on_tie`.
        pub(super) static EXACT_EXPANSIONS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    }

    /// Ordinary doubles must not pay for the exact expansion: only real ties
    /// (and the rare double whose next 17 digits are 5 then zeros) may.
    #[test]
    fn exact_expansion_is_rare() {
        let mut state: u64 = 0x9E37_79B9_7F4A_7C15;
        let mut tested = 0;
        for _ in 0..20_000 {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            let x = f64::from_bits(state);
            if super::format_number(x).is_some() {
                tested += 1;
            }
        }
        let expansions = EXACT_EXPANSIONS.with(std::cell::Cell::get);
        assert!(tested > 19_000);
        assert!(
            expansions < 20,
            "{expansions} of {tested} numbers took the exact path"
        );
    }

    use super::*;

    #[test]
    fn numbers() {
        for (x, s) in [
            (0.0, "0"),
            (-0.0, "0"),
            (1e21, "1e+21"),
            (1e20, "100000000000000000000"),
            (1e-7, "1e-7"),
            (1e-6, "0.000001"),
            (f64::from_bits(0x4314_3ff3_c1cb_0959), "1424953923781206.2"), // exact tie, 1424953923781206.25
            (5e-324, "5e-324"),
            (123.456, "123.456"),
            (-1.5, "-1.5"),
        ] {
            assert_eq!(format_number(x).as_deref(), Some(s), "{x}");
        }
        assert_eq!(format_number(f64::NAN), None);
    }

    /// The bound is the canonical length exactly: one byte less stops the
    /// parse, whatever whitespace and escapes the text spends on top.
    #[test]
    fn a_bounded_parse_counts_canonical_bytes() {
        for text in [
            "null",
            " [ ] ",
            r#" { "b" : [ 1 , 2.50 , -0 , 1e21 , 1.5e-9, 9007199254740991 ] , "a" : { } } "#,
            r#"["\u0061\/\"\\\b\f\n\r\t\u0001\u001f\u007f", "é中😀", "\ud83d\ude00\uffff"]"#,
            r#"[true,false,null,[[[]]],{"":""}]"#,
            "[0.1,123456789.125,-1,100,5e-324,1e300]",
        ] {
            let value = parse(text.as_bytes()).unwrap();
            let len = canonicalize(&value).unwrap().len();
            assert_eq!(parse_bounded(text.as_bytes(), len), Ok(value), "{text}");
            let short = parse_bounded(text.as_bytes(), len - 1);
            let want = if text.contains("1e21") || text.contains("1e300") {
                Bounded::NotPlain(Refusal::IntegerOutOfRange)
            } else {
                Bounded::TooLarge
            };
            assert_eq!(short, Err(want), "{text}");
        }
    }

    #[test]
    fn a_bounded_parse_reports_a_fault_before_the_limit_and_stops_at_it() {
        let filler = "1,".repeat(1_000);
        for (text, want) in [
            // Before the limit: the fault.
            (r#"{"a":1,"a":[1"#.to_owned(), Refusal::DuplicateName),
            (format!(r#"["\ud800",{filler}"#), Refusal::LoneSurrogate),
            (format!("[1e300,{filler}1]"), Refusal::IntegerOutOfRange),
            (format!("[01,{filler}1]"), Refusal::Syntax),
        ] {
            assert_eq!(
                parse_bounded(text.as_bytes(), 100),
                Err(Bounded::NotPlain(want)),
                "{text}"
            );
        }
        // After it: nothing past the limit is read.
        for tail in ["]", "", r#"{"a":1,"a":1}]"#, "\u{1}"] {
            let text = format!("[{filler}{tail}");
            assert_eq!(
                parse_bounded(text.as_bytes(), 100),
                Err(Bounded::TooLarge),
                "{tail}"
            );
        }
    }

    #[test]
    fn noncharacters_are_valid_strings() {
        let text = r#"{"\ufdd0":"\ufffe\uffff\ud83f\udfff"}"#;
        let v = parse_plain(text.as_bytes()).unwrap();
        assert_eq!(
            canonicalize(&v).unwrap(),
            "{\"\u{fdd0}\":\"\u{fffe}\u{ffff}\u{1ffff}\"}"
        );
    }

    #[test]
    fn constructed_values() {
        let dup = Value::Object(vec![("a".into(), Value::Null), ("a".into(), Value::Null)]);
        assert_eq!(check_plain(&dup), Err(Refusal::DuplicateName));
        assert_eq!(canonicalize(&dup), Err(Refusal::DuplicateName));
        assert_eq!(
            canonicalize(&Value::Number(f64::INFINITY)),
            Err(Refusal::NotFinite)
        );
        let mut deep = Value::Array(vec![]);
        for _ in 0..MAX_DEPTH {
            deep = Value::Array(vec![deep]);
        }
        assert_eq!(check_plain(&deep), Err(Refusal::TooDeep));
    }
}
