use crate::json_part::{Part, listed};
use crate::scan;
use memchr::{memchr2, memmem};
use quick_xml::{NsReader, events::Event, name::ResolveResult};
use serde::Deserialize;
use serde_json::Value;
use std::{
    borrow::Cow,
    collections::{HashMap, HashSet},
    str,
    sync::{Arc, OnceLock},
};

pub const SOAP11: &str = "http://schemas.xmlsoap.org/soap/envelope/";
pub const SOAP12: &str = "http://www.w3.org/2003/05/soap-envelope";
const MAX_JSON_OBJECT_KEYS: usize = 5_000;
/// How many rules one compiled fast path may hold. Both fast paths write a definition out at every place
/// that names it, so levels that each name the next one twice double at every level: 18 of them in 1.9 KB
/// took 243 MB (review 2026-12-23 §H3). Above this the contract is checked by the evaluator that keeps each
/// definition once.
const MAX_INLINED_RULES: usize = 16_384;
/// Bytes the alternatives of a schema may read again, beyond this many readings of the whole body. Where the
/// last of two equal names wins, every member is read once more at each level above it, so the levels are added.
const REREAD_FACTOR: usize = 64;
const REREAD_FLOOR: usize = 1 << 20;

const TOO_MANY_RULES: &str = "JSON schema expands past the inlined rule limit";
const TOO_NESTED: &str = "recursive or excessively nested JSON schema";
const OUT_OF_EVALUATIONS: &str = "JSON schema evaluation budget exceeded";

/// What one compiled JSON fast path may still hold, and the parts of it the fast path has no rule for.
struct Inlined {
    left: usize,
    parts: HashMap<String, Arc<crate::json_schema::Schema>>,
}

impl Inlined {
    fn new() -> Self {
        Self {
            left: MAX_INLINED_RULES,
            parts: HashMap::new(),
        }
    }

    fn charge(&mut self, amount: usize) -> Result<()> {
        self.left = self.left.checked_sub(amount).ok_or(TOO_MANY_RULES)?;
        Ok(())
    }

    /// The evaluator that reads a value into a tree, for this part of the contract alone. One `pattern` used to
    /// send the whole document there: 800 answers of 5 MB left 2.9 GB behind, none of it in the buffer budget
    /// (reports/gateway-capacity.md, "Large bodies and slow backends"). Equal parts are compiled once.
    fn part(&mut self, defs: &Value, value: &Value) -> Result<Json> {
        let key = value.to_string();
        if let Some(part) = self.parts.get(&key) {
            return Ok(Json::General(part.clone()));
        }
        let part = Arc::new(crate::json_schema::Schema::compile_part(defs, value)?);
        self.charge(part.weight)?;
        self.parts.insert(key, part.clone());
        Ok(Json::General(part))
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum SoapVersion {
    V11,
    V12,
}

impl SoapVersion {
    pub fn from_wire(version: &str) -> Option<Self> {
        match version {
            "1.1" => Some(Self::V11),
            "1.2" => Some(Self::V12),
            _ => None,
        }
    }

    pub fn namespace(self) -> &'static str {
        match self {
            Self::V11 => SOAP11,
            Self::V12 => SOAP12,
        }
    }
}

type Invalid = &'static str;
type Result<T> = std::result::Result<T, Invalid>;

/// The first child of a SOAP envelope's first `Body`, read from a prefix. `Ok(None)` means the prefix ended before a body child, or the markup
/// is not well-formed yet, which is the caller's to decide. `Err` carries the sentence the scanner
/// throws ("the SOAP envelope was rejected: <message>").
///
/// The element and nesting ceilings belong to the scan: a start tag that is the `max_elements`-th is refused, and an
/// element nested deeper than `max_depth` (the root is depth 0) is refused. Siblings of `Body` are not
/// refused: the scan ignores them.
///
/// The reader refuses bytes that are not UTF-8. A prefix may end inside a character, and a message in
/// another encoding is still routed when nothing validates it, so what does not decode is replaced: only
/// the names decide here, and those are compared with an operation's.
pub fn soap_element(
    bytes: &[u8],
    version: SoapVersion,
    max_depth: usize,
    max_elements: usize,
) -> std::result::Result<Option<String>, String> {
    let text = String::from_utf8_lossy(bytes);
    let mut reader = NsReader::from_reader(text.as_bytes());
    reader.config_mut().expand_empty_elements = true;
    let mut depth = 0;
    let mut elements = 0;
    // The first Body, and whether the scan is inside it: a child of what follows an empty Body is no operation
    // of the message, and was taken for one (review 2026-12-23, slice 10).
    let mut body = false;
    let mut in_body = false;
    loop {
        let (namespace, event) = match reader.read_resolved_event() {
            Ok(value) => value,
            Err(quick_xml::Error::Syntax(_)) => return Ok(None),
            Err(_) => return Err("malformed SOAP envelope".to_owned()),
        };
        match event {
            Event::Start(start) => {
                elements += 1;
                if elements > max_elements {
                    return Err(format!("document has more than {max_elements} elements"));
                }
                let namespace = match namespace {
                    ResolveResult::Bound(ref uri) => uri.as_ref(),
                    ResolveResult::Unbound => "",
                    ResolveResult::Unknown(_) => return Err("unbound SOAP prefix".to_owned()),
                };
                let local = start.local_name();
                let local = local.as_ref();
                if depth > max_depth {
                    return Err(format!("document nested deeper than {max_depth} elements"));
                }
                let soap = namespace == SOAP11 || namespace == SOAP12;
                if depth == 0 {
                    if !soap {
                        return Err(format!(
                            "the root element is {{{namespace}}}{local}, not a SOAP Envelope"
                        ));
                    }
                    if local != "Envelope" {
                        return Err(format!("expected a SOAP Envelope, found {local}"));
                    }
                    // Either SOAP version is accepted, and the route's version is checked against the operation
                    // it finds. Rust refuses the other version here, in words of its own.
                    if namespace != version.namespace() {
                        return Err(
                            "expected a SOAP Envelope in the SOAP version the route declares"
                                .to_owned(),
                        );
                    }
                }
                if depth == 1 && !body && namespace == version.namespace() && local == "Body" {
                    body = true;
                    in_body = true;
                } else if depth == 2 && in_body {
                    return Ok(Some(if namespace.is_empty() {
                        local.to_owned()
                    } else {
                        format!("{{{namespace}}}{local}")
                    }));
                }
                depth += 1;
            }
            Event::End(_) => {
                depth = depth.saturating_sub(1);
                in_body &= depth > 1;
            }
            Event::Eof => return Ok(None),
            // Text, comments, declarations and processing instructions carry no element, so the scan skips them.
            _ => (),
        }
    }
}

/// Whether the prefix holds any start tag at all. The scanner throws `no SOAP Envelope found in the
/// scanned prefix` when the prefix ends before the root (shared/xml.ts), which is not the same refusal as a
/// prefix that has an envelope but no body child (`no operation element was found`).
pub fn envelope_started(bytes: &[u8]) -> bool {
    let text = String::from_utf8_lossy(bytes);
    let mut reader = NsReader::from_reader(text.as_bytes());
    loop {
        match reader.read_resolved_event() {
            Ok((_, Event::Start(_) | Event::Empty(_))) => return true,
            Ok((_, Event::Eof)) | Err(_) => return false,
            Ok(_) => (),
        }
    }
}

pub enum Validation {
    Json {
        rule: Json,
        source: Option<SchemaSource>,
        depth: usize,
        array: usize,
        last_wins: bool,
    },
    Soap {
        rule: Option<Xml>,
        full: Box<crate::xsd_schema::Schema>,
        depth: usize,
        count: usize,
    },
}

pub struct SchemaSource {
    definitions: Arc<Value>,
    id: Box<str>,
    /// Compiled at the first refusal, which is the first time the reasons are wanted.
    compiled: OnceLock<Option<Box<crate::json_schema::Schema>>>,
}

#[derive(serde::Serialize, Debug)]
pub(crate) struct Issue {
    pub path: String,
    pub rule: &'static str,
    pub message: String,
    /// How much of `message` quotes the document. The caller is told what they sent; the log is not,
    /// because the value may be a password or a person's address (review 2026-12-23, round 6).
    #[serde(skip)]
    pub quoted: usize,
}

impl Issue {
    fn logged(&self) -> &str {
        &self.message[self.quoted..]
    }
}

#[derive(Default, Debug)]
pub(crate) struct Issues {
    pub items: Vec<Issue>,
    pub truncated: bool,
}

impl Issues {
    pub const LIMIT: usize = 20;

    pub fn single(path: &str, rule: &'static str, message: impl Into<String>) -> Self {
        let mut result = Self::default();
        result.push(path, rule, message, Self::LIMIT);
        result
    }

    pub fn full(&mut self, limit: usize) -> bool {
        if self.items.len() >= limit {
            self.truncated = true;
        }
        self.truncated
    }

    pub fn push(
        &mut self,
        path: &str,
        rule: &'static str,
        message: impl Into<String>,
        limit: usize,
    ) {
        if !self.full(limit) {
            self.items.push(Issue {
                path: if path.is_empty() {
                    "/".into()
                } else {
                    path.into()
                },
                rule,
                message: message.into(),
                quoted: 0,
            });
        }
    }

    /// `push` with a message that begins with a value of the document, in quotes.
    pub fn push_quoting(
        &mut self,
        path: &str,
        rule: &'static str,
        value: &str,
        message: &str,
        limit: usize,
    ) {
        let before = self.items.len();
        self.push(path, rule, format!("\"{value}\" {message}"), limit);
        if let Some(issue) = self.items.get_mut(before) {
            issue.quoted = value.len() + 3;
        }
    }

    /// The findings as the access log keeps them: where, which rule and what it asks.
    pub fn logged(&self, limit: usize) -> Vec<serde_json::Value> {
        self.items
            .iter()
            .take(limit)
            .map(|item| serde_json::json!({"path": item.path, "rule": item.rule, "message": item.logged()}))
            .collect()
    }

    pub fn append(&mut self, other: Self) {
        self.items.extend(other.items);
        self.truncated |= other.truncated;
    }

    pub fn detail(&self) -> String {
        self.summary(|issue| &issue.message)
    }

    /// `detail` without what it quotes of the document.
    pub fn logged_detail(&self) -> String {
        self.summary(Issue::logged)
    }

    fn summary(&self, message: impl Fn(&Issue) -> &str) -> String {
        let Some(first) = self.items.first() else {
            return "the request does not match this API's contract".into();
        };
        let mut detail = format!("{}: {}", first.path, message(first));
        if self.items.len() > 1 {
            detail.push_str(&format!(" (and {} more)", self.items.len() - 1));
        }
        if self.truncated {
            detail.push_str("; more errors were not collected");
        }
        detail
    }
}

impl Validation {
    pub fn json(defs: &Arc<Value>, id: &str, depth: usize, array: usize) -> Result<Self> {
        let rule = match Json::compile(defs, &defs[id], 0, &mut Inlined::new()) {
            Ok(rule) => rule,
            Err(_) => Json::General(Arc::new(crate::json_schema::Schema::compile(defs, id)?)),
        };
        let source = (!matches!(rule, Json::General(_))).then(|| SchemaSource {
            definitions: defs.clone(),
            id: id.into(),
            compiled: OnceLock::new(),
        });
        Self::json_rule(rule, depth, array, source)
    }

    pub fn json_structure(depth: usize, array: usize) -> Result<Self> {
        Self::json_rule(Json::Structure, depth, array, None)
    }

    fn json_rule(
        rule: Json,
        depth: usize,
        array: usize,
        source: Option<SchemaSource>,
    ) -> Result<Self> {
        if !(1..=128).contains(&depth) || array == 0 {
            return Err("invalid JSON limits");
        }
        Ok(Self::Json {
            rule,
            source,
            depth,
            array,
            last_wins: false,
        })
    }

    pub fn with_last_wins(mut self, enabled: bool) -> Self {
        if let Self::Json { last_wins, .. } = &mut self {
            *last_wins = enabled;
        }
        self
    }

    pub fn soap(
        xsd: &Xsd,
        element: &str,
        version: SoapVersion,
        depth: usize,
        count: usize,
    ) -> Result<Self> {
        if !(4..=128).contains(&depth) || count < 4 {
            return Err("invalid XML limits");
        }
        let declaration = xsd.elements.get(element).ok_or("missing XSD element")?;
        let full = Box::new(crate::xsd_schema::Schema::new(
            xsd.types.clone(),
            declaration.clone(),
            version,
        )?);
        let rule = Xml::compile(xsd, declaration, 0, &mut { MAX_INLINED_RULES })
            .ok()
            .map(|payload| Xml {
                namespace: version.namespace().into(),
                local: "Envelope".into(),
                text: None,
                min: 1,
                max: 1,
                children: vec![
                    // Empty, as many clients write it. One with blocks in it is for the full check.
                    Xml {
                        namespace: version.namespace().into(),
                        local: "Header".into(),
                        text: None,
                        min: 0,
                        max: 1,
                        children: Vec::new(),
                    },
                    Xml {
                        namespace: version.namespace().into(),
                        local: "Body".into(),
                        text: None,
                        min: 1,
                        max: 1,
                        children: vec![payload],
                    },
                ],
            });
        Ok(Self::Soap {
            rule,
            full,
            depth,
            count,
        })
    }

    pub fn check(&self, bytes: &[u8], optimized: bool) -> Result<()> {
        match self {
            Self::Json {
                rule,
                depth,
                array,
                last_wins,
                ..
            } => {
                let mut input = JsonInput {
                    remaining: bytes,
                    optimized,
                    last_wins: *last_wins,
                    reread: reread_for(bytes, if *last_wins { *depth } else { 0 }),
                    visits: visits_for(bytes),
                };
                let checked = input.value(rule, *depth, *array);
                // Read before the verdict: a branch that ran out reads as one that did not match, which
                // under `not` or `if` would turn a missing answer into a pass.
                if input.reread == 0 {
                    return Err(OUT_OF_EVALUATIONS);
                }
                checked?;
                if !input.tail().is_empty() {
                    return Err("trailing JSON data");
                }
            }
            Self::Soap {
                rule,
                full,
                depth,
                count,
            } => {
                if !rule.as_ref().is_some_and(|rule| {
                    rule.document(bytes, full, *depth, *count, optimized)
                        .is_ok()
                }) {
                    full.check(bytes, *depth, *count)?;
                }
            }
        }
        Ok(())
    }

    pub fn check_coerced_number(&self, value: f64) -> Option<bool> {
        match self {
            Self::Json {
                rule: Json::Number { integer },
                ..
            } => Some(numeric_type_matches(value, *integer)),
            Self::Json {
                rule: Json::ConstrainedNumber { integer, bounds },
                ..
            } => Some(numeric_type_matches(value, *integer) && bounds.matches(value)),
            _ => None,
        }
    }

    pub fn issues(&self, bytes: &[u8], reason: &'static str) -> Issues {
        if let Self::Soap {
            full, depth, count, ..
        } = self
        {
            return full.issues(bytes, *depth, *count, reason);
        }
        let Self::Json {
            depth,
            array,
            last_wins,
            ..
        } = self
        else {
            unreachable!("SOAP validation was handled above");
        };
        let mut scan = JsonInput {
            remaining: bytes,
            optimized: true,
            last_wins: *last_wins,
            reread: usize::MAX,
            visits: 0,
        };
        if scan.value(&Json::Structure, *depth, *array).is_err() {
            let mut scan = JsonInput {
                remaining: bytes,
                ..scan
            };
            if let Err(issue) = scan.explain_structure("", *depth, *array, *depth) {
                return Issues {
                    items: vec![issue],
                    truncated: false,
                };
            }
        }
        if !scan.tail().is_empty() {
            return Issues::single("/", "json", "trailing content after the JSON value");
        }
        if let (Ok(text), Some(schema)) = (str::from_utf8(bytes), self.evaluator()) {
            let issues = schema.issues(
                Part::Text(text),
                visits_for(bytes),
                reread_for(bytes, 0),
                Issues::LIMIT,
            );
            if !issues.items.is_empty() {
                return issues;
            }
        }
        Issues::single("/", "json", reason)
    }

    pub fn value_issues(&self, value: &Value, limit: usize) -> Issues {
        self.evaluator().map_or_else(Issues::default, |schema| {
            schema.issues(
                Part::Tree(value),
                crate::json_schema::MAX_SCHEMA_VISITS,
                0,
                limit,
            )
        })
    }

    /// What names the reasons of a refusal, compiled when they are first wanted.
    fn evaluator(&self) -> Option<&crate::json_schema::Schema> {
        match self {
            Self::Json {
                rule: Json::General(schema),
                ..
            } => Some(schema),
            Self::Json {
                source: Some(source),
                ..
            } => source
                .compiled
                .get_or_init(|| {
                    crate::json_schema::Schema::compile(&source.definitions, &source.id)
                        .ok()
                        .map(Box::new)
                })
                .as_deref(),
            _ => None,
        }
    }
}

pub enum Json {
    Structure,
    General(Arc<crate::json_schema::Schema>),
    Object {
        fields: Fields,
        required: u64,
        additional: Option<Box<Json>>,
    },
    Array {
        items: Box<Json>,
        minimum: usize,
        maximum: usize,
    },
    String {
        minimum: usize,
        maximum: usize,
    },
    Number {
        integer: bool,
    },
    ConstrainedNumber {
        integer: bool,
        bounds: Box<NumericBounds>,
    },
    Boolean,
    Null,
    Nullable(Box<Json>),
    Union(Vec<Json>),
    Intersection(Vec<Json>),
    ExclusiveUnion(Vec<Json>),
    Negated(Box<Json>),
    Conditional {
        test: Box<Json>,
        when_true: Box<Json>,
        when_false: Box<Json>,
    },
    StringChoices(Vec<String>),
    LiteralChoices(Vec<Value>),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NumericBounds {
    minimum: Option<f64>,
    maximum: Option<f64>,
    exclusive_minimum: Option<f64>,
    exclusive_maximum: Option<f64>,
    multiple_of: Option<f64>,
}

impl NumericBounds {
    pub(crate) fn matches(&self, value: f64) -> bool {
        self.minimum.is_none_or(|bound| value >= bound)
            && self.maximum.is_none_or(|bound| value <= bound)
            && self.exclusive_minimum.is_none_or(|bound| value > bound)
            && self.exclusive_maximum.is_none_or(|bound| value < bound)
            && self
                .multiple_of
                .is_none_or(|divisor| is_multiple(value, divisor))
    }

    pub(crate) fn issues(&self, value: f64) -> impl Iterator<Item = (&'static str, String)> {
        [
            (self.minimum.filter(|b| value < *b), "minimum", "less than"),
            (
                self.maximum.filter(|b| value > *b),
                "maximum",
                "greater than",
            ),
            (
                self.exclusive_minimum.filter(|b| value <= *b),
                "exclusiveMinimum",
                "not greater than",
            ),
            (
                self.exclusive_maximum.filter(|b| value >= *b),
                "exclusiveMaximum",
                "not less than",
            ),
            (
                self.multiple_of
                    .filter(|divisor| !is_multiple(value, *divisor)),
                "multipleOf",
                "not a multiple of",
            ),
        ]
        .into_iter()
        .filter_map(|(bound, rule, text)| bound.map(|bound| (rule, format!("{text} {bound}"))))
    }
}

/// Of a whole number exactly. A decimal such as 0.1 has no exact double, so its quotient is allowed the error
/// two roundings leave, which grows with it: 1000000.7 was refused as a multiple of 0.1.
fn is_multiple(value: f64, divisor: f64) -> bool {
    if value % divisor == 0.0 {
        return true;
    }
    let quotient = value / divisor;
    // An overflowing quotient is accepted as a multiple; its rounding error is undefined.
    !quotient.is_finite()
        || divisor.fract() != 0.0
            && (quotient - quotient.round()).abs()
                <= (quotient.abs() * 2.0 * f64::EPSILON).clamp(1e-9, 1e-2)
}

fn numeric_type_matches(value: f64, integer: bool) -> bool {
    value.is_finite() && (!integer || value.fract() == 0.0)
}

pub enum Fields {
    Small(Vec<SmallField>),
    Indexed(HashMap<String, (u64, Json)>),
}

pub struct SmallField {
    name: String,
    prefix: Box<[u8]>,
    rule: (u64, Json),
}

impl Fields {
    fn get(&self, key: &str) -> Option<&(u64, Json)> {
        match self {
            Self::Small(fields) => fields
                .iter()
                .find(|field| field.name == key)
                .map(|field| &field.rule),
            Self::Indexed(fields) => fields.get(key),
        }
    }
}

#[derive(Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Schema {
    #[serde(rename = "type")]
    types: Vec<String>,
    properties: HashMap<String, Value>,
    required: Vec<String>,
    min_length: usize,
    max_length: usize,
    min_items: usize,
    max_items: usize,
}

impl Default for Schema {
    fn default() -> Self {
        Self {
            types: Vec::new(),
            properties: HashMap::new(),
            required: Vec::new(),
            min_length: 0,
            max_length: usize::MAX,
            min_items: 0,
            max_items: usize::MAX,
        }
    }
}

impl Json {
    /// A part the fast path has no rule for is left to the evaluator that has; the parts around it are not. A
    /// contract too large or too deep to write out is refused whole.
    fn compile(defs: &Value, value: &Value, depth: usize, budget: &mut Inlined) -> Result<Self> {
        match Self::native(defs, value, depth, budget) {
            Err(reason) if reason != TOO_MANY_RULES && reason != TOO_NESTED => {
                budget.part(defs, value)
            }
            compiled => compiled,
        }
    }

    fn native(defs: &Value, value: &Value, depth: usize, budget: &mut Inlined) -> Result<Self> {
        let schema = value.as_object().ok_or("missing JSON schema")?;
        // Every reference to a list of choices copies the list, so it costs what it holds: 8,000 references
        // to one of a thousand values were 438 MiB (review 2026-12-23, round 2).
        let choices: usize = ["const", "enum"]
            .iter()
            .filter_map(|keyword| schema.get(*keyword))
            .map(weight)
            .sum();
        budget.charge(1 + choices)?;
        if depth > 48 {
            return Err(TOO_NESTED);
        }
        if let Some(reference) = schema.get("$ref") {
            let target = Self::compile(
                defs,
                &defs[reference.as_str().ok_or("invalid schema reference")?],
                depth + 1,
                budget,
            )?;
            if schema.len() == 1 {
                return Ok(target);
            }
            let mut remainder = schema.clone();
            remainder.remove("$ref");
            let sibling = Self::compile(defs, &Value::Object(remainder), depth + 1, budget)?;
            return Ok(Self::Intersection(vec![target, sibling]));
        }
        if schema.is_empty() {
            return Ok(Self::Structure);
        }
        if let Some(nullable) = schema.get("nullableAny") {
            let nullable = nullable.as_bool().ok_or("invalid nullable JSON schema")?;
            let mut remainder = schema.clone();
            remainder.remove("nullableAny");
            let rule = Self::compile(defs, &Value::Object(remainder), depth + 1, budget)?;
            return Ok(if nullable {
                Self::Nullable(Box::new(rule))
            } else {
                rule
            });
        }
        if schema.len() == 1 {
            if let Some(value) = schema.get("const") {
                return Ok(Self::choices(std::slice::from_ref(value)));
            }
            if let Some(values) = schema.get("enum").and_then(Value::as_array) {
                return Ok(Self::choices(values));
            }
        }
        let mut compound = Vec::new();
        let mut remainder = None;
        if let Some(test) = schema.get("if") {
            let rest = remainder.get_or_insert_with(|| schema.clone());
            rest.remove("if");
            let mut branch = |keyword, budget: &mut Inlined| {
                rest.remove(keyword)
                    .map(|value| Self::compile(defs, &value, depth + 1, budget))
                    .transpose()
                    .map(|rule| Box::new(rule.unwrap_or(Self::Structure)))
            };
            compound.push(Self::Conditional {
                test: Box::new(Self::compile(defs, test, depth + 1, budget)?),
                when_true: branch("then", budget)?,
                when_false: branch("else", budget)?,
            });
        }
        for keyword in ["const", "enum", "allOf", "anyOf", "oneOf", "not"] {
            if let Some(assertion) = schema.get(keyword) {
                remainder
                    .get_or_insert_with(|| schema.clone())
                    .remove(keyword);
                let rule = match keyword {
                    "const" => Self::choices(std::slice::from_ref(assertion)),
                    "enum" => Self::choices(assertion.as_array().ok_or("invalid JSON enum")?),
                    "not" => {
                        Self::Negated(Box::new(Self::compile(defs, assertion, depth + 1, budget)?))
                    }
                    _ => {
                        let alternatives = assertion
                            .as_array()
                            .filter(|values| !values.is_empty())
                            .ok_or("invalid JSON schema alternatives")?;
                        let rules = alternatives
                            .iter()
                            .map(|value| Self::compile(defs, value, depth + 1, budget))
                            .collect::<Result<Vec<_>>>()?;
                        match keyword {
                            "allOf" => Self::Intersection(rules),
                            "anyOf" => Self::Union(rules),
                            _ => Self::ExclusiveUnion(rules),
                        }
                    }
                };
                compound.push(rule);
            }
        }
        if let Some(remainder) = remainder {
            if !remainder.is_empty() {
                compound.push(Self::compile(
                    defs,
                    &Value::Object(remainder),
                    depth + 1,
                    budget,
                )?);
            }
            return Ok(Self::Intersection(compound));
        }
        let parsed: Schema =
            serde_json::from_value(value.clone()).map_err(|_| "unsupported JSON schema")?;
        let (kind, nullable) = match parsed.types.as_slice() {
            [kind] => (kind.as_str(), false),
            [a, b] if a == "null" && b != "null" => (b.as_str(), true),
            [a, b] if b == "null" && a != "null" => (a.as_str(), true),
            types if schema.len() == 1 && (2..=7).contains(&types.len()) => {
                let members = types
                    .iter()
                    .map(|kind| {
                        Self::compile(defs, &serde_json::json!({"type":[kind]}), depth + 1, budget)
                    })
                    .collect::<Result<_>>()?;
                return Ok(Self::Union(members));
            }
            _ => return Err("unsupported JSON schema type union"),
        };
        let applicable: &[&str] = match kind {
            "object" => &["properties", "required", "additionalProperties"],
            "array" => &["items", "minItems", "maxItems"],
            "string" => &["minLength", "maxLength"],
            "integer" | "number" => &[
                "minimum",
                "maximum",
                "exclusiveMinimum",
                "exclusiveMaximum",
                "multipleOf",
            ],
            "boolean" | "null" => &[],
            _ => return Err("unsupported JSON schema type"),
        };
        if schema
            .keys()
            .any(|key| key != "type" && !applicable.contains(&key.as_str()))
        {
            return Err("unsupported JSON schema keyword");
        }
        let rule = match kind {
            "object" => {
                if parsed.properties.len() > 64 {
                    return Err("expected JSON object with at most 64 named properties");
                }
                let additional = match schema.get("additionalProperties") {
                    None => Some(Box::new(Self::Structure)),
                    Some(value) if *value == serde_json::json!({"not":{}}) => None,
                    Some(value) => Some(Box::new(Self::compile(defs, value, depth + 1, budget)?)),
                };
                let mut fields = HashMap::with_capacity(parsed.properties.len());
                for (i, (name, child)) in parsed.properties.into_iter().enumerate() {
                    fields.insert(
                        name,
                        (1 << i, Self::compile(defs, &child, depth + 1, budget)?),
                    );
                }
                let mut required = 0;
                for key in parsed.required {
                    let (mask, _) = fields
                        .get(&key)
                        .ok_or("undeclared required JSON property")?;
                    if required & mask != 0 {
                        return Err("duplicate required JSON property");
                    }
                    required |= mask;
                }
                let fields = if fields.len() <= 4 {
                    Fields::Small(
                        fields
                            .into_iter()
                            .map(|(name, rule)| {
                                let mut prefix =
                                    serde_json::to_vec(&name).expect("string serializes to JSON");
                                prefix.push(b':');
                                SmallField {
                                    name,
                                    prefix: prefix.into_boxed_slice(),
                                    rule,
                                }
                            })
                            .collect(),
                    )
                } else {
                    Fields::Indexed(fields)
                };
                Self::Object {
                    fields,
                    required,
                    additional,
                }
            }
            "array" => {
                if parsed.min_items > parsed.max_items {
                    return Err("invalid JSON array bounds");
                }
                let items = match schema.get("items") {
                    Some(items) => Self::compile(defs, items, depth + 1, budget)?,
                    None => Self::Structure,
                };
                Self::Array {
                    items: Box::new(items),
                    minimum: parsed.min_items,
                    maximum: parsed.max_items,
                }
            }
            "string" => Self::String {
                minimum: parsed.min_length,
                maximum: parsed.max_length,
            },
            "integer" | "number" if schema.len() == 1 => Self::Number {
                integer: kind == "integer",
            },
            "integer" | "number" => {
                if schema
                    .iter()
                    .any(|(key, value)| key != "type" && !value.is_number())
                {
                    return Err("expected numeric JSON schema bounds");
                }
                let bounds: NumericBounds = serde_json::from_value(value.clone())
                    .map_err(|_| "invalid JSON numeric bounds")?;
                if bounds.multiple_of.is_some_and(|value| value <= 0.0) {
                    return Err("expected a positive JSON number divisor");
                }
                Self::ConstrainedNumber {
                    integer: kind == "integer",
                    bounds: Box::new(bounds),
                }
            }
            "boolean" => Self::Boolean,
            "null" => Self::Null,
            _ => unreachable!(),
        };
        Ok(if nullable {
            Self::Nullable(Box::new(rule))
        } else {
            rule
        })
    }

    fn choices(values: &[Value]) -> Self {
        let strings = values
            .iter()
            .map(|value| value.as_str().map(str::to_owned))
            .collect::<Option<Vec<_>>>();
        match strings {
            Some(strings) => Self::StringChoices(strings),
            None => Self::LiteralChoices(values.to_vec()),
        }
    }
}

/// What a copy of a value takes, in units of about 64 bytes.
pub(crate) fn weight(value: &Value) -> usize {
    match value {
        Value::String(text) => 1 + text.len() / 64,
        Value::Array(values) => 1 + values.iter().map(weight).sum::<usize>(),
        Value::Object(members) => {
            1 + members
                .iter()
                .map(|(name, value)| 1 + name.len() / 64 + weight(value))
                .sum::<usize>()
        }
        _ => 1,
    }
}

pub(crate) fn same_json(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same_json(a, b))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(k, a)| b.get(k).is_some_and(|b| same_json(a, b)))
        }
        _ => a == b,
    }
}

struct JsonInput<'a> {
    remaining: &'a [u8],
    optimized: bool,
    last_wins: bool,
    /// What is left of the bytes alternatives may read again. Zero ends the evaluation.
    reread: usize,
    /// What the parts of the contract that need a parsed value may still evaluate, together.
    visits: usize,
}

/// The bytes one evaluation of `bytes` may read again, with `levels` more readings of each of them.
fn reread_for(bytes: &[u8], levels: usize) -> usize {
    bytes
        .len()
        .saturating_mul(REREAD_FACTOR + levels)
        .saturating_add(REREAD_FLOOR)
}

/// A flat million refused a large document with more values than that, all of them valid.
fn visits_for(bytes: &[u8]) -> usize {
    crate::json_schema::MAX_SCHEMA_VISITS.saturating_add(bytes.len())
}

fn whitespace(b: u8) -> bool {
    matches!(b, b' ' | b'\r' | b'\n' | b'\t')
}

impl<'a> JsonInput<'a> {
    fn tail(&mut self) -> &'a [u8] {
        while let [first, rest @ ..] = self.remaining {
            if !whitespace(*first) {
                break;
            }
            self.remaining = rest;
        }
        self.remaining
    }

    fn take(&mut self, prefix: &[u8]) -> bool {
        if let Some(rest) = self.tail().strip_prefix(prefix) {
            self.remaining = rest;
            return true;
        }
        false
    }

    fn string(&mut self) -> Result<Cow<'a, str>> {
        let raw = self.tail();
        let text = raw.strip_prefix(b"\"").ok_or("expected JSON string")?;
        let next = if self.optimized {
            // One pass finds the end and says whether the body needs UTF-8 validation at all;
            // a non-ASCII byte no longer sends the string back to a second and third scan.
            let (stop, ascii) = scan::json_string_stop(text).ok_or("unterminated JSON string")?;
            match text[stop] {
                b'"' => {
                    let body = &text[..stop];
                    let value = if ascii {
                        // SAFETY: the scan proved every byte before the quote is ASCII.
                        unsafe { str::from_utf8_unchecked(body) }
                    } else {
                        scan::utf8(body).ok_or("invalid JSON UTF-8")?
                    };
                    self.remaining = &text[stop + 1..];
                    return Ok(Cow::Borrowed(value));
                }
                b'\\' => stop,
                _ => return Err("unescaped JSON control character"),
            }
        } else {
            let next = text
                .iter()
                .position(|&b| matches!(b, b'"' | b'\\'))
                .ok_or("unterminated JSON string")?;
            if text[next] == b'"' {
                let body = &text[..next];
                if !body.iter().all(|&b| b >= 0x20) {
                    return Err("unescaped JSON control character");
                }
                let value = str::from_utf8(body).map_err(|_| "invalid JSON UTF-8")?;
                self.remaining = &text[next + 1..];
                return Ok(Cow::Borrowed(value));
            }
            next
        };
        let mut tail = &text[next..];
        while let Some(index) = memchr2(b'"', b'\\', tail) {
            if tail[index] == b'"' {
                self.remaining = &tail[index + 1..];
                let token = &raw[..raw.len() - self.remaining.len()];
                return serde_json::from_slice::<String>(token)
                    .map(Cow::Owned)
                    .map_err(|_| "invalid JSON escape");
            }
            tail = tail.get(index + 2..).ok_or("unterminated JSON escape")?;
        }
        Err("unterminated JSON string")
    }

    /// Goes back to `start` for another rule over the same bytes, and pays for the bytes read since.
    /// Nested alternatives multiply their readings, so the total is bounded apart from the depth.
    fn rewind(&mut self, start: &'a [u8]) {
        let read = start.len().saturating_sub(self.remaining.len());
        self.reread = self.reread.saturating_sub(read + 1);
        self.remaining = start;
    }

    fn value(&mut self, schema: &Json, depth: usize, array: usize) -> Result<()> {
        if depth == 0 {
            return Err("JSON depth exceeded");
        }
        if self.reread == 0 {
            return Err(OUT_OF_EVALUATIONS);
        }
        match schema {
            Json::Structure => self.structure(depth, array)?,
            Json::General(schema) => {
                let token = self.tail();
                let verdict = if token.first() == Some(&b'"') {
                    let text = self.string()?;
                    schema.accepts_text(&text)
                } else {
                    self.structure(depth, array)?;
                    None
                };
                let accepted = match verdict {
                    Some(accepted) => accepted,
                    None => {
                        let token = str::from_utf8(&token[..token.len() - self.remaining.len()])
                            .map_err(|_| "invalid JSON UTF-8")?;
                        schema
                            .accepts(Part::Text(token), &mut self.visits, &mut self.reread)
                            .map_err(|_| {
                                // Not a verdict, so it ends the evaluation whatever encloses this part.
                                self.reread = 0;
                                OUT_OF_EVALUATIONS
                            })?
                    }
                };
                if !accepted {
                    return Err("JSON value failed schema validation");
                }
            }
            Json::Object {
                fields,
                required,
                additional,
            } => {
                if !self.take(b"{") {
                    return Err("expected JSON object");
                }
                if self.last_wins {
                    return self.last_object(
                        fields,
                        *required,
                        additional.as_deref(),
                        depth,
                        array,
                    );
                }
                let mut seen = 0;
                let mut unknown = None;
                if !self.take(b"}") {
                    let mut keys = 0;
                    loop {
                        keys += 1;
                        if keys > MAX_JSON_OBJECT_KEYS {
                            return Err("JSON object key limit exceeded");
                        }
                        let (mask, field) =
                            self.object_field(fields, additional.as_deref(), &mut unknown)?;
                        if seen & mask != 0 {
                            return Err("duplicate JSON property");
                        }
                        seen |= mask;
                        self.value(field, depth - 1, array)?;
                        if self.take(b"}") {
                            break;
                        }
                        if !self.take(b",") {
                            return Err("expected JSON member delimiter");
                        }
                    }
                }
                if seen & required != *required {
                    return Err("missing required JSON property");
                }
            }
            Json::Array {
                items,
                minimum,
                maximum,
            } => {
                self.array(items, depth, array, *minimum, array.min(*maximum))?;
            }
            Json::String { minimum, maximum } => {
                let value = self.string()?;
                if (!self.optimized || value.len() > *maximum || value.len().div_ceil(4) < *minimum)
                    && !(*minimum..=*maximum).contains(&value.chars().count())
                {
                    return Err("JSON string length out of range");
                }
            }
            Json::Number { integer } => self.number(*integer)?,
            Json::ConstrainedNumber { integer, bounds } => {
                let token = self.number_token();
                let _: serde_json::Number =
                    serde_json::from_slice(token).map_err(|_| "invalid JSON number")?;
                let value = str::from_utf8(token)
                    .ok()
                    .and_then(|token| token.parse::<f64>().ok())
                    .ok_or("invalid JSON number")?;
                if !numeric_type_matches(value, *integer) || !bounds.matches(value) {
                    return Err("JSON number failed schema bounds");
                }
            }
            Json::Boolean if self.take(b"true") || self.take(b"false") => {}
            Json::Null if self.take(b"null") => {}
            Json::Nullable(rule) => {
                if !self.take(b"null") {
                    self.value(rule, depth, array)?;
                }
            }
            Json::Union(rules) => {
                let start = self.remaining;
                if !rules.iter().any(|rule| {
                    self.rewind(start);
                    self.value(rule, depth, array).is_ok()
                }) {
                    return Err("JSON value failed schema type union");
                }
            }
            Json::Intersection(rules) => {
                let start = self.remaining;
                for rule in rules {
                    self.rewind(start);
                    self.value(rule, depth, array)?;
                }
            }
            Json::ExclusiveUnion(rules) => {
                let start = self.remaining;
                let mut end = None;
                for rule in rules {
                    self.rewind(start);
                    if self.value(rule, depth, array).is_ok()
                        && end.replace(self.remaining).is_some()
                    {
                        return Err("JSON value matched multiple schema alternatives");
                    }
                }
                self.remaining = end.ok_or("JSON value matched no schema alternatives")?;
            }
            Json::Negated(rule) => {
                let start = self.remaining;
                if self.value(rule, depth, array).is_ok() {
                    return Err("JSON value matched a prohibited schema");
                }
                self.rewind(start);
                self.structure(depth, array)?;
            }
            Json::Conditional {
                test,
                when_true,
                when_false,
            } => {
                let start = self.remaining;
                let rule = if self.value(test, depth, array).is_ok() {
                    when_true
                } else {
                    when_false
                };
                self.rewind(start);
                self.value(rule, depth, array)?;
            }
            Json::StringChoices(choices) => {
                let value = self.string()?;
                if !choices.iter().any(|choice| choice == &value) {
                    return Err("unexpected JSON string literal");
                }
            }
            Json::LiteralChoices(choices) => {
                let token = self.tail();
                self.structure(depth, array)?;
                let token = str::from_utf8(&token[..token.len() - self.remaining.len()])
                    .map_err(|_| "invalid JSON UTF-8")?;
                let known = listed(choices, Part::Text(token), &mut self.reread).map_err(|_| {
                    self.reread = 0;
                    OUT_OF_EVALUATIONS
                })?;
                if !known {
                    return Err("unexpected JSON literal");
                }
            }
            _ => return Err("unexpected JSON token"),
        }
        Ok(())
    }

    fn last_object(
        &mut self,
        fields: &Fields,
        required: u64,
        additional: Option<&Json>,
        depth: usize,
        array: usize,
    ) -> Result<()> {
        let mut members = HashMap::new();
        let mut seen = 0;
        if !self.take(b"}") {
            let mut keys = 0;
            loop {
                keys += 1;
                if keys > MAX_JSON_OBJECT_KEYS {
                    return Err("JSON object key limit exceeded");
                }
                let name = self.string()?;
                if !self.take(b":") {
                    return Err("missing JSON colon");
                }
                let rule = if let Some((mask, rule)) = fields.get(name.as_ref()) {
                    seen |= mask;
                    rule
                } else {
                    additional.ok_or("unknown JSON property")?
                };
                let start = self.tail();
                self.value(&Json::Structure, depth - 1, array)?;
                let span = &start[..start.len() - self.remaining.len()];
                members.insert(name, (span, rule));
                if self.take(b"}") {
                    break;
                }
                if !self.take(b",") {
                    return Err("expected JSON member delimiter");
                }
            }
        }
        if seen & required != required {
            return Err("missing required JSON property");
        }
        for (span, rule) in members.into_values() {
            let mut member = JsonInput {
                remaining: span,
                ..*self
            };
            let checked = member.value(rule, depth - 1, array);
            self.reread = member.reread.saturating_sub(span.len() + 1);
            self.visits = member.visits;
            checked?;
            if !member.tail().is_empty() {
                return Err("trailing JSON data");
            }
        }
        Ok(())
    }

    fn object_field<'f>(
        &mut self,
        fields: &'f Fields,
        additional: Option<&'f Json>,
        unknown: &mut Option<HashSet<Cow<'a, str>>>,
    ) -> Result<(u64, &'f Json)> {
        if self.optimized
            && let Fields::Small(fields) = fields
        {
            let raw = self.tail();
            for field in fields {
                if !field.prefix.is_empty()
                    && let Some(rest) = raw.strip_prefix(field.prefix.as_ref())
                {
                    self.remaining = rest;
                    return Ok((field.rule.0, &field.rule.1));
                }
            }
        }
        let name = self.string()?;
        if !self.take(b":") {
            return Err("missing JSON colon");
        }
        if let Some((mask, rule)) = fields.get(name.as_ref()) {
            return Ok((*mask, rule));
        }
        let rule = additional.ok_or("unknown JSON property")?;
        if !unknown.get_or_insert_with(HashSet::new).insert(name) {
            return Err("duplicate JSON property");
        }
        Ok((0, rule))
    }

    fn array(
        &mut self,
        items: &Json,
        depth: usize,
        array: usize,
        minimum: usize,
        maximum: usize,
    ) -> Result<()> {
        if !self.take(b"[") {
            return Err("expected JSON array");
        }
        let check_size = |size| {
            if size >= minimum {
                Ok(())
            } else {
                Err("JSON array too short")
            }
        };
        if self.take(b"]") {
            return check_size(0);
        }
        for index in 0..maximum {
            self.value(items, depth - 1, array)?;
            if self.take(b"]") {
                return check_size(index + 1);
            }
            if !self.take(b",") {
                return Err("expected JSON array delimiter");
            }
        }
        Err("JSON array too long")
    }

    fn number_token(&mut self) -> &'a [u8] {
        let raw = self.tail();
        let end = raw
            .iter()
            .position(|&b| whitespace(b) || matches!(b, b',' | b']' | b'}'))
            .unwrap_or(raw.len());
        self.remaining = &raw[end..];
        &raw[..end]
    }

    fn number(&mut self, integer: bool) -> Result<()> {
        let token = self.number_token();
        if !self.optimized || !plain_integer(token) {
            let number: serde_json::Number =
                serde_json::from_slice(token).map_err(|_| "invalid JSON number")?;
            if integer
                && !number.is_i64()
                && !number.is_u64()
                && number.as_f64().is_none_or(|n| n.trunc() != n)
            {
                return Err("expected JSON integer");
            }
        }
        Ok(())
    }

    fn explain_structure(
        &mut self,
        path: &str,
        depth: usize,
        array: usize,
        max_depth: usize,
    ) -> std::result::Result<(), Issue> {
        let issue = |message: String| Issue {
            path: if path.is_empty() {
                "/".into()
            } else {
                path.into()
            },
            rule: "json",
            message,
            quoted: 0,
        };
        if depth == 0 {
            return Err(issue(format!("nested deeper than {max_depth} levels")));
        }
        match self.tail().first().copied() {
            Some(b'{') => {
                self.take(b"{");
                if self.take(b"}") {
                    return Ok(());
                }
                let mut keys = HashSet::new();
                for count in 0..=MAX_JSON_OBJECT_KEYS {
                    if self.tail().first() != Some(&b'"') {
                        return Err(issue("expected a quoted object key".into()));
                    }
                    let name = self.string().map_err(|why| issue(why.into()))?;
                    if count == MAX_JSON_OBJECT_KEYS {
                        return Err(issue(format!(
                            "object with more than {MAX_JSON_OBJECT_KEYS} keys"
                        )));
                    }
                    if !self.last_wins && !keys.insert(name.clone()) {
                        return Err(issue(format!(
                            "duplicate object key \"{name}\": two parsers can disagree about which value wins, so the document is refused rather than interpreted"
                        )));
                    }
                    if !self.take(b":") {
                        return Err(issue(format!("expected \":\" after key \"{name}\"")));
                    }
                    let key = name.replace('~', "~0").replace('/', "~1");
                    self.explain_structure(&format!("{path}/{key}"), depth - 1, array, max_depth)?;
                    if self.take(b"}") {
                        return Ok(());
                    }
                    if self.tail().is_empty() {
                        return Err(issue("unterminated object".into()));
                    }
                    if !self.take(b",") {
                        return Err(issue("expected \",\" or \"}\" in an object".into()));
                    }
                }
                unreachable!("object key ceiling terminates the scan")
            }
            Some(b'[') => {
                self.take(b"[");
                if self.take(b"]") {
                    return Ok(());
                }
                for index in 0..array {
                    self.explain_structure(
                        &format!("{path}/{index}"),
                        depth - 1,
                        array,
                        max_depth,
                    )?;
                    if self.take(b"]") {
                        return Ok(());
                    }
                    if self.tail().is_empty() {
                        return Err(issue("unterminated array".into()));
                    }
                    if !self.take(b",") {
                        return Err(issue("expected \",\" or \"]\" in an array".into()));
                    }
                }
                Err(issue(format!("array longer than {array} elements")))
            }
            Some(b'"') => self.string().map(|_| ()).map_err(|why| issue(why.into())),
            Some(b'-' | b'0'..=b'9') => self.number(false).map_err(|why| issue(why.into())),
            None => Err(issue("unexpected end of input".into())),
            Some(other) => {
                let word = match other {
                    b't' => b"true".as_slice(),
                    b'f' => b"false".as_slice(),
                    b'n' => b"null".as_slice(),
                    _ => {
                        return Err(issue(format!(
                            "unexpected character \"{}\"",
                            String::from_utf8_lossy(self.tail()).chars().next().unwrap()
                        )));
                    }
                };
                if self.take(word) {
                    Ok(())
                } else {
                    Err(Issue {
                        path: "/".into(),
                        rule: "json",
                        message: format!("unexpected character \"{}\"", char::from(other)),
                        quoted: 0,
                    })
                }
            }
        }
    }

    fn structure(&mut self, depth: usize, array: usize) -> Result<()> {
        match self.tail().first() {
            Some(b'{') => {
                self.take(b"{");
                if self.take(b"}") {
                    return Ok(());
                }
                let mut keys = HashSet::new();
                let mut count = 0;
                loop {
                    count += 1;
                    if count > MAX_JSON_OBJECT_KEYS {
                        return Err("JSON object key limit exceeded");
                    }
                    let name = self.string()?;
                    if (!self.last_wins && !keys.insert(name)) || !self.take(b":") {
                        return Err("duplicate property or missing colon");
                    }
                    self.value(&Json::Structure, depth - 1, array)?;
                    if self.take(b"}") {
                        return Ok(());
                    }
                    if !self.take(b",") {
                        return Err("expected JSON member delimiter");
                    }
                }
            }
            Some(b'[') => self.array(&Json::Structure, depth, array, 0, array),
            Some(b'"') => self.string().map(|_| ()),
            Some(b't' | b'f') => self.value(&Json::Boolean, depth, array),
            Some(b'n') => self.value(&Json::Null, depth, array),
            Some(b'-' | b'0'..=b'9') => self.number(false),
            _ => Err("unexpected JSON token"),
        }
    }
}

fn plain_integer(token: &[u8]) -> bool {
    let digits = token.strip_prefix(b"-").unwrap_or(token);
    match digits {
        [b'0'] => true,
        [b'1'..=b'9', tail @ ..] if tail.len() < 18 => tail.iter().all(u8::is_ascii_digit),
        _ => false,
    }
}

#[derive(Deserialize)]
pub struct Xsd {
    elements: HashMap<String, Declaration>,
    #[serde(deserialize_with = "shared_types")]
    types: Arc<HashMap<String, XmlType>>,
}

fn shared_types<'de, D: serde::Deserializer<'de>>(
    input: D,
) -> std::result::Result<Arc<HashMap<String, XmlType>>, D::Error> {
    HashMap::deserialize(input).map(Arc::new)
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Declaration {
    pub(crate) qname: String,
    pub(crate) type_ref: String,
    #[serde(default)]
    pub(crate) nillable: bool,
    pub(crate) fixed: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct XmlType {
    pub(crate) kind: String,
    pub(crate) text_type_ref: Option<String>,
    pub(crate) particle: Option<Particle>,
    #[serde(default)]
    pub(crate) attributes: Vec<crate::xsd_schema::Attribute>,
    #[serde(default)]
    pub(crate) any_attribute: bool,
    #[serde(default)]
    pub(crate) mixed: bool,
    #[serde(flatten)]
    pub(crate) simple: crate::xsd_schema::Simple,
}

#[derive(Deserialize)]
pub(crate) struct Particle {
    pub(crate) kind: String,
    pub(crate) min: Value,
    pub(crate) max: Value,
    #[serde(default)]
    pub(crate) items: Vec<Particle>,
    pub(crate) decl: Option<Declaration>,
}

impl Particle {
    fn once(&self, kind: &str) -> bool {
        self.kind == kind && self.min == 1 && self.max == 1
    }
}

/// What an element without children may hold.
enum Text {
    /// `xsd:string`: any characters XML allows.
    Any,
    /// A value of the named simple type.
    Typed(Box<str>),
}

/// The fast path over a SOAP document: it reads the document once and keeps none of it. It only ever accepts, so
/// whatever it has no rule for is an error here and is judged by `xsd_schema::Schema`, which builds the whole
/// tree. One `int` among the declarations used to send every document there, with a third of the CPU of a mix
/// of large bodies (reports/gateway-capacity.md, "Large bodies and slow backends").
pub struct Xml {
    namespace: String,
    local: String,
    text: Option<Text>,
    min: usize,
    max: usize,
    children: Vec<Xml>,
}

struct Element<'a, 'b> {
    rule: &'a Xml,
    next: usize,
    occurrences: usize,
    /// The text of an element of a simple type, which is judged when the element ends.
    value: Option<Cow<'b, str>>,
}

impl<'a> Element<'a, '_> {
    fn child(&mut self, uri: &str, local: &str) -> Result<&'a Xml> {
        while let Some(child) = self.rule.children.get(self.next) {
            if self.occurrences < child.max && child.matches(uri, local) {
                self.occurrences += 1;
                if self.occurrences == child.max {
                    self.next += 1;
                    self.occurrences = 0;
                }
                return Ok(child);
            }
            if self.occurrences < child.min {
                return Err("unexpected XSD child");
            }
            self.next += 1;
            self.occurrences = 0;
        }
        Err("unexpected XSD child")
    }

    fn any_text(&self) -> bool {
        matches!(self.rule.text, Some(Text::Any))
    }

    fn complete(&self) -> bool {
        let Some((current, following)) = self.rule.children[self.next..].split_first() else {
            return true;
        };
        self.occurrences >= current.min && following.iter().all(|child| child.min == 0)
    }
}

impl Xml {
    fn compile(xsd: &Xsd, decl: &Declaration, depth: usize, budget: &mut usize) -> Result<Self> {
        *budget = budget
            .checked_sub(1)
            .ok_or("XSD declaration expands past the inlined rule limit")?;
        // A nillable declaration is the ordinary one until an element says `xsi:nil`, and that attribute is an
        // error to `document`, as is each optional one below.
        if decl.qname.is_empty() || decl.fixed.is_some() || depth > 32 {
            return Err("unsupported XSD declaration");
        }
        let (namespace, local) = match decl.qname.strip_prefix('{') {
            Some(name) => name.split_once('}').ok_or("invalid XSD qualified name")?,
            None => ("", decl.qname.as_str()),
        };
        const BUILTIN: &str = "{http://www.w3.org/2001/XMLSchema}";
        let text = match decl.type_ref.strip_prefix(BUILTIN) {
            Some("string") => Some(Text::Any),
            Some("anyType") => return Err("unsupported XSD content model"),
            Some(_) => Some(Text::Typed(decl.type_ref.as_str().into())),
            None => xsd
                .types
                .get(&decl.type_ref)
                .filter(|kind| kind.kind == "simple")
                .map(|_| Text::Typed(decl.type_ref.as_str().into())),
        };
        let mut children = Vec::new();
        if text.is_none() {
            let kind = xsd.types.get(&decl.type_ref).ok_or("missing XSD type")?;
            if kind.kind != "complex"
                || kind.mixed
                || kind.text_type_ref.is_some()
                || kind.attributes.iter().any(|attribute| attribute.required())
            {
                return Err("unsupported XSD content model");
            }
            let sequence = kind
                .particle
                .as_ref()
                .filter(|p| p.once("sequence"))
                .ok_or("expected XSD sequence")?;
            for entry in &sequence.items {
                if entry.kind != "element" {
                    return Err("unsupported XSD particle");
                }
                let min = entry
                    .min
                    .as_u64()
                    .and_then(|value| usize::try_from(value).ok());
                let max = if entry.max == -1 {
                    Some(usize::MAX)
                } else {
                    entry
                        .max
                        .as_u64()
                        .and_then(|value| usize::try_from(value).ok())
                };
                let (Some(min), Some(max)) = (min, max) else {
                    return Err("invalid XSD element occurrence bounds");
                };
                if max < min {
                    return Err("invalid XSD element occurrence range");
                }
                let mut child = Self::compile(
                    xsd,
                    entry.decl.as_ref().ok_or("missing XSD declaration")?,
                    depth + 1,
                    budget,
                )?;
                child.min = min;
                child.max = max;
                children.push(child);
            }
        }
        Ok(Self {
            namespace: namespace.into(),
            local: local.into(),
            text,
            min: 1,
            max: 1,
            children,
        })
    }

    fn matches(&self, uri: &str, local: &str) -> bool {
        &*self.local == local && &*self.namespace == uri
    }

    fn document(
        &self,
        bytes: &[u8],
        full: &crate::xsd_schema::Schema,
        depth: usize,
        max: usize,
        optimized: bool,
    ) -> Result<()> {
        let mut reader = NsReader::from_reader(bytes);
        let config = reader.config_mut();
        config.expand_empty_elements = true;
        config.check_comments = true;
        let mut stack: Vec<Element<'_, '_>> = Vec::with_capacity(depth.min(16));
        let mut count = 0;
        loop {
            let initial = reader.buffer_position() == 0;
            let (namespace, event) = reader.read_resolved_event().map_err(|_| "malformed XML")?;
            match event {
                Event::Start(start) => {
                    if count == max || stack.len() >= depth {
                        return Err("XML structure exceeds configured limits");
                    }
                    let uri = match namespace {
                        ResolveResult::Bound(ref uri) => uri.as_ref(),
                        ResolveResult::Unbound => "",
                        ResolveResult::Unknown(_) => return Err("unbound XML prefix"),
                    };
                    let qualified = start.name();
                    if qualified.as_ref().matches(':').count() > 1 {
                        return Err("unexpected XML qualified name");
                    }
                    let local = start.local_name();
                    let rule = match stack.last_mut() {
                        Some(parent) => parent.child(uri, local.as_ref())?,
                        None if count == 0 && self.matches(uri, local.as_ref()) => self,
                        None => return Err("unexpected XML root"),
                    };
                    count += 1;
                    for (index, attribute) in start.attributes().enumerate() {
                        if index == crate::xsd_schema::MAX_ATTRIBUTES {
                            return Err("too many XML attributes");
                        }
                        let attr = attribute.map_err(|_| "invalid XML attribute")?;
                        let key = attr.key.as_ref();
                        if key != "xmlns" && !key.strip_prefix("xmlns:").is_some_and(valid_prefix) {
                            return Err("XSD disallows this attribute");
                        }
                        let value = attr.value.as_ref();
                        if !valid_xml_characters(value.as_bytes(), optimized)
                            || value.contains(['<', '&'])
                        {
                            return Err("unsupported XML namespace declaration");
                        }
                    }
                    stack.push(Element {
                        rule,
                        next: 0,
                        occurrences: 0,
                        value: None,
                    });
                }
                Event::End(_) => {
                    let element = stack.pop().ok_or("unmatched XML end")?;
                    if !element.complete() {
                        return Err("missing XSD child");
                    }
                    if let Some(Text::Typed(name)) = &element.rule.text {
                        let value = element.value.as_deref().unwrap_or_default();
                        full.value(value, name, depth - stack.len())?;
                    }
                }
                Event::Text(text) => {
                    if let Some(Element {
                        rule:
                            Xml {
                                text: Some(kind), ..
                            },
                        value,
                        ..
                    }) = stack.last_mut()
                    {
                        if !valid_xml_characters(text.as_bytes(), optimized) || text.contains("]]>")
                        {
                            return Err("invalid XML text");
                        }
                        if matches!(kind, Text::Typed(_)) {
                            // Text in pieces, or with a line end XML rewrites, is not the value as it stands.
                            if value.is_some() || text.contains('\r') {
                                return Err("unsupported XML text");
                            }
                            *value = Some(text.into_inner());
                        }
                    } else if !text.bytes().all(whitespace) {
                        return Err("unexpected XML text");
                    }
                }
                Event::CData(text) if !stack.is_empty() => {
                    if stack.last().is_some_and(Element::any_text) {
                        if !valid_xml_characters(text.as_bytes(), optimized) {
                            return Err("invalid XML CDATA");
                        }
                    } else if stack
                        .last()
                        .is_some_and(|element| element.rule.text.is_some())
                        || !text.bytes().all(whitespace)
                    {
                        return Err("unexpected XML CDATA");
                    }
                }
                Event::GeneralRef(reference) if !stack.is_empty() => {
                    let character =
                        xml_reference(reference.as_ref()).ok_or("unsupported XML entity")?;
                    if !stack.last().is_some_and(Element::any_text)
                        && (stack
                            .last()
                            .is_some_and(|element| element.rule.text.is_some())
                            || !matches!(character, ' ' | '\t' | '\r' | '\n'))
                    {
                        return Err("unexpected XML entity");
                    }
                }
                Event::Comment(comment) => {
                    if !valid_xml_characters(comment.as_bytes(), optimized) {
                        return Err("invalid XML comment");
                    }
                }
                Event::Decl(decl) if initial && decl.len() <= 250 => {
                    if decl
                        .version()
                        .map_err(|_| "invalid XML declaration")?
                        .as_ref()
                        != "1.0"
                        || decl.encoding().is_some_and(|encoding| {
                            !encoding.is_ok_and(|value| value.eq_ignore_ascii_case("utf-8"))
                        })
                        || !valid_xml_characters(decl.as_bytes(), optimized)
                    {
                        return Err("unsupported XML declaration");
                    }
                    // The reader exposes the declaration fields but does not check their order or duplicates.
                    let start = quick_xml::events::BytesStart::from_content(&*decl, 3);
                    let mut previous = 0;
                    for attribute in start.attributes() {
                        let attribute = attribute.map_err(|_| "invalid XML declaration")?;
                        let order = match (attribute.key.as_ref(), attribute.value.as_ref()) {
                            ("version", "1.0") => 1,
                            ("encoding", _) => 2,
                            ("standalone", "yes" | "no") => 3,
                            _ => return Err("invalid XML declaration attribute"),
                        };
                        if order <= previous {
                            return Err("invalid XML declaration order");
                        }
                        previous = order;
                    }
                }
                Event::Eof if stack.is_empty() && count != 0 => return Ok(()),
                _ => return Err("unsupported XML markup"),
            }
        }
    }
}

fn valid_prefix(name: &str) -> bool {
    // The qualification subset accepts ASCII namespace prefixes only.
    let Some((&first, rest)) = name.as_bytes().split_first() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == b'_')
        && rest
            .iter()
            .all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
}

pub(crate) fn xml_reference(token: &str) -> Option<char> {
    match token {
        "amp" => Some('&'),
        "lt" => Some('<'),
        "gt" => Some('>'),
        "quot" => Some('"'),
        "apos" => Some('\''),
        _ => numeric_reference(token),
    }
}

fn numeric_reference(token: &str) -> Option<char> {
    let token = token.strip_prefix('#')?;
    let (radix, digits) = token
        .strip_prefix('x')
        .map_or((10, token), |digits| (16, digits));
    if digits.is_empty()
        || !digits.bytes().all(|b| {
            if radix == 16 {
                b.is_ascii_hexdigit()
            } else {
                b.is_ascii_digit()
            }
        })
    {
        return None;
    }
    let n = u32::from_str_radix(digits, radix).ok()?;
    char::from_u32(n).filter(|&c| valid_xml_character(c))
}

fn valid_xml_character(c: char) -> bool {
    matches!(c, '\t' | '\n' | '\r' | '\u{20}'..='\u{d7ff}' | '\u{e000}'..='\u{fffd}' | '\u{10000}'..='\u{10ffff}')
}

pub(crate) fn valid_xml_characters(bytes: &[u8], optimized: bool) -> bool {
    if !optimized {
        return str::from_utf8(bytes).is_ok_and(|text| text.chars().all(valid_xml_character));
    }
    // Decoding every character of non-ASCII text ran at under 1 GB/s. In valid UTF-8 the only
    // characters `valid_xml_character` refuses are the ASCII controls and U+FFFE / U+FFFF
    // (surrogates cannot be encoded), so after the ASCII prefix three vector scans decide it.
    // The prefix ends on a block boundary after ASCII bytes, so the rest starts a character.
    let rest = &bytes[scan::xml_ascii_prefix(bytes)..];
    rest.is_empty()
        || (!scan::xml_forbidden_control(rest)
            && scan::utf8(rest).is_some()
            && !memmem::find_iter(rest, b"\xef\xbf")
                .any(|at| matches!(rest.get(at + 2), Some(0xbe | 0xbf))))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn checked_json(definition: Value) -> Validation {
        Validation::json(&Arc::new(json!({"root": definition})), "root", 16, 3000).unwrap()
    }

    /// `levels` definitions, each of which names the next one twice through `link`.
    fn doubling(levels: usize, link: impl Fn(String) -> Value) -> Value {
        let mut defs = serde_json::Map::new();
        for level in 0..levels {
            defs.insert(format!("d{level}"), link(format!("d{}", level + 1)));
        }
        defs.insert(format!("d{levels}"), json!({"type": ["integer"]}));
        Value::Object(defs)
    }

    #[test]
    fn a_soap_prefix_is_routed_whatever_its_text_decodes_to() {
        let open =
            r#"<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Header><note>"#;
        let scan = |bytes: &[u8]| soap_element(bytes, SoapVersion::V11, 12, 12);
        // The prefix the gateway reads can end inside a character: more of the body decides.
        let cut = [open.as_bytes(), b"caf\xc3"].concat();
        assert_eq!(scan(&cut), Ok(None));
        assert!(envelope_started(&cut));
        // ISO-8859-1 text ahead of the operation, on a route that validates nothing.
        let latin = [
            open.as_bytes(),
            b"caf\xe9</note></s:Header><s:Body><Ping xmlns=\"urn:p\"/></s:Body></s:Envelope>",
        ]
        .concat();
        assert_eq!(scan(&latin), Ok(Some("{urn:p}Ping".to_owned())));
    }

    #[test]
    fn a_reference_graph_that_doubles_is_not_written_out() {
        // 2^40 rules if each reference became a copy (review 2026-12-23 §H3).
        let defs = doubling(
            40,
            |next| json!({"type": ["object"], "properties": {"a": {"$ref": next}, "b": {"$ref": next}}}),
        );
        let started = std::time::Instant::now();
        let rule = Validation::json(&Arc::new(defs), "d0", 64, 16).unwrap();
        assert!(matches!(
            rule,
            Validation::Json {
                rule: Json::General(_),
                ..
            }
        ));
        assert!(rule.check(br#"{"a":{"b":{"a":{}}}}"#, true).is_ok());
        assert!(rule.check(br#"{"a":{"b":{"a":3}}}"#, true).is_err());
        assert!(started.elapsed() < std::time::Duration::from_secs(1));

        // A graph of the same shape that fits keeps the fast path.
        let small = doubling(
            6,
            |next| json!({"type": ["object"], "properties": {"a": {"$ref": next}, "b": {"$ref": next}}}),
        );
        let rule = Validation::json(&Arc::new(small), "d0", 64, 16).unwrap();
        assert!(matches!(
            rule,
            Validation::Json {
                rule: Json::Object { .. },
                ..
            }
        ));
    }

    #[test]
    fn a_keyword_without_a_fast_rule_leaves_the_rest_of_the_contract_on_the_fast_path() {
        let row = json!({
            "type": ["object"], "required": ["sku", "tags"], "additionalProperties": {"not": {}},
            "properties": {
                "sku": {"type": ["string"], "pattern": "^SKU-[0-9]{3}$"},
                "also": {"type": ["string"], "pattern": "^SKU-[0-9]{3}$"},
                "tags": {"type": ["array"], "uniqueItems": true, "items": {"type": ["string"]}}
            }
        });
        let rule = checked_json(json!({"type": ["array"], "items": row}));
        let Validation::Json {
            rule: Json::Array { items, .. },
            ..
        } = &rule
        else {
            panic!("the array is read as it stands");
        };
        let Json::Object {
            fields: Fields::Small(fields),
            ..
        } = items.as_ref()
        else {
            panic!("and so is each row");
        };
        let mut parts = fields.iter().filter_map(|field| match &field.rule.1 {
            Json::General(part) if field.name != "tags" => Some(part),
            _ => None,
        });
        let (first, second) = (parts.next().unwrap(), parts.next().unwrap());
        assert!(Arc::ptr_eq(first, second), "equal parts are compiled once");
        for optimized in [false, true] {
            for good in [
                r#"[{"sku":"SKU-123","tags":["a","b"]}]"#,
                r#"[{"tags":[],"sku":"\u0053KU-123"}]"#,
            ] {
                assert!(rule.check(good.as_bytes(), optimized).is_ok(), "{good}");
            }
            for bad in [
                r#"[{"sku":"SKU-12","tags":[]}]"#,
                r#"[{"sku":123,"tags":[]}]"#,
                r#"[{"sku":"SKU-123","tags":["a","a"]}]"#,
                r#"[{"sku":"SKU-123","tags":[{"a":1,"a":2}]}]"#,
                r#"[{"sku":"SKU-123"}]"#,
            ] {
                assert!(rule.check(bad.as_bytes(), optimized).is_err(), "{bad}");
            }
        }
        let bad = br#"[{"sku":"SKU-12","tags":[]}]"#;
        let issue = &rule.issues(bad, "").items[0];
        assert_eq!((issue.path.as_str(), issue.rule), ("/0/sku", "pattern"));
    }

    #[test]
    fn a_part_that_cannot_be_judged_refuses_the_value_under_a_negation() {
        // Each level of the part tries both branches, so the visits run out before the verdict.
        let mut defs = doubling(
            30,
            |next| json!({"anyOf": [{"$ref": next}, {"$ref": next}]}),
        );
        defs["d30"] = json!({"type": ["object"], "minProperties": 1});
        defs["root"] =
            json!({"not": {"type": ["array"], "uniqueItems": true, "items": {"$ref": "d0"}}});
        let rule = Validation::json(&Arc::new(defs), "root", 16, 10).unwrap();
        assert_eq!(rule.check(b"[{}]", true), Err(OUT_OF_EVALUATIONS));
    }

    #[test]
    fn running_out_of_evaluations_refuses_the_value_whatever_encloses_the_rule() {
        // Every branch reads the whole array again before it fails, and each level doubles the readings.
        let defs = doubling(
            10,
            |next| json!({"anyOf": [{"$ref": next}, {"$ref": next}]}),
        );
        let body = format!("[{}1]", "1,".repeat(20_000)).into_bytes();
        for wrapped in [json!({"$ref": "d0"}), json!({"not": {"$ref": "d0"}})] {
            let mut defs = defs.clone();
            defs["d10"] =
                json!({"type": ["array"], "items": {"type": ["integer"]}, "maxItems": 20_000});
            defs["root"] = wrapped;
            let rule = Validation::json(&Arc::new(defs), "root", 16, 30_000).unwrap();
            assert!(!matches!(
                rule,
                Validation::Json {
                    rule: Json::General(_),
                    ..
                }
            ));
            assert_eq!(
                rule.check(&body, true),
                Err("JSON schema evaluation budget exceeded")
            );
        }
    }

    #[test]
    fn last_wins_validates_the_final_member_but_scans_every_value() {
        let schema = json!({
            "type": ["object"],
            "properties": {"id": {"type": ["integer"]}},
            "required": ["id"],
            "additionalProperties": {"not": {}}
        });
        let strict = checked_json(schema.clone());
        let relaxed = checked_json(schema).with_last_wins(true);
        for optimized in [false, true] {
            let replaced = br#"{"id":"old","\u0069d":7}"#;
            assert!(strict.check(replaced, optimized).is_err());
            assert!(relaxed.check(replaced, optimized).is_ok());
            assert!(relaxed.check(br#"{"id":7,"id":"new"}"#, optimized).is_err());
            assert!(relaxed.check(br#"{"id":[,1],"id":7}"#, optimized).is_err());
        }
    }

    #[test]
    fn composed_schemas_check_literals_references_and_branch_counts() {
        let body = Validation::json(
            &Arc::new(json!({
                "number": {"type": ["integer"]},
                "root": {
                    "anyOf": [
                        {"$ref": "number", "not": {"const": 0}},
                        {"type": ["object"], "const": {"a": [1.0, true], "z": null}},
                        {"oneOf": [
                            {"enum": [false, null]},
                            {"const": false}
                        ]}
                    ],
                    "allOf": [{"not": {"const": 9}}]
                }
            })),
            "root",
            16,
            12,
        )
        .unwrap();
        for optimized in [false, true] {
            for value in [b"3".as_slice(), b"null", br#"{"z":null,"a":[1,true]}"#] {
                assert!(body.check(value, optimized).is_ok(), "{value:?}");
            }
            for value in [b"9".as_slice(), b"0", b"false", br#"{"z":null,"a":[1,]}"#] {
                assert!(body.check(value, optimized).is_err(), "{value:?}");
            }
        }
    }

    #[test]
    fn conditional_schema_preserves_body_guards_in_both_branches() {
        let body = checked_json(json!({
            "nullableAny": true,
            "if": {"type": ["integer"], "minimum": 0},
            "then": {"const": 7},
            "else": {"enum": [-1, {"ok": true}]}
        }));
        for optimized in [false, true] {
            for value in [b"null".as_slice(), b"7", b"-1", br#"{"ok":true}"#] {
                assert!(body.check(value, optimized).is_ok(), "{value:?}");
            }
            for value in [
                b"8".as_slice(),
                b"-2",
                br#"{"ok":false,"ok":true}"#,
                br#"{"ok":true,}"#,
            ] {
                assert!(body.check(value, optimized).is_err(), "{value:?}");
            }
        }
    }

    #[test]
    fn numeric_schema_bounds_apply_to_bodies_and_coerced_parameters() {
        let decimal = checked_json(json!({
            "type":["number"],"exclusiveMinimum":-0.3,"exclusiveMaximum":0.4,
            "minimum":-0.5,"maximum":0.6,"multipleOf":0.1
        }));
        let integer = checked_json(json!({"type":["integer"],"minimum":-4,"maximum":2}));
        for optimized in [false, true] {
            for value in ["-0.2", "0.3", "2e-1", "-0"] {
                assert!(
                    decimal.check(value.as_bytes(), optimized).is_ok(),
                    "{value}"
                );
                assert_eq!(
                    decimal.check_coerced_number(value.parse().unwrap()),
                    Some(true)
                );
            }
            for value in ["-0.3", "0.4", "0.31", "1e309", "+0.1", "00.1"] {
                assert!(
                    decimal.check(value.as_bytes(), optimized).is_err(),
                    "{value}"
                );
            }
            for value in ["-4", "2.0"] {
                assert!(
                    integer.check(value.as_bytes(), optimized).is_ok(),
                    "{value}"
                );
                assert_eq!(
                    integer.check_coerced_number(value.parse().unwrap()),
                    Some(true)
                );
            }
            for value in ["-5", "3", "1.1"] {
                assert!(
                    integer.check(value.as_bytes(), optimized).is_err(),
                    "{value}"
                );
                assert_eq!(
                    integer.check_coerced_number(value.parse().unwrap()),
                    Some(false)
                );
            }
        }
    }

    #[test]
    fn open_json_objects_and_nullable_arrays_keep_structural_guards() {
        let open = checked_json(json!({
            "type":["object","null"], "required":["rows"],
            "properties":{"rows":{"type":["array"],"minItems":1,"maxItems":2}},
            "additionalProperties":{"type":["integer","null"]}
        }));
        let any = checked_json(json!({"type":["object"]}));
        for optimized in [false, true] {
            for input in [
                r#"null"#,
                r#"{"rows":[{"nested":true}],"x":null,"y":1e2}"#,
                r#"{"x":5,"rows":[false,null]}"#,
            ] {
                assert!(open.check(input.as_bytes(), optimized).is_ok(), "{input}");
            }
            for input in [
                r#"{"rows":[]}"#,
                r#"{"rows":[1,2,3]}"#,
                r#"{"rows":[1],"x":"5"}"#,
                r#"{"rows":[1],"x":1,"\u0078":2}"#,
                r#"{"x":1}"#,
            ] {
                assert!(open.check(input.as_bytes(), optimized).is_err(), "{input}");
            }
            assert!(
                any.check(br#"{"nested":{"thing":null}}"#, optimized)
                    .is_ok()
            );
            assert!(
                any.check(br#"{"nested":{"thing":1,"thing":2}}"#, optimized)
                    .is_err()
            );
        }
    }

    #[test]
    fn both_json_modes_enforce_structure_and_decoded_string_length() {
        let validator = checked_json(json!({
            "type":["object"],"additionalProperties":{"not":{}},"required":["name","list"],
            "properties":{"name":{"type":["string"],"minLength":1,"maxLength":2},
              "list":{"type":["array"],"maxItems":2,"items":{"type":["integer"]}}}
        }));
        for optimized in [false, true] {
            for input in [
                r#"{"name":"😀a","list":[1,2.0]}"#,
                r#"{"name":"\uD83D\uDE00a","list":[1e2,-1]}"#,
                r#"{"na\u006de":"a","list":[]}"#,
                r#"{ "list" : [], "name": "a" }"#,
            ] {
                assert!(
                    validator.check(input.as_bytes(), optimized).is_ok(),
                    "{input}"
                );
            }
            for input in [
                r#"{"name":"😀ab","list":[1]}"#,
                r#"{"name":"\uD83D","list":[]}"#,
                r#"{"name":"x","na\u006de":"a","list":[]}"#,
                r#"{"name":"x","name":"a","list":[]}"#,
                r#"{"name" "x","list":[]}"#,
                r#"{"name":"x","list":[1.25]}"#,
                r#"{"name":"x","list":[01]}"#,
                r#"{"name":"x","list":[1,2,3]}"#,
                r#"{"name":"x","list":[],}"#,
                r#"{"name":"x","list":[1,]}"#,
                r#"{"name":"x","list":[]}null"#,
                r#"{"name":"x","list":[],"extra":null}"#,
                r#"{"name":"x"}"#,
                "{\"name\":\"\u{001f}\",\"list\":[]}",
            ] {
                assert!(
                    validator.check(input.as_bytes(), optimized).is_err(),
                    "{input}"
                );
            }
            assert!(
                validator
                    .check(b"{\"name\":\"\xff\",\"list\":[]}", optimized)
                    .is_err()
            );
        }
    }

    fn soap_rule(
        version: SoapVersion,
        field_names: impl IntoIterator<Item = String>,
    ) -> Validation {
        let children = field_names.into_iter().map(|name| json!({"kind":"element","min":1,"max":1,
            "decl":{"qname":format!("{{urn:sample}}{name}"),"typeRef":"{http://www.w3.org/2001/XMLSchema}string"}})).collect::<Vec<_>>();
        let xsd = serde_json::from_value(json!({
            "elements":{"{urn:sample}Read":{"qname":"{urn:sample}Read","typeRef":"#1"}},
            "types":{"#1":{"kind":"complex","particle":{"kind":"sequence","min":1,"max":1,"items":children}}}
        })).unwrap();
        Validation::soap(&xsd, "{urn:sample}Read", version, 24, 2000).unwrap()
    }

    #[test]
    fn a_soap_document_of_typed_fields_is_judged_as_it_is_read_with_the_verdicts_of_the_full_check()
    {
        const XS: &str = "{http://www.w3.org/2001/XMLSchema}";
        let field = |name: &str, kind: &str, min: u32, nillable: bool| {
            json!({"kind":"element","min":min,"max":1,
                "decl":{"qname":format!("{{urn:sample}}{name}"),"typeRef":kind,"nillable":nillable}})
        };
        let xsd: Xsd = serde_json::from_value(json!({
            "elements":{"{urn:sample}Order":{"qname":"{urn:sample}Order","typeRef":"#1"}},
            "types":{
                "#1":{"kind":"complex",
                    "attributes":[{"qname":"note","typeRef":format!("{XS}string"),"use":"optional","fixed":null}],
                    "particle":{"kind":"sequence","min":1,"max":1,"items":[
                        field("id", &format!("{XS}int"), 1, false),
                        field("sku", "#2", 1, false),
                        field("price", &format!("{XS}decimal"), 0, true)]}},
                "#2":{"kind":"simple","builtin":"string","variety":"atomic","facets":{"patterns":["^S-[0-9]+$"]}}
            }
        })).unwrap();
        let validation =
            Validation::soap(&xsd, "{urn:sample}Order", SoapVersion::V11, 12, 40).unwrap();
        let Validation::Soap {
            rule: Some(rule),
            full,
            depth,
            count,
        } = &validation
        else {
            panic!("typed fields have a fast rule");
        };
        let order =
            r#"<s:Body><Order xmlns="urn:sample"><id>7</id><sku>S-1</sku></Order></s:Body>"#;
        for (header, fast) in [
            ("<s:Header/>", true),
            ("<s:Header> </s:Header>", true),
            ("<s:Header><a/></s:Header>", false),
        ] {
            let body = format!(r#"<s:Envelope xmlns:s="{SOAP11}">{header}{order}</s:Envelope>"#);
            let settled = rule.document(body.as_bytes(), full, *depth, *count, true);
            assert_eq!(settled.is_ok(), fast, "{header}: {settled:?}");
            assert!(validation.check(body.as_bytes(), true).is_ok(), "{header}");
        }
        // (the order's content, whether the fast rule settles it, whether it is valid)
        for (content, fast, valid) in [
            ("<id>7</id><sku>S-1</sku><price>1.50</price>", true, true),
            ("<id> 7 </id><sku>S-1</sku>", true, true),
            (
                "<id>7</id><sku>S-1</sku><price x:nil=\"true\"/>",
                false,
                true,
            ),
            ("<id>7</id><sku><![CDATA[S-1]]></sku>", false, true),
            ("<id>7</id><sku>S-<!-- -->1</sku>", false, true),
            ("<id>7</id><sku>S&#45;1</sku>", false, true),
            ("<id>7</id><sku>S-1</sku><price/>", false, false),
            ("<id>seven</id><sku>S-1</sku>", false, false),
            ("<id/><sku>S-1</sku>", false, false),
            ("<id>7</id><sku>T-1</sku>", false, false),
            ("<id>7</id>", false, false),
        ] {
            let body = format!(
                r#"<s:Envelope xmlns:s="{SOAP11}" xmlns:x="http://www.w3.org/2001/XMLSchema-instance"><s:Body><Order xmlns="urn:sample">{content}</Order></s:Body></s:Envelope>"#
            );
            for optimized in [false, true] {
                let settled = rule.document(body.as_bytes(), full, *depth, *count, optimized);
                assert_eq!(settled.is_ok(), fast, "{content}: {settled:?}");
                assert_eq!(
                    validation.check(body.as_bytes(), optimized).is_ok(),
                    valid,
                    "{content}"
                );
            }
        }
    }

    #[test]
    fn soap_twelve_uses_its_binding_namespace_for_selection_and_validation() {
        let body = format!(
            r#"<s:Envelope xmlns:s="{SOAP12}" xmlns:x="urn:sample"><s:Body><x:Read><x:value>ok</x:value></x:Read></s:Body></s:Envelope>"#
        );
        assert_eq!(
            soap_element(body.as_bytes(), SoapVersion::V12, 12, 12)
                .unwrap()
                .as_deref(),
            Some("{urn:sample}Read")
        );
        assert!(soap_element(body.as_bytes(), SoapVersion::V11, 12, 12).is_err());
        let contract = soap_rule(SoapVersion::V12, ["value".to_owned()]);
        assert!(contract.check(body.as_bytes(), true).is_ok());
        assert!(
            contract
                .check(body.replace(SOAP12, SOAP11).as_bytes(), true)
                .is_err()
        );
    }

    #[test]
    fn xsd_sequence_checks_local_element_occurrences_and_order() {
        let xsd = serde_json::from_value(json!({
            "elements": {"Read": {"qname": "Read", "typeRef": "#body"}},
            "types": {"#body": {"kind": "complex", "particle": {"kind": "sequence", "min": 1, "max": 1,
                "items": [
                    {"kind": "element", "min": 0, "max": 1,
                        "decl": {"qname": "first", "typeRef": "{http://www.w3.org/2001/XMLSchema}string"}},
                    {"kind": "element", "min": 1, "max": 2,
                        "decl": {"qname": "{urn:list}row", "typeRef": "{http://www.w3.org/2001/XMLSchema}string"}},
                    {"kind": "element", "min": 0, "max": -1,
                        "decl": {"qname": "tail", "typeRef": "{http://www.w3.org/2001/XMLSchema}string"}}
                ]
            }}}
        })).unwrap();
        let rule = Validation::soap(&xsd, "Read", SoapVersion::V12, 16, 16).unwrap();
        let wrap = |body: &str| {
            format!(
                r#"<s:Envelope xmlns:s="{SOAP12}" xmlns:r="urn:list"><s:Body><Read>{body}</Read></s:Body></s:Envelope>"#
            )
        };
        for body in ["<r:row/>", "<first/><r:row/><r:row/><tail/><tail/><tail/>"] {
            assert!(rule.check(wrap(body).as_bytes(), true).is_ok(), "{body}");
        }
        for body in [
            "<first/>",
            "<row/>",
            "<r:row/><r:row/><r:row/>",
            "<r:row/><first/>",
            "<tail/><r:row/>",
        ] {
            assert!(rule.check(wrap(body).as_bytes(), true).is_err(), "{body}");
        }
    }

    #[test]
    fn both_soap_modes_enforce_namespaces_and_xml_character_rules() {
        let validator = soap_rule(SoapVersion::V11, ["value".to_owned(), "tail".to_owned()]);
        let xml = |body: &str| {
            format!(
                r#"<s:Envelope xmlns:s="{SOAP11}" xmlns:x="urn:sample"><s:Body><x:Read>{body}</x:Read></s:Body></s:Envelope>"#
            )
        };
        for optimized in [false, true] {
            for body in [
                "<x:value>é &amp; &#x1F600;<![CDATA[<>]]></x:value><x:tail/>",
                "<x:value/><!-- valid --><x:tail></x:tail>",
                "<x:value p='yes'/><x:tail/>",
            ] {
                assert!(
                    validator.check(xml(body).as_bytes(), optimized).is_ok(),
                    "{body}"
                );
            }
            for body in [
                "<x:tail/><x:value/>",
                "<x:value/>",
                "<x:value/><x:tail/><x:tail/>",
                "<x:value xmlns:x='wrong'/><x:tail/>",
                "<q:value/><x:tail/>",
                "<x:value xmlns:y='z' xmlns:y='z'/><x:tail/>",
                "<x:value>&#0;</x:value><x:tail/>",
                "<x:value>&unknown;</x:value><x:tail/>",
                "<x:value>&;</x:value><x:tail/>",
                "<x:value>]]></x:value><x:tail/>",
                "<x:value></x:tail><x:tail/>",
                "<x:value><!-- bad--comment --></x:value><x:tail/>",
                "<x:value>&#x+20;</x:value><x:tail/>",
                "<x:value>\u{0001}</x:value><x:tail/>",
            ] {
                assert!(
                    validator.check(xml(body).as_bytes(), optimized).is_err(),
                    "{body}"
                );
            }
            let valid = xml("<x:value/><x:tail/>");
            let declared = format!(r#"<?xml version="1.0" encoding="UTF-8"?>{valid}"#);
            assert!(validator.check(declared.as_bytes(), optimized).is_ok());
            assert!(
                validator
                    .check(
                        format!("<!DOCTYPE s:Envelope>{valid}").as_bytes(),
                        optimized
                    )
                    .is_err()
            );
            assert!(
                validator
                    .check(format!("{valid}{valid}").as_bytes(), optimized)
                    .is_err()
            );
            assert!(
                validator
                    .check(format!("<![CDATA[]]>{valid}").as_bytes(), optimized)
                    .is_err()
            );
        }
    }

    // The optimized XML character check against the per-character definition, with every one-
    // and two-byte variation of a mixed Czech text at the positions around a block boundary:
    // invalid UTF-8, split sequences, controls, U+FFFE and U+FFFF all land on both paths.
    #[test]
    fn optimized_xml_characters_match_scalar() {
        let base = "Příliš žluťoučký kůň úpěl ďábelské ódy, \u{fffd}\t\r\n".repeat(3);
        let bytes = base.as_bytes();
        let cases = [
            &b"\xef\xbf\xbe"[..],
            b"\xef\xbf\xbf",
            b"\xef\xbf\xbd",
            b"\xed\xa0\x80",
            b"\xc3",
            b"\x00",
            b"\x1f",
            b"\x7f",
            b"\xf4\x90\x80\x80",
        ];
        let singles: Vec<[u8; 1]> = (0..=u8::MAX).map(|byte| [byte]).collect();
        for at in (0..bytes.len()).filter(|i| i % 7 == 0 || (56..72).contains(i)) {
            for insert in cases
                .iter()
                .copied()
                .chain(singles.iter().map(|byte| &byte[..]))
            {
                for prefix in [&b""[..], &[b'a'; 64][..]] {
                    let mut text = prefix.to_vec();
                    text.extend_from_slice(&bytes[..at]);
                    text.extend_from_slice(insert);
                    text.extend_from_slice(&bytes[at..]);
                    assert_eq!(
                        valid_xml_characters(&text, true),
                        valid_xml_characters(&text, false),
                        "{at} {insert:x?}"
                    );
                }
            }
        }
    }

    #[test]
    fn optimized_json_strings_match_scalar() {
        let validator = checked_json(json!({"type": ["string"]}));
        for text in [
            "\"Příliš žluťoučký kůň\"",
            "\"ascii only\"",
            "\"esc\\\"aped ř\"",
            "\"ř\\u0159\"",
            "\"ř\u{1}\"",
            "\"\u{1}\\n\"",
            "\"ř",
            "\"",
        ] {
            assert_eq!(
                validator.check(text.as_bytes(), true).is_ok(),
                validator.check(text.as_bytes(), false).is_ok(),
                "{text}"
            );
        }
        let mut invalid = b"\"\xc5\x99".to_vec();
        invalid.extend_from_slice(&[b'x'; 70]);
        invalid.extend_from_slice(b"\xc5\"");
        assert!(validator.check(&invalid, true).is_err());
        assert!(validator.check(&invalid, false).is_err());
    }

    #[test]
    #[ignore = "benchmark validation CPU on one pinned core in a release build"]
    fn profile_qualification_bodies() {
        use std::{hint::black_box, time::Instant};
        let json = || {
            checked_json(
                json!({"type":["object"],"additionalProperties":{"not":{}},"required":["id","title","rows"],
            "properties":{"id":{"type":["integer"]},"title":{"type":["string"],"maxLength":128},
            "rows":{"type":["array"],"maxItems":2048,"items":{"type":["object"],"additionalProperties":{"not":{}},"required":["id","message"],
                "properties":{"id":{"type":["integer"]},"message":{"type":["string"],"minLength":1,"maxLength":512}}}}}}),
            )
        };
        let row = "x".repeat(224);
        let rows: Vec<_> = (0..2048)
            .map(|id| format!(r#"{{"id":{id},"message":"{row}"}}"#))
            .collect();
        let json_body = format!(r#"{{"id":1,"title":"issue","rows":[{}]}}"#, rows.join(","));
        let text = "x".repeat(508_875 - 158);
        let envelope = |payload: &str| {
            format!(
                r#"<s:Envelope xmlns:s="{SOAP11}" xmlns:x="urn:sample"><s:Body><x:Read>{payload}</x:Read></s:Body></s:Envelope>"#
            )
        };
        let plain_xml = envelope(&format!("<x:value>{text}</x:value>"));
        let single = soap_rule(SoapVersion::V11, ["value".to_owned()]);
        let fields = (0..1024).map(|i| format!("v{i}")).collect::<Vec<_>>();
        let text = "x".repeat(478);
        let payload = fields
            .iter()
            .map(|id| format!("<x:{id}>{text}</x:{id}>"))
            .collect::<String>();
        let structured_xml = envelope(&payload);
        let structured = soap_rule(SoapVersion::V11, fields);
        assert_eq!(json_body.len(), 508_875);
        // The same shapes in Czech: one byte in eight is non-ASCII, which is what the estate's
        // own payloads look like and what sends every scan above off its ASCII fast path.
        let czech = |bytes: usize| {
            let sentence = "Příliš žluťoučký kůň úpěl ďábelské ódy. ";
            let mut text = sentence.repeat(bytes / sentence.len() + 1);
            let end = (0..=bytes)
                .rev()
                .find(|&i| text.is_char_boundary(i))
                .unwrap();
            text.truncate(end);
            text
        };
        let row = czech(224);
        let czech_rows: Vec<_> = (0..2048)
            .map(|id| format!(r#"{{"id":{id},"message":"{row}"}}"#))
            .collect();
        let czech_json = format!(
            r#"{{"id":1,"title":"issue","rows":[{}]}}"#,
            czech_rows.join(",")
        );
        let czech_xml = envelope(&format!("<x:value>{}</x:value>", czech(508_875 - 158)));
        let czech_single = soap_rule(SoapVersion::V11, ["value".to_owned()]);
        for (case, validator, body) in [
            ("JSON", json(), json_body),
            ("SOAP text", single, plain_xml),
            ("SOAP fields", structured, structured_xml),
            ("JSON Czech", json(), czech_json),
            ("SOAP text Czech", czech_single, czech_xml),
        ] {
            if case == "JSON"
                && let Validation::Json { .. } = &validator
            {
                fn use_layout(rule: &mut Json, indexed: bool) {
                    match rule {
                        Json::Object { fields, .. } => {
                            if indexed && let Fields::Small(entries) = fields {
                                *fields = Fields::Indexed(
                                    std::mem::take(entries)
                                        .into_iter()
                                        .map(|field| (field.name, field.rule))
                                        .collect(),
                                );
                            }
                            match fields {
                                Fields::Indexed(entries) => {
                                    for (_, child) in entries.values_mut() {
                                        use_layout(child, indexed);
                                    }
                                }
                                Fields::Small(entries) => {
                                    for field in entries {
                                        field.prefix = Box::default();
                                        use_layout(&mut field.rule.1, indexed);
                                    }
                                }
                            }
                        }
                        Json::Array { items, .. } => use_layout(items, indexed),
                        _ => {}
                    }
                }
                let without_prefixes = |indexed| {
                    let mut validation = json();
                    if let Validation::Json { rule, .. } = &mut validation {
                        use_layout(rule, indexed);
                    }
                    validation
                };
                let indexed = without_prefixes(true);
                let small = without_prefixes(false);
                for (layout, implementation) in [
                    ("hash-fields", &indexed),
                    ("small-fields", &small),
                    ("compiled-prefixes", &validator),
                ] {
                    let start = Instant::now();
                    for _ in 0..3000 {
                        black_box(implementation.check(black_box(body.as_bytes()), true)).unwrap();
                    }
                    println!(
                        "{case},{layout},{:.3} us/body",
                        start.elapsed().as_secs_f64() / 0.003
                    );
                }
            }
            for optimized in [false, true] {
                let start = Instant::now();
                for _ in 0..1000 {
                    black_box(validator.check(black_box(body.as_bytes()), optimized)).unwrap();
                }
                println!(
                    "{case},{} bytes,optimized={optimized},{:.3} us/body",
                    body.len(),
                    start.elapsed().as_secs_f64() * 1000.0
                );
            }
        }
    }
}

#[cfg(test)]
mod reader_and_xsd_tests {
    //! The instance's bounded JSON scan and its XSD checks on a SOAP payload, as the gateway runs them. These are
    //! the runtime halves of `test/jsonschema.test.ts` and `test/xsd.test.ts`; compiling the same constructs
    //! (SchemaCompiler, compileXsdSet, group expansion and its refusals) stays on the control plane.
    use super::*;
    use serde_json::{Map, Value, json};

    const XS_STRING: &str = "{http://www.w3.org/2001/XMLSchema}string";
    const XS_INT: &str = "{http://www.w3.org/2001/XMLSchema}int";
    const XS_DATE: &str = "{http://www.w3.org/2001/XMLSchema}date";
    const XS_DECIMAL: &str = "{http://www.w3.org/2001/XMLSchema}decimal";
    const XSI: &str = "http://www.w3.org/2001/XMLSchema-instance";

    /// The fast path and the full scan must give one verdict, which is returned.
    fn accepts(validator: &Validation, text: &str) -> bool {
        let fast = validator.check(text.as_bytes(), true).is_ok();
        let full = validator.check(text.as_bytes(), false).is_ok();
        assert_eq!(fast, full, "{text}");
        fast
    }

    fn structure() -> Validation {
        Validation::json_structure(32, 3000).unwrap()
    }

    /// Path, rule and message of the first issue reported for a refused text.
    fn first(validator: &Validation, text: &str) -> (String, &'static str, String) {
        let issues = validator.issues(text.as_bytes(), "rejected");
        let issue = &issues.items[0];
        (issue.path.clone(), issue.rule, issue.message.clone())
    }

    #[test]
    fn the_structure_scan_reads_what_json_parse_reads() {
        assert!(accepts(
            &structure(),
            r#"{"a":[1,2,{"b":"x"}],"c":null,"d":true,"e":-1.5e3}"#
        ));
        for number in [
            "0",
            "-0",
            "-3456",
            "999999999999999",
            "1000000000000000",
            "9007199254740993",
            "-9007199254740993",
            "2.2250738585072014e-308",
            "-0.0",
        ] {
            assert!(accepts(&structure(), number), "{number}");
        }
    }

    /// A number no IEEE double holds is not a JSON number this gateway will read: serde_json refuses the
    /// literal at `number()` (validation.rs), so the body is refused as an invalid JSON number. An earlier reader
    /// that once accepted it as Infinity has been removed, and a body the gateway cannot read as
    /// a number has no meaning to validate (gateway-qualification, "A JSON number Rust cannot represent").
    #[test]
    fn an_out_of_range_number_is_refused_as_an_invalid_json_number() {
        assert!(!accepts(&structure(), "1e400"));
        let (path, rule, message) = first(&structure(), "1e400");
        assert_eq!((path.as_str(), rule), ("/", "json"));
        assert!(message.contains("JSON number"), "{message}");
    }

    #[test]
    fn a_duplicate_key_is_refused_unless_last_wins_is_chosen() {
        let text = r#"{"a":1,"a":2}"#;
        assert!(!accepts(&structure(), text));
        let (path, rule, message) = first(&structure(), text);
        assert_eq!((path.as_str(), rule), ("/", "json"));
        assert!(message.contains(r#"duplicate object key "a""#), "{message}");
        assert!(accepts(&structure().with_last_wins(true), text));
    }

    #[test]
    fn decoded_duplicate_keys_are_found_past_the_second_name() {
        let text = r#"{"rows":[{"":1,"other":2,"\u006fther":3}]}"#;
        assert!(!accepts(&structure(), text));
        let (path, rule, _) = first(&structure(), text);
        assert_eq!((path.as_str(), rule), ("/rows/0", "json"));
        assert!(accepts(
            &structure(),
            r#"{"":1,"other":2,"third":3,"fourth":4}"#
        ));
        assert!(accepts(&structure().with_last_wins(true), text));
    }

    #[test]
    fn the_prototype_accessor_name_is_an_ordinary_key() {
        assert!(accepts(&structure(), r#"{"__proto__":{"field":1}}"#));
        let repeated = r#"{"__proto__":1,"\u005f_proto__":2}"#;
        assert!(!accepts(&structure(), repeated));
        assert!(accepts(&structure().with_last_wins(true), repeated));
    }

    #[test]
    fn depth_and_array_bounds_are_reported_with_their_limit() {
        let deep = format!("{}1{}", "[".repeat(40), "]".repeat(40));
        assert!(!accepts(&structure(), &deep));
        assert!(
            first(&structure(), &deep)
                .2
                .contains("nested deeper than 32")
        );
        let narrow = Validation::json_structure(32, 3).unwrap();
        assert!(!accepts(&narrow, "[1,2,3,4]"));
        assert!(
            first(&narrow, "[1,2,3,4]")
                .2
                .contains("array longer than 3 elements")
        );
    }

    #[test]
    fn control_characters_and_trailing_content_are_refused() {
        assert!(!accepts(&structure(), "\"a\nb\""));
        assert!(!accepts(&structure(), "{} {}"));
        let (path, rule, message) = first(&structure(), "{} {}");
        assert_eq!((path.as_str(), rule), ("/", "json"));
        assert!(message.contains("trailing content"), "{message}");
        assert!(!accepts(&structure(), "{"));
        assert!(!accepts(&structure(), r#"{"bad":"\u00pz"}"#));
    }

    #[test]
    fn long_string_runs_keep_their_escapes_and_stop_at_a_control_character() {
        let prefix = format!("\"{}", "z".repeat(12_000));
        let escaped = format!("{prefix}\\\"\\u00e9{}\"", "a".repeat(300));
        assert!(accepts(&structure(), &escaped));
        assert!(!accepts(&structure(), &format!("{prefix}\n\"")));
        assert!(!accepts(&structure(), &prefix));
        let run = "é😀".repeat(60);
        let object = format!("{{\"description\":\"{run}\\t{run}");
        let valid = format!("{object}\\u0000\\\"{run}\"}}");
        assert!(accepts(&structure(), &valid));
        for suffix in ["\u{1}\"}", "\\", ""] {
            assert!(
                !accepts(&structure(), &format!("{object}{suffix}")),
                "{suffix:?}"
            );
        }
    }

    #[test]
    fn strings_at_the_scan_boundary_keep_their_escapes() {
        for length in [7, 8, 9] {
            let prefix = format!("\"{}", "a".repeat(length));
            assert!(accepts(&structure(), &format!("{prefix}\\\"tail\"")));
            assert!(!accepts(&structure(), &format!("{prefix}\u{1}\"")));
        }
    }

    #[test]
    fn the_pointer_names_the_offending_value_and_escapes_its_key() {
        let pets = Validation::json_structure(32, 2).unwrap();
        let (path, _, _) = first(&pets, r#"{"pets":[{"id":1},{"id":[1,2,3]}]}"#);
        assert_eq!(path, "/pets/1/id");
        let slashed = Validation::json_structure(32, 1).unwrap();
        let (path, _, _) = first(&slashed, r#"{"a~/b":[1,2]}"#);
        assert_eq!(path, "/a~0~1b");
    }

    #[test]
    fn a_large_body_is_scanned_in_place_and_its_pointers_survive() {
        let text = serde_json::to_string(&json!({
            "a~/b": [{"id": 1, "body": "é".repeat(200_000)}, {"id": 2}]
        }))
        .unwrap();
        assert!(accepts(&structure(), &text));
        let arrays = Validation::json_structure(32, 1).unwrap();
        assert_eq!(first(&arrays, &text).0, "/a~0~1b");
        let shallow = Validation::json_structure(3, 3000).unwrap();
        assert_eq!(first(&shallow, &text).0, "/a~0~1b/0/id");
    }

    fn element(qname: &str, type_ref: &str) -> Value {
        json!({"qname": qname, "typeRef": type_ref})
    }

    fn slot(min: i64, max: i64, decl: Value) -> Value {
        json!({"kind": "element", "min": min, "max": max, "decl": decl})
    }

    fn group(kind: &str, min: i64, max: i64, items: Vec<Value>) -> Value {
        json!({"kind": kind, "min": min, "max": max, "items": items})
    }

    fn complex(particle: Value, attributes: Value) -> Value {
        json!({"kind": "complex", "particle": particle, "attributes": attributes})
    }

    fn simple(builtin: &str, facets: Value) -> Value {
        json!({"kind": "simple", "builtin": builtin, "variety": "atomic", "facets": facets})
    }

    /// A contract whose only global element is `root`, of the named type, with `types` beside it.
    fn document(root: &str, type_ref: &str, types: Value) -> Validation {
        let mut elements = Map::new();
        elements.insert(root.into(), element(root, type_ref));
        let schema: Xsd =
            serde_json::from_value(json!({"elements": elements, "types": types})).unwrap();
        Validation::soap(&schema, root, SoapVersion::V11, 24, 2000).unwrap()
    }

    /// The payload in a SOAP 1.1 envelope, the only shape the gateway checks XSD against.
    fn envelope(payload: &str) -> String {
        format!(r#"<s:Envelope xmlns:s="{SOAP11}"><s:Body>{payload}</s:Body></s:Envelope>"#)
    }

    fn payload_accepts(validator: &Validation, payload: &str) -> bool {
        accepts(validator, &envelope(payload))
    }

    fn pet() -> Validation {
        document(
            "{urn:test}Pet",
            "{urn:test}PetType",
            json!({
                "{urn:test}PetType": complex(
                    group("sequence", 1, 1, vec![
                        slot(1, 1, element("{urn:test}id", XS_INT)),
                        slot(1, 1, element("{urn:test}name", "{urn:test}NameType")),
                        slot(0, 1, element("{urn:test}tag", XS_STRING)),
                        slot(0, -1, element("{urn:test}photo", XS_STRING)),
                    ]),
                    json!([
                        {"qname": "status", "typeRef": "{urn:test}StatusType", "use": "required"},
                        {"qname": "note", "typeRef": XS_STRING, "use": "optional"}
                    ]),
                ),
                "{urn:test}NameType": simple("string", json!({"minLength": 2, "maxLength": 20})),
                "{urn:test}StatusType": simple("string", json!({"enumeration": ["available", "sold"]})),
            }),
        )
    }

    #[test]
    fn a_conforming_pet_passes_and_an_undeclared_root_is_refused() {
        let pet = pet();
        assert!(payload_accepts(
            &pet,
            r#"<tns:Pet xmlns:tns="urn:test" status="available"><tns:id>1</tns:id><tns:name>Rex</tns:name></tns:Pet>"#
        ));
        assert!(!payload_accepts(&pet, r#"<tns:Cat xmlns:tns="urn:test"/>"#));
    }

    #[test]
    fn sequence_order_and_cardinality_are_enforced() {
        let pet = pet();
        let swapped = r#"<tns:Pet xmlns:tns="urn:test" status="sold"><tns:name>Rex</tns:name><tns:id>1</tns:id></tns:Pet>"#;
        let missing = r#"<tns:Pet xmlns:tns="urn:test" status="sold"><tns:id>1</tns:id></tns:Pet>"#;
        let repeated = r#"<tns:Pet xmlns:tns="urn:test" status="sold"><tns:id>1</tns:id><tns:name>Rex</tns:name><tns:photo>a</tns:photo><tns:photo>b</tns:photo></tns:Pet>"#;
        let too_many = r#"<tns:Pet xmlns:tns="urn:test" status="sold"><tns:id>1</tns:id><tns:name>Rex</tns:name><tns:tag>a</tns:tag><tns:tag>b</tns:tag></tns:Pet>"#;
        assert!(!payload_accepts(&pet, swapped));
        assert!(!payload_accepts(&pet, missing));
        assert!(payload_accepts(&pet, repeated));
        assert!(!payload_accepts(&pet, too_many));
    }

    #[test]
    fn simple_type_facets_and_lexical_forms_are_reported_against_the_element() {
        let pet = pet();
        let short = r#"<tns:Pet xmlns:tns="urn:test" status="sold"><tns:id>1</tns:id><tns:name>R</tns:name></tns:Pet>"#;
        let bad_int = r#"<tns:Pet xmlns:tns="urn:test" status="sold"><tns:id>x</tns:id><tns:name>Rex</tns:name></tns:Pet>"#;
        assert!(!payload_accepts(&pet, short));
        assert!(!payload_accepts(&pet, bad_int));
        assert_eq!(first(&pet, &envelope(short)).1, "minLength");
        assert_eq!(first(&pet, &envelope(bad_int)).1, "type");
    }

    #[test]
    fn required_enumerated_and_undeclared_attributes_are_each_refused() {
        let pet = pet();
        let body = "<tns:id>1</tns:id><tns:name>Rex</tns:name>";
        assert!(payload_accepts(
            &pet,
            &format!(r#"<tns:Pet xmlns:tns="urn:test" status="available">{body}</tns:Pet>"#)
        ));
        assert!(!payload_accepts(
            &pet,
            &format!(r#"<tns:Pet xmlns:tns="urn:test">{body}</tns:Pet>"#)
        ));
        assert!(!payload_accepts(
            &pet,
            &format!(r#"<tns:Pet xmlns:tns="urn:test" status="gone">{body}</tns:Pet>"#)
        ));
        assert!(!payload_accepts(
            &pet,
            &format!(
                r#"<tns:Pet xmlns:tns="urn:test" status="available" colour="red">{body}</tns:Pet>"#
            )
        ));
    }

    #[test]
    fn a_choice_takes_one_branch_once() {
        let payment = document(
            "{urn:test}Payment",
            "{urn:test}PaymentType",
            json!({
                "{urn:test}PaymentType": complex(
                    group("choice", 1, 1, vec![
                        slot(1, 1, element("{urn:test}card", XS_STRING)),
                        slot(1, 1, element("{urn:test}iban", XS_STRING)),
                    ]),
                    json!([]),
                ),
            }),
        );
        assert!(payload_accepts(
            &payment,
            r#"<tns:Payment xmlns:tns="urn:test"><tns:iban>X</tns:iban></tns:Payment>"#
        ));
        assert!(!payload_accepts(
            &payment,
            r#"<tns:Payment xmlns:tns="urn:test"><tns:cash>X</tns:cash></tns:Payment>"#
        ));
        assert!(!payload_accepts(
            &payment,
            r#"<tns:Payment xmlns:tns="urn:test"><tns:card>A</tns:card><tns:iban>B</tns:iban></tns:Payment>"#
        ));
    }

    #[test]
    fn an_all_group_is_unordered_but_every_member_is_required() {
        let order = document(
            "{urn:test}Order",
            "{urn:test}OrderType",
            json!({
                "{urn:test}OrderType": complex(
                    group("all", 1, 1, vec![
                        slot(1, 1, element("{urn:test}a", XS_STRING)),
                        slot(1, 1, element("{urn:test}b", XS_STRING)),
                    ]),
                    json!([]),
                ),
            }),
        );
        assert!(payload_accepts(
            &order,
            r#"<tns:Order xmlns:tns="urn:test"><tns:b>1</tns:b><tns:a>2</tns:a></tns:Order>"#
        ));
        assert!(!payload_accepts(
            &order,
            r#"<tns:Order xmlns:tns="urn:test"><tns:b>1</tns:b></tns:Order>"#
        ));
    }

    #[test]
    fn an_extension_is_the_base_model_then_the_derived_one() {
        let dog = document(
            "{urn:test}Dog",
            "{urn:test}DogType",
            json!({
                "{urn:test}DogType": complex(
                    group("sequence", 1, 1, vec![
                        slot(1, 1, element("{urn:test}id", XS_INT)),
                        slot(1, 1, element("{urn:test}breed", XS_STRING)),
                    ]),
                    json!([{"qname": "kind", "typeRef": XS_STRING, "use": "optional"}]),
                ),
            }),
        );
        assert!(payload_accepts(
            &dog,
            r#"<tns:Dog xmlns:tns="urn:test" kind="pet"><tns:id>1</tns:id><tns:breed>lab</tns:breed></tns:Dog>"#
        ));
        assert!(!payload_accepts(
            &dog,
            r#"<tns:Dog xmlns:tns="urn:test"><tns:breed>lab</tns:breed></tns:Dog>"#
        ));
    }

    #[test]
    fn simple_content_is_text_of_a_simple_type_plus_attributes() {
        let price = document(
            "{urn:test}Price",
            "{urn:test}PriceType",
            json!({
                "{urn:test}PriceType": {
                    "kind": "complex",
                    "particle": null,
                    "textTypeRef": XS_DECIMAL,
                    "attributes": [{"qname": "currency", "typeRef": XS_STRING, "use": "required"}]
                }
            }),
        );
        assert!(payload_accepts(
            &price,
            r#"<tns:Price xmlns:tns="urn:test" currency="CZK">10.50</tns:Price>"#
        ));
        assert!(!payload_accepts(
            &price,
            r#"<tns:Price xmlns:tns="urn:test" currency="CZK">ten</tns:Price>"#
        ));
        assert!(!payload_accepts(
            &price,
            r#"<tns:Price xmlns:tns="urn:test">10</tns:Price>"#
        ));
    }

    #[test]
    fn nil_is_accepted_only_on_a_nillable_element() {
        let boxed = document(
            "{urn:test}Box",
            "{urn:test}BoxType",
            json!({
                "{urn:test}BoxType": complex(
                    group("sequence", 1, 1, vec![
                        json!({"kind": "element", "min": 1, "max": 1, "decl": {
                            "qname": "{urn:test}maybe", "typeRef": XS_STRING, "nillable": true
                        }}),
                        slot(1, 1, element("{urn:test}always", XS_STRING)),
                    ]),
                    json!([]),
                ),
            }),
        );
        let namespaces = format!(r#"xmlns:tns="urn:test" xmlns:xsi="{XSI}""#);
        assert!(payload_accepts(
            &boxed,
            &format!(
                r#"<tns:Box {namespaces}><tns:maybe xsi:nil="true"/><tns:always>x</tns:always></tns:Box>"#
            )
        ));
        let refused = format!(
            r#"<tns:Box {namespaces}><tns:maybe>a</tns:maybe><tns:always xsi:nil="true"/></tns:Box>"#
        );
        assert!(!payload_accepts(&boxed, &refused));
        assert_eq!(first(&boxed, &envelope(&refused)).1, "nillable");
    }

    #[test]
    fn unqualified_local_elements_are_in_no_namespace() {
        let req = document(
            "{urn:test}Req",
            "{urn:test}ReqType",
            json!({
                "{urn:test}ReqType": complex(
                    group("sequence", 1, 1, vec![slot(1, 1, element("id", XS_INT))]),
                    json!([]),
                ),
            }),
        );
        assert!(payload_accepts(
            &req,
            r#"<tns:Req xmlns:tns="urn:test"><id>1</id></tns:Req>"#
        ));
        assert!(!payload_accepts(
            &req,
            r#"<tns:Req xmlns:tns="urn:test"><tns:id>1</tns:id></tns:Req>"#
        ));
    }

    #[test]
    fn a_union_accepts_a_member_and_reports_when_none_matches() {
        let reference = document(
            "{urn:test}Ref",
            "{urn:test}RefType",
            json!({
                "{urn:test}RefType": {
                    "kind": "simple", "builtin": "", "variety": "union", "facets": {},
                    "memberRefs": [XS_INT, XS_DATE]
                }
            }),
        );
        assert!(payload_accepts(
            &reference,
            r#"<tns:Ref xmlns:tns="urn:test">7</tns:Ref>"#
        ));
        assert!(payload_accepts(
            &reference,
            r#"<tns:Ref xmlns:tns="urn:test">2026-09-01</tns:Ref>"#
        ));
        let refused = r#"<tns:Ref xmlns:tns="urn:test">nope</tns:Ref>"#;
        assert!(!payload_accepts(&reference, refused));
        assert_eq!(first(&reference, &envelope(refused)).1, "union");
    }

    #[test]
    fn a_list_validates_every_item() {
        let ids = document(
            "{urn:test}Ids",
            "{urn:test}IdList",
            json!({
                "{urn:test}IdList": {"kind": "simple", "builtin": "", "variety": "list", "facets": {}, "itemRef": XS_INT}
            }),
        );
        assert!(payload_accepts(
            &ids,
            r#"<tns:Ids xmlns:tns="urn:test">1 2 3</tns:Ids>"#
        ));
        assert!(!payload_accepts(
            &ids,
            r#"<tns:Ids xmlns:tns="urn:test">1 x 3</tns:Ids>"#
        ));
    }

    #[test]
    fn a_pattern_facet_is_matched_anchored() {
        let vin = document(
            "{urn:test}Vin",
            "{urn:test}VinType",
            json!({
                "{urn:test}VinType": simple("string", json!({"patterns": ["^(?:[A-Z0-9]{5})$"]}))
            }),
        );
        assert!(payload_accepts(
            &vin,
            r#"<tns:Vin xmlns:tns="urn:test">ABC12</tns:Vin>"#
        ));
        assert!(!payload_accepts(
            &vin,
            r#"<tns:Vin xmlns:tns="urn:test">xxABC12xx</tns:Vin>"#
        ));
    }

    #[test]
    fn a_document_type_declaration_is_refused_before_the_schema_is_consulted() {
        let pet = pet();
        let hostile = format!(
            r#"<!DOCTYPE x [<!ENTITY e "boom">]><s:Envelope xmlns:s="{SOAP11}"><s:Body><tns:Pet xmlns:tns="urn:test"/></s:Body></s:Envelope>"#
        );
        assert!(!accepts(&pet, &hostile));
    }
}

/// What judging a large document takes beside the document (operator report 2026-12-29): two gateways of
/// 480 MB were killed by naming what was wrong with one 20 MB body, in memory no budget counted.
#[cfg(test)]
mod memory_tests {
    use super::*;
    use crate::heap_peak;
    use serde_json::json;
    use std::fmt::Write as _;

    const MIB: usize = 1 << 20;

    fn rule(definition: Value, array: usize) -> Validation {
        let defs = Arc::new(json!({"s": definition}));
        Validation::json(&defs, "s", 32, array).unwrap()
    }

    fn row() -> Value {
        json!({"type": ["object"], "required": ["id", "tags"], "properties": {
            "id": {"type": ["integer"]},
            "name": {"type": ["string"], "minLength": 1},
            "tags": {"type": ["array"], "items": {"type": ["integer"]}}
        }})
    }

    /// Lines of many small values, about `size` bytes, ending with `last`.
    fn lines(size: usize, last: &str) -> String {
        let mut text = String::with_capacity(size + 1024);
        text.push_str("{\"lines\":[");
        let mut id = 0;
        while text.len() < size {
            write!(text, "{{\"id\":{id},\"name\":\"n\",\"tags\":[").unwrap();
            for tag in 0..400 {
                write!(text, "{}{}", if tag == 0 { "" } else { "," }, tag % 10).unwrap();
            }
            text.push_str("]},");
            id += 1;
        }
        text.push_str(last);
        text.push_str("]}");
        text
    }

    fn refused(name: &str, validator: &Validation, text: &str, bound: usize) -> Issues {
        let (verdict, checking) = heap_peak::of(|| validator.check(text.as_bytes(), true));
        let reason = verdict.expect_err(name);
        let (issues, explaining) = heap_peak::of(|| validator.issues(text.as_bytes(), reason));
        println!(
            "{name}: {} MiB, checked in {checking} bytes, explained in {explaining}",
            text.len() / MIB
        );
        assert!(checking <= bound, "{name}: checking took {checking} bytes");
        assert!(
            explaining <= bound,
            "{name}: explaining took {explaining} bytes"
        );
        issues
    }

    #[test]
    fn naming_what_is_wrong_with_a_large_document_takes_little_memory() {
        let list = json!({"type": ["object"], "properties": {"lines": {"type": ["array"], "items": row()}}});
        let text = lines(20 * MIB, r#"{"id":"seven","tags":[]}"#);
        let issues = refused("a bad last line", &rule(list, 100_000), &text, 4 * MIB);
        assert_eq!(issues.items.len(), 1, "{issues:?}");
        assert!(issues.items[0].path.ends_with("/id"), "{issues:?}");
        assert_eq!(issues.items[0].message, "expected integer, got string");
    }

    #[test]
    fn a_rule_over_a_whole_large_value_takes_little_memory() {
        let text = lines(20 * MIB, r#"{"id":-1,"tags":[]}"#);
        // Each of these needs the value itself, so the fast path hands it to the evaluator.
        let unique = json!({"type": ["object"], "properties": {
            "lines": {"type": ["array"], "uniqueItems": true, "items": row()}}});
        let (verdict, peak) =
            heap_peak::of(|| rule(unique.clone(), 100_000).check(text.as_bytes(), true));
        println!("unique lines: {peak} bytes");
        verdict.unwrap();
        assert!(peak <= 8 * MIB, "unique lines took {peak} bytes");

        let twice = lines(20 * MIB, r#"{"id":0,"tags":[]},{"tags":[],"id":0}"#);
        let issues = refused("a repeated line", &rule(unique, 100_000), &twice, 8 * MIB);
        assert_eq!(issues.items[0].rule, "uniqueItems", "{issues:?}");

        let listed = json!({"enum": [1, "one", {"lines": []}]});
        let issues = refused("a listed value", &rule(listed, 100_000), &text, 4 * MIB);
        assert_eq!(issues.items[0].rule, "enum", "{issues:?}");
    }

    #[test]
    fn a_large_soap_document_takes_what_its_elements_take() {
        let xsd = serde_json::from_value(json!({
            "elements":{"{urn:sample}Read":{"qname":"{urn:sample}Read","typeRef":"#1"}},
            "types":{"#1":{"kind":"complex","particle":{"kind":"sequence","min":1,"max":1,"items":[
                {"kind":"element","min":1,"max":-1,"decl":{"qname":"{urn:sample}id","typeRef":"{http://www.w3.org/2001/XMLSchema}int"}}]}}}
        })).unwrap();
        let validator =
            Validation::soap(&xsd, "{urn:sample}Read", SoapVersion::V11, 24, 100_000).unwrap();
        let mut text =
            format!(r#"<s:Envelope xmlns:s="{SOAP11}"><s:Body><Read xmlns="urn:sample">"#);
        for id in 0..90_000 {
            write!(text, "<id>{id}</id>").unwrap();
        }
        text.push_str("<id>seven</id></Read></s:Body></s:Envelope>");
        refused("a bad last element", &validator, &text, 48 * MIB);

        // Attributes are not elements, so they have limits of their own: each is compared with all the others.
        let attributes = |name: &str, each: usize, elements: usize| {
            let own: String = (0..each).map(|n| format!(" {name}{n}=\"u\"")).collect();
            let ids = format!("<id{own}>1</id>").repeat(elements);
            format!(
                r#"<s:Envelope xmlns:s="{SOAP11}"><s:Body><Read xmlns="urn:sample">{ids}</Read></s:Body></s:Envelope>"#
            )
        };
        let started = std::time::Instant::now();
        validator
            .check(attributes("xmlns:n", 900, 1).as_bytes(), true)
            .unwrap();
        for (name, each, elements) in [("a", 40_000, 1), ("xmlns:n", 40_000, 1), ("a", 900, 500)] {
            let text = attributes(name, each, elements);
            assert_eq!(
                validator.check(text.as_bytes(), true),
                Err("too many XML attributes")
            );
            refused("many attributes", &validator, &text, 48 * MIB);
        }
        assert!(started.elapsed().as_secs() < 2, "{:?}", started.elapsed());
    }
}
