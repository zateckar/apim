//! Owner-supplied patterns, matched in bounded time.
//!
//! `regress` backtracks, so one badly shaped pattern costs time that doubles with every character the
//! caller sends: `^(?:([a-z]+)+X)$` took 1.06 s on 26 characters (review 2026-12-23 §H2). The control
//! plane refuses such patterns when they are written, but an artifact published before it did is still
//! served, and refusing an artifact here would hold back the whole document, not one operation. So a
//! pattern whose backtracking could grow is run as a set of states instead, which reads each character
//! once however the pattern is shaped. `regress` still decides what one character matches.

use regress::Regex;

type Result<T> = std::result::Result<T, &'static str>;

/// Longer text matches no pattern. The same bound holds for a JSON string, a property name and an XML value.
pub(crate) const MAX_PATTERN_BYTES: usize = 4096;
const MAX_PATTERN_UNITS: usize = 200;
/// Steps after counted repetitions are written out. The control plane refuses a pattern over it
/// (`writtenSize` in `shared/policy.ts`), so only an artifact published before it did can carry one.
const MAX_PROGRAM: usize = 10_000;
/// How many ways a backtracking match may try at one start. An anchored pattern has one start, and any other
/// has one at every character: at 16,384 ways each, fourteen `[ab]?` before a `c` took half a second on one
/// value (review 2026-12-23, round 2).
const ANCHORED_WAYS: f64 = 262_144.0;
const FLOATING_WAYS: f64 = ANCHORED_WAYS / MAX_PATTERN_BYTES as f64;

pub(crate) struct Pattern(Engine);

enum Engine {
    Backtrack(Regex),
    Linear(Program),
    /// Too large, or built from a construct that needs backtracking (lookaround, a backreference). No text
    /// matches it: a value that cannot be checked in bounded time is refused, not passed.
    Refused,
}

impl Pattern {
    /// An ECMA-262 pattern with the `u` flag, as the compiled artifact carries it. One that is only a
    /// pattern without it, such as `\d{3}\-\d{4}`, is read without it: the control plane accepts those, and
    /// an artifact refused here holds back every other route as well (review 2026-12-23, round 3).
    pub(crate) fn compile(pattern: &str) -> Result<Self> {
        // The control plane lints the artifact before publishing it. The length bound also
        // applies to independently constructed artifacts read during development and tests.
        if pattern.encode_utf16().count() > MAX_PATTERN_UNITS {
            return Err("schema pattern exceeds the configured length limit");
        }
        Self::bounded(pattern, "u")
            .or_else(|()| Self::bounded(&without_needless_escapes(pattern), "u"))
            .or_else(|()| Self::bounded(pattern, ""))
            .map_err(|()| "invalid compiled ECMA-262 pattern")
    }

    /// A header or query check's pattern, which is written without the `u` flag. It meets a caller's
    /// text on every request, and `.*.*.*.*!` took 17 s on 300 characters (review 2026-12-23, round 2).
    pub(crate) fn compile_check(pattern: &str) -> Result<Self> {
        Self::bounded(pattern, "").map_err(|()| "invalid precondition pattern")
    }

    fn bounded(pattern: &str, flags: &'static str) -> std::result::Result<Self, ()> {
        let regex = Regex::with_flags(pattern, flags).map_err(|_| ())?;
        let mut parser = Parser {
            text: pattern.chars().collect(),
            at: 0,
            unicode: flags.contains('u'),
        };
        let Some(node) = parser
            .alternatives()
            .filter(|_| parser.at == parser.text.len())
        else {
            return Ok(Self(Engine::Refused));
        };
        let anchored = node.starts_at_the_beginning();
        let allowed = if anchored {
            ANCHORED_WAYS
        } else {
            FLOATING_WAYS
        };
        if node.ways() <= allowed {
            return Ok(Self(Engine::Backtrack(regex)));
        }
        Ok(Self(
            Program::new(&node, anchored, flags).map_or(Engine::Refused, Engine::Linear),
        ))
    }

    pub(crate) fn matches(&self, text: &str) -> bool {
        text.len() <= MAX_PATTERN_BYTES
            && match &self.0 {
                Engine::Backtrack(regex) => regex.find(text).is_some(),
                Engine::Linear(program) => program.matches(text),
                Engine::Refused => false,
            }
    }
}

/// The pattern without the backslashes that mean nothing and that the `u` flag forbids, such as the one in
/// `\-` outside a class. Read without the flag for their sake, `^\p{Lu}+\-$` asked for the letter p
/// (review 2026-12-23, round 4).
fn without_needless_escapes(pattern: &str) -> String {
    let mut out = String::with_capacity(pattern.len());
    let (mut class, mut text) = (false, pattern.chars());
    while let Some(c) = text.next() {
        match c {
            '\\' => {
                let Some(escaped) = text.next() else {
                    out.push(c);
                    break;
                };
                let needed = escaped.is_alphanumeric()
                    || "^$\\.*+?()[]{}|/".contains(escaped)
                    || (class && escaped == '-');
                if needed {
                    out.push(c);
                }
                out.push(escaped);
                continue;
            }
            '[' => class = true,
            ']' => class = false,
            _ => {}
        }
        out.push(c);
    }
    out
}

#[derive(Clone, Copy)]
enum Assertion {
    Start,
    End,
    WordBoundary(bool),
}

enum Node {
    /// The source of an expression that matches exactly one character.
    Character(String),
    Assert(Assertion),
    Sequence(Vec<Node>),
    Alternatives(Vec<Node>),
    Repeat {
        body: Box<Node>,
        minimum: u32,
        maximum: Option<u32>,
    },
}

impl Node {
    /// An upper bound on the ways a backtracking match can split one text over this node.
    fn ways(&self) -> f64 {
        match self {
            Self::Character(_) | Self::Assert(_) => 1.0,
            Self::Sequence(nodes) => nodes.iter().map(Self::ways).product(),
            Self::Alternatives(nodes) => nodes.iter().map(Self::ways).sum(),
            Self::Repeat {
                body,
                minimum,
                maximum,
            } => {
                let inner = body.ways();
                let longest = MAX_PATTERN_BYTES as f64;
                match maximum {
                    None if inner > 1.0 => f64::INFINITY,
                    None => longest,
                    Some(maximum) => {
                        let counts =
                            (f64::from(maximum.saturating_sub(*minimum)) + 1.0).min(longest);
                        inner.powf(f64::from(*maximum)) * counts
                    }
                }
            }
        }
    }

    fn starts_at_the_beginning(&self) -> bool {
        match self {
            Self::Assert(Assertion::Start) => true,
            Self::Sequence(nodes) => nodes.first().is_some_and(Self::starts_at_the_beginning),
            _ => false,
        }
    }
}

/// Reads the pattern `regress` has already accepted. `None` is a construct a set of states cannot run.
struct Parser {
    text: Vec<char>,
    at: usize,
    /// Without the `u` flag, `\p`, `\k` and a `\u` or `\x` with no digits stand for the letter itself.
    unicode: bool,
}

impl Parser {
    fn peek(&self) -> Option<char> {
        self.text.get(self.at).copied()
    }

    fn take(&mut self, expected: char) -> bool {
        let found = self.peek() == Some(expected);
        self.at += usize::from(found);
        found
    }

    fn alternatives(&mut self) -> Option<Node> {
        let mut branches = vec![self.sequence()?];
        while self.take('|') {
            branches.push(self.sequence()?);
        }
        Some(if branches.len() == 1 {
            branches.remove(0)
        } else {
            Node::Alternatives(branches)
        })
    }

    fn sequence(&mut self) -> Option<Node> {
        let mut nodes = Vec::new();
        while let Some(next) = self.peek().filter(|next| !matches!(next, '|' | ')')) {
            let node = self.term(next)?;
            nodes.push(self.repeated(node)?);
        }
        Some(Node::Sequence(nodes))
    }

    fn term(&mut self, next: char) -> Option<Node> {
        let start = self.at;
        self.at += 1;
        Some(match next {
            '^' => Node::Assert(Assertion::Start),
            '$' => Node::Assert(Assertion::End),
            '(' => {
                if self.take('?') {
                    let named = !self.take(':');
                    if named {
                        // `(?<name>` is an ordinary group; `(?=`, `(?!`, `(?<=` and `(?<!` look around.
                        if !self.take('<') || matches!(self.peek(), Some('=' | '!')) {
                            return None;
                        }
                        while !self.take('>') {
                            self.peek()?;
                            self.at += 1;
                        }
                    }
                }
                let body = self.alternatives()?;
                self.take(')').then_some(body)?
            }
            '[' => {
                while !self.take(']') {
                    self.at += if self.peek()? == '\\' { 2 } else { 1 };
                }
                self.character(start)
            }
            '\\' => return self.escape(start),
            _ => self.character(start),
        })
    }

    fn escape(&mut self, start: usize) -> Option<Node> {
        let kind = self.peek()?;
        self.at += 1;
        match kind {
            'b' | 'B' => return Some(Node::Assert(Assertion::WordBoundary(kind == 'b'))),
            '1'..='9' => return None,
            'k' if self.unicode || self.names_a_group() => return None,
            'c' => self.at += 1,
            'x' if self.unicode || self.hexadecimal(self.at, 2).is_some() => self.at += 2,
            'p' | 'P' if self.unicode => self.braces()?,
            // `regress` reads a code point in braces with the flag and without it.
            'u' if self.peek() == Some('{') => self.braces()?,
            'u' if self.unicode || self.hexadecimal(self.at, 4).is_some() => {
                let high = self.hexadecimal(self.at, 4)?;
                self.at += 4;
                // Two escapes that spell one character outside the basic plane.
                if (0xd800..0xdc00).contains(&high)
                    && self.text.get(self.at..self.at + 2) == Some(&['\\', 'u'])
                    && self
                        .hexadecimal(self.at + 2, 4)
                        .is_some_and(|low| (0xdc00..0xe000).contains(&low))
                {
                    self.at += 6;
                }
            }
            _ => {}
        }
        (self.at <= self.text.len()).then(|| self.character(start))
    }

    fn braces(&mut self) -> Option<()> {
        while !self.take('}') {
            self.peek()?;
            self.at += 1;
        }
        Some(())
    }

    fn hexadecimal(&self, at: usize, length: usize) -> Option<u32> {
        let digits = self.text.get(at..at + length)?;
        digits
            .iter()
            .try_fold(0, |value, digit| Some(value * 16 + digit.to_digit(16)?))
    }

    fn names_a_group(&self) -> bool {
        self.text
            .windows(4)
            .any(|part| part[..3] == ['(', '?', '<'] && !matches!(part[3], '=' | '!'))
    }

    fn character(&self, start: usize) -> Node {
        Node::Character(self.text[start..self.at].iter().collect())
    }

    fn repeated(&mut self, node: Node) -> Option<Node> {
        let (minimum, maximum) = match self.peek() {
            Some('*') => (0, None),
            Some('+') => (1, None),
            Some('?') => (0, Some(1)),
            Some('{') => {
                let brace = self.at;
                let Some(counts) = self.counts() else {
                    // Without the `u` flag a brace that counts nothing is an ordinary character.
                    self.at = brace;
                    return Some(node);
                };
                counts
            }
            _ => return Some(node),
        };
        // The last character of the quantifier. Laziness changes which match is found, not whether one is.
        self.at += 1;
        self.take('?');
        Some(Node::Repeat {
            body: Box::new(node),
            minimum,
            maximum,
        })
    }

    /// Leaves the closing brace to the caller, as every other quantifier leaves its last character.
    fn counts(&mut self) -> Option<(u32, Option<u32>)> {
        self.at += 1;
        let minimum = self.number()?;
        let maximum = if !self.take(',') {
            Some(minimum)
        } else if self.peek() == Some('}') {
            None
        } else {
            Some(self.number()?)
        };
        (self.peek() == Some('}')).then_some((minimum, maximum))
    }

    fn number(&mut self) -> Option<u32> {
        let start = self.at;
        let mut value = 0_u32;
        while let Some(digit) = self.peek().and_then(|c| c.to_digit(10)) {
            value = value.saturating_mul(10).saturating_add(digit);
            self.at += 1;
        }
        (self.at > start).then_some(value)
    }
}

enum Step {
    Character(usize),
    Assert(Assertion),
    Either(usize, usize),
    Jump(usize),
    Match,
}

struct Character {
    source: String,
    /// The answers for ASCII, worked out once.
    ascii: u128,
    regex: Regex,
}

impl Character {
    fn new(source: &str, flags: &str) -> Result<Self> {
        let regex = Regex::with_flags(&format!("^(?:{source})$"), flags)
            .map_err(|_| "invalid compiled ECMA-262 pattern")?;
        let ascii = (0..128_u8)
            .filter(|&byte| {
                regex
                    .find(char::from(byte).encode_utf8(&mut [0; 4]))
                    .is_some()
            })
            .fold(0, |set, byte| set | 1 << byte);
        Ok(Self {
            source: source.to_owned(),
            ascii,
            regex,
        })
    }

    fn matches(&self, value: char) -> bool {
        if value.is_ascii() {
            self.ascii >> (value as u32) & 1 == 1
        } else {
            self.regex.find(value.encode_utf8(&mut [0; 4])).is_some()
        }
    }
}

struct Program {
    steps: Vec<Step>,
    characters: Vec<Character>,
    anchored: bool,
    flags: &'static str,
}

impl Program {
    fn new(node: &Node, anchored: bool, flags: &'static str) -> Result<Self> {
        let mut program = Self {
            steps: Vec::new(),
            characters: Vec::new(),
            anchored,
            flags,
        };
        program.write(node)?;
        program.push(Step::Match)?;
        Ok(program)
    }

    fn push(&mut self, step: Step) -> Result<usize> {
        if self.steps.len() >= MAX_PROGRAM {
            return Err("schema pattern is too large");
        }
        self.steps.push(step);
        Ok(self.steps.len() - 1)
    }

    fn write(&mut self, node: &Node) -> Result<()> {
        match node {
            Node::Character(source) => {
                let known = self.characters.iter().position(|c| c.source == *source);
                let id = match known {
                    Some(id) => id,
                    None => {
                        self.characters.push(Character::new(source, self.flags)?);
                        self.characters.len() - 1
                    }
                };
                self.push(Step::Character(id))?;
            }
            Node::Assert(assertion) => {
                self.push(Step::Assert(*assertion))?;
            }
            Node::Sequence(nodes) => {
                for node in nodes {
                    self.write(node)?;
                }
            }
            Node::Alternatives(nodes) => {
                let mut exits = Vec::new();
                for (index, node) in nodes.iter().enumerate() {
                    if index + 1 == nodes.len() {
                        self.write(node)?;
                        break;
                    }
                    let fork = self.push(Step::Jump(0))?;
                    self.write(node)?;
                    exits.push(self.push(Step::Jump(0))?);
                    self.steps[fork] = Step::Either(fork + 1, self.steps.len());
                }
                let end = self.steps.len();
                for exit in exits {
                    self.steps[exit] = Step::Jump(end);
                }
            }
            Node::Repeat {
                body,
                minimum,
                maximum,
            } => {
                for _ in 0..*minimum {
                    let before = self.steps.len();
                    self.write(body)?;
                    if self.steps.len() == before {
                        break; // An empty body: repeating it adds nothing, and must not cost a loop.
                    }
                }
                let Some(maximum) = maximum else {
                    let fork = self.push(Step::Jump(0))?;
                    self.write(body)?;
                    self.push(Step::Jump(fork))?;
                    self.steps[fork] = Step::Either(fork + 1, self.steps.len());
                    return Ok(());
                };
                let mut forks = Vec::new();
                for _ in *minimum..*maximum {
                    forks.push(self.push(Step::Jump(0))?);
                    let before = self.steps.len();
                    self.write(body)?;
                    if self.steps.len() == before {
                        break;
                    }
                }
                let end = self.steps.len();
                for fork in forks {
                    self.steps[fork] = Step::Either(fork + 1, end);
                }
            }
        }
        Ok(())
    }

    fn matches(&self, text: &str) -> bool {
        let word = |c: Option<char>| c.is_some_and(|c| c.is_ascii_alphanumeric() || c == '_');
        let mut seen = vec![0_usize; self.steps.len()];
        // One answer per character class for the current character, since counted repetitions repeat a class.
        let mut answers = vec![(0_usize, false); self.characters.len()];
        let (mut open, mut waiting) = (vec![0], Vec::new());
        let mut previous = None;
        let mut rest = text.chars();
        for round in 1.. {
            let next = rest.next();
            if previous.is_some() && !self.anchored {
                open.push(0);
            }
            while let Some(at) = open.pop() {
                if std::mem::replace(&mut seen[at], round) == round {
                    continue;
                }
                match self.steps[at] {
                    Step::Match => return true,
                    Step::Character(_) => waiting.push(at),
                    Step::Jump(to) => open.push(to),
                    Step::Either(first, second) => open.extend([first, second]),
                    Step::Assert(assertion) => {
                        if match assertion {
                            Assertion::Start => previous.is_none(),
                            Assertion::End => next.is_none(),
                            Assertion::WordBoundary(wanted) => {
                                (word(previous) != word(next)) == wanted
                            }
                        } {
                            open.push(at + 1);
                        }
                    }
                }
            }
            let Some(value) = next else { return false };
            if self.anchored && waiting.is_empty() {
                return false;
            }
            for at in waiting.drain(..) {
                let Step::Character(id) = self.steps[at] else {
                    unreachable!("only characters wait for input")
                };
                if answers[id].0 != round {
                    answers[id] = (round, self.characters[id].matches(value));
                }
                if answers[id].1 {
                    open.push(at + 1);
                }
            }
            previous = Some(value);
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    fn linear(source: &str, flags: &'static str) -> Pattern {
        let mut parser = Parser {
            text: source.chars().collect(),
            at: 0,
            unicode: flags.contains('u'),
        };
        let node = parser.alternatives().expect("a pattern the states can run");
        assert_eq!(parser.at, parser.text.len(), "{source}");
        let anchored = node.starts_at_the_beginning();
        Pattern(Engine::Linear(
            Program::new(&node, anchored, flags).unwrap(),
        ))
    }

    /// Both engines must give one answer, or which one a pattern gets would change what it accepts.
    #[test]
    fn the_states_agree_with_the_backtracking_engine() {
        let sources = [
            "",
            "a",
            "^a",
            "a$",
            "^$",
            "^(?:a|bc)$",
            "^(?:([a-z]+)+X)$",
            "^(?:(a|b)*c?)$",
            "^(a?){3}a{2}$",
            "^(?:|a|ab)(?:c|bcd)(d*)$",
            "^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$",
            "^\\d{1,3}(?:\\.\\d{1,3}){3}$",
            "^(?<year>\\d{2,}?)-(\\w+)$",
            "\\bab\\b",
            "a\\Bb",
            "^.{2}$",
            "^[\\]\\-a]+$",
            "^\\u0061\\x62\\cA?$",
            "^\\u{1F600}+$",
            "^\\uD83D\\uDE00$",
            "^\\p{L}+$",
            "^[^\\p{Lu}]*$",
            "(ab|a)(bc)?$",
            "^(?:a*)*b$",
            "^(){5}a$",
            "^(?:(?:)|a){2,4}$",
            "^\\$\\^\\/\\.$",
            "^(?:[A-Z]{2}[0-9]{2}|[a-c]{1,2}){1,2}$",
        ];
        let texts = [
            "",
            "a",
            "b",
            "ab",
            "abc",
            "abcd",
            "aaX",
            "aaaa",
            "aaaaa",
            "aaaaaa",
            "abab",
            "c",
            "cd",
            "bcd",
            "x ab y",
            "a@b.cz",
            "a@b",
            "1.2.3.4",
            "1.2.3",
            "26-ab",
            "é",
            "éa",
            "É",
            "ab\n",
            "\n\n",
            "]-a",
            "ab\u{1}",
            "\u{1F600}",
            "\u{1F600}\u{1F600}",
            "$^/.",
            "AB12",
            "AB12ab",
            "ab12",
            "a_b",
            "\u{2028}\u{2028}",
        ];
        // Written without the flag, where a stray brace or escape is an ordinary character.
        let checks = [
            "^a{b}$",
            "a{,2}",
            "^x\\-y$",
            "^{id}$",
            "^\\d+-[a-z]+$",
            ".*a.*b",
            "^\\u0061\\x62$",
            "^\\u{2}$",
            "^\\uz\\xz$",
            "^\\p{2}\\k$",
        ];
        let sources = sources
            .map(|source| (source, "u"))
            .into_iter()
            .chain(checks.map(|source| (source, "")));
        for (source, flags) in sources {
            let regex = Regex::with_flags(source, flags).unwrap();
            let states = linear(source, flags);
            for text in texts
                .iter()
                .chain(&["a{b}", "a{,2}", "x-y", "{id}", "uu", "\u{2}", "uzxz", "ppk"])
            {
                assert_eq!(
                    states.matches(text),
                    regex.find(text).is_some(),
                    "{source} on {text:?}"
                );
            }
        }
    }

    #[test]
    fn a_pattern_written_without_the_flag_still_loads() {
        let pattern = Pattern::compile("^(?:\\d{3}\\-\\d{4})$").unwrap();
        assert!(pattern.matches("123-4567") && !pattern.matches("1234567"));
        assert!(Pattern::compile("^[\\w-.]+$").unwrap().matches("a-b.c"));
        let pattern = Pattern::compile("^\\p{Lu}+\\-?[\\p{Nd}\\-\\@]*$").unwrap();
        assert!(pattern.matches("ABC-1@-") && !pattern.matches("p{Lu}-"));
    }

    /// Read without the flag, `\p{L}` is the letters p and L in braces. The control plane writes these for
    /// XSD's own classes, so each has to compile with it.
    #[test]
    fn every_category_of_an_xsd_pattern_is_read_as_one() {
        for category in [
            "L", "Lu", "Ll", "Lt", "Lm", "Lo", "M", "Mn", "Mc", "Me", "N", "Nd", "Nl", "No", "P",
            "Pc", "Pd", "Ps", "Pe", "Pi", "Pf", "Po", "Z", "Zs", "Zl", "Zp", "S", "Sm", "Sc", "Sk",
            "So", "C", "Cc", "Cf", "Co", "Cn",
        ] {
            assert!(
                Regex::with_flags(&format!("^[\\p{{{category}}}]$"), "u").is_ok(),
                "{category}"
            );
        }
        let word = Pattern::compile("^(?:[\\p{L}\\p{M}\\p{N}\\p{S}]+)$").unwrap();
        assert!(word.matches("caf\u{e9}1+") && !word.matches("a-b") && !word.matches("p{L}"));
    }

    #[test]
    fn a_header_or_query_check_is_bounded_too() {
        let pattern = Pattern::compile_check(".*.*.*.*!").unwrap();
        let started = Instant::now();
        assert!(!pattern.matches(&"a".repeat(1024)));
        assert!(pattern.matches("ok!"));
        assert!(started.elapsed() < Duration::from_secs(1));
        assert!(Pattern::compile_check("^x\\-y$").unwrap().matches("x-y"));
        assert!(Pattern::compile_check("(").is_err());
    }

    #[test]
    fn a_pattern_that_would_backtrack_for_ever_answers_at_once() {
        for (source, wanted) in [
            ("^(?:([a-z]+)+X)$", false),
            ("^(?:(a|a)*X)$", false),
            ("^(?:([a-z]+)+)$", true),
            ("^a*a*a*a*a*a*a*a*X$", false),
            ("^(?:a?){60}a{60}$", false),
            ("a*a*a*a*a*X", false),
            ("a?a?a?a?a?a?a?a?a?a?a?a?a?a?c", false),
            ("a+X", false),
        ] {
            let pattern = Pattern::compile(source).unwrap();
            let started = Instant::now();
            assert_eq!(pattern.matches(&"a".repeat(MAX_PATTERN_BYTES)), wanted);
            assert!(started.elapsed() < Duration::from_secs(1), "{source}");
        }
    }

    #[test]
    fn ordinary_patterns_keep_the_engine_they_had() {
        for source in ["^[a-z]+$", "^[A-Z]{2}\\d{4}$", "^(red|green)$", "\\d{2}"] {
            let pattern = Pattern::compile(source).unwrap();
            assert!(matches!(pattern.0, Engine::Backtrack(_)), "{source}");
        }
    }

    #[test]
    fn a_pattern_that_cannot_be_bounded_matches_nothing_and_still_loads() {
        for source in ["^(?=a)a$", "^(a)\\1$", "^(?:(?:(?:a{900}){900}){900})$"] {
            assert!(!Pattern::compile(source).unwrap().matches("aa"), "{source}");
        }
        assert!(Pattern::compile("(").is_err());
        assert!(Pattern::compile(&"a".repeat(MAX_PATTERN_UNITS + 1)).is_err());
        assert!(
            !Pattern::compile("a")
                .unwrap()
                .matches(&"a".repeat(MAX_PATTERN_BYTES + 1))
        );
    }
}
