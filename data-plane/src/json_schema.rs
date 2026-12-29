use crate::json_part::{INVALID, Part, Shape, first_repeated, listed};
use crate::pattern::{MAX_PATTERN_BYTES, Pattern};
use crate::validation::{Issues, NumericBounds, weight};
use regress::Regex;
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap},
    net::Ipv4Addr,
    sync::LazyLock,
};

type Result<T> = std::result::Result<T, &'static str>;

// Match the depth bound of the compiled artifact evaluator, and bound total branch work
// separately from depth. A budget failure must propagate through negation and alternatives.
const MAX_SCHEMA_DEPTH: usize = 64;
pub(crate) const MAX_SCHEMA_VISITS: usize = 1_000_000;

pub(crate) struct Schema {
    root: Node,
    defs: HashMap<String, Node>,
    /// What it holds, in the units `validation::weight` counts a compiled contract in.
    pub(crate) weight: usize,
}

impl Schema {
    pub(crate) fn compile(defs: &Value, id: &str) -> Result<Self> {
        Self::compile_part(defs, &defs[id])
    }

    /// The assertion `part`, which may name definitions in `defs`.
    pub(crate) fn compile_part(defs: &Value, part: &Value) -> Result<Self> {
        let mut pending = Vec::new();
        let mut held = weight(part);
        let root = Node::compile(part, &mut pending)?;
        let mut references = HashMap::new();
        while let Some(reference) = pending.pop() {
            if let std::collections::hash_map::Entry::Vacant(entry) = references.entry(reference) {
                held += weight(&defs[entry.key()]);
                let rule = Node::compile(&defs[entry.key()], &mut pending)?;
                entry.insert(rule);
            }
        }
        Ok(Self {
            root,
            defs: references,
            weight: held,
        })
    }

    /// An error is not a verdict: the evaluation ran out of `visits`, of depth, or of the bytes it may `read`.
    pub(crate) fn accepts(
        &self,
        part: Part<'_>,
        visits: &mut usize,
        read: &mut usize,
    ) -> Result<bool> {
        let mut eval = Evaluator {
            remaining: *visits,
            read: *read,
            defs: &self.defs,
        };
        let accepted = self.root.accepts(part, 0, &mut eval);
        *visits = eval.remaining;
        *read = eval.read;
        accepted
    }

    /// The verdict on a string, where nothing but the string keywords and the type can decide it. No value is
    /// built for one, which is what most fields with a `pattern` or a `format` are.
    pub(crate) fn accepts_text(&self, text: &str) -> Option<bool> {
        let node = &self.root;
        let plain = node.reference.is_none()
            && node.values.is_none()
            && node.constant.is_none()
            && node.all_of.is_empty()
            && node.any_of.is_none()
            && node.one_of.is_none()
            && node.not.is_none()
            && node.condition.is_none();
        plain.then(|| {
            node.types
                .as_ref()
                .is_none_or(|types| types.iter().any(|kind| matches!(kind, Kind::String)))
                && node.accepts_string(text)
        })
    }

    #[cfg(test)]
    fn check(&self, value: &Value) -> Result<()> {
        let tree = Part::Tree(value);
        match self.accepts(tree, &mut { MAX_SCHEMA_VISITS }, &mut { 0 }) {
            Ok(true) => Ok(()),
            Ok(false) => Err("JSON value failed schema validation"),
            Err(reason) => Err(reason),
        }
    }

    /// What is wrong with a value, within the `visits` and the bytes to `read` that `accepts` has.
    pub(crate) fn issues(
        &self,
        part: Part<'_>,
        visits: usize,
        read: usize,
        limit: usize,
    ) -> Issues {
        let mut eval = Evaluator {
            remaining: visits,
            read,
            defs: &self.defs,
        };
        let mut issues = Issues::default();
        match self
            .root
            .explain(part, 0, &mut eval, "", limit, &mut issues)
        {
            // Not JSON after all, which the caller has words for.
            Ok(()) | Err(INVALID) => {}
            Err(message) => issues.push("", "schema", message, limit),
        }
        issues
    }
}

struct Evaluator<'a> {
    defs: &'a HashMap<String, Node>,
    remaining: usize,
    /// The bytes of a document kept as text that may still be read.
    read: usize,
}

impl Evaluator<'_> {
    /// `Part::items`, with the whole evaluation at hand for each of them.
    fn items<'v>(
        &mut self,
        array: Part<'v>,
        mut each: impl FnMut(&mut Self, usize, Part<'v>) -> Result<bool>,
    ) -> Result<()> {
        let mut read = self.read;
        let walked = array.items(&mut read, |left, index, item| {
            self.read = *left;
            let more = each(self, index, item);
            *left = self.read;
            more
        });
        self.read = read;
        walked
    }
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Null,
    Boolean,
    String,
    Object,
    Array,
    Number,
    Integer,
}

impl Kind {
    fn name(self) -> &'static str {
        match self {
            Self::Null => "null",
            Self::Boolean => "boolean",
            Self::String => "string",
            Self::Object => "object",
            Self::Array => "array",
            Self::Number => "number",
            Self::Integer => "integer",
        }
    }

    fn matches(self, shape: Shape) -> bool {
        match self {
            Self::Null => shape == Shape::Null,
            Self::Boolean => shape == Shape::Boolean,
            Self::String => shape == Shape::String,
            Self::Object => shape == Shape::Object,
            Self::Array => shape == Shape::Array,
            Self::Number => matches!(shape, Shape::Number { .. }),
            Self::Integer => shape == Shape::Number { whole: true },
        }
    }
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct WireNode {
    #[serde(rename = "$ref")]
    reference: Option<String>,
    nullable_any: bool,
    #[serde(rename = "type")]
    types: Option<Vec<Kind>>,
    #[serde(rename = "enum")]
    values: Option<Vec<Value>>,
    // Rust must distinguish an absent keyword from an explicit JSON null constant.
    #[serde(rename = "const", deserialize_with = "present")]
    constant: Option<Value>,
    format: Option<String>,
    pattern: Option<String>,
    min_length: Option<usize>,
    max_length: Option<usize>,
    properties: BTreeMap<String, Value>,
    pattern_properties: BTreeMap<String, Value>,
    property_names: Option<Value>,
    additional_properties: Option<Value>,
    required: Vec<String>,
    min_properties: Option<usize>,
    max_properties: Option<usize>,
    min_items: Option<usize>,
    max_items: Option<usize>,
    unique_items: bool,
    items: Option<Value>,
    prefix_items: Vec<Value>,
    contains: Option<Value>,
    min_contains: Option<usize>,
    max_contains: Option<usize>,
    all_of: Vec<Value>,
    any_of: Option<Vec<Value>>,
    one_of: Option<Vec<Value>>,
    not: Option<Value>,
    #[serde(rename = "if")]
    condition: Option<Value>,
    then: Option<Value>,
    #[serde(rename = "else")]
    otherwise: Option<Value>,
}

fn present<'de, D: serde::Deserializer<'de>>(
    input: D,
) -> std::result::Result<Option<Value>, D::Error> {
    Value::deserialize(input).map(Some)
}

struct Node {
    reference: Option<String>,
    nullable: bool,
    types: Option<Vec<Kind>>,
    values: Option<Vec<Value>>,
    constant: Option<Value>,
    number: NumericBounds,
    format: Option<String>,
    pattern: Option<(String, Pattern)>,
    length: Count,
    object: Object,
    array: Array,
    all_of: Vec<Node>,
    any_of: Option<Vec<Node>>,
    one_of: Option<Vec<Node>>,
    not: Option<Box<Node>>,
    condition: Option<Box<Node>>,
    then: Option<Box<Node>>,
    otherwise: Option<Box<Node>>,
}

struct Count(usize, usize);

impl Count {
    fn new(min: Option<usize>, max: Option<usize>) -> Self {
        Self(min.unwrap_or_default(), max.unwrap_or(usize::MAX))
    }

    fn accepts(&self, n: usize) -> bool {
        (self.0..=self.1).contains(&n)
    }

    // A count with no bounds needs no measurement, so callers skip one for it.
    fn unbounded(&self) -> bool {
        self.0 == 0 && self.1 == usize::MAX
    }
}

struct Object {
    count: Count,
    required: Vec<String>,
    children: BTreeMap<String, Node>,
    patterns: Vec<(Pattern, Node)>,
    names: Option<Box<Node>>,
    additional: Option<Box<Node>>,
}

struct Array {
    count: Count,
    unique: bool,
    items: Option<Box<Node>>,
    prefix: Vec<Node>,
    contains: Option<Box<Node>>,
    contains_count: Count,
}

impl Object {
    /// Whether no keyword here has anything to say, so a large object need not be read for it.
    fn silent(&self) -> bool {
        self.count.unbounded()
            && self.required.is_empty()
            && self.children.is_empty()
            && self.patterns.is_empty()
            && self.names.is_none()
            && self.additional.is_none()
    }
}

impl Array {
    /// Whether no keyword judges the items one by one.
    fn silent(&self) -> bool {
        self.items.is_none() && self.prefix.is_empty() && self.contains.is_none()
    }
}

impl Node {
    fn compile(value: &Value, refs: &mut Vec<String>) -> Result<Self> {
        let keys = value.as_object().ok_or("expected compiled JSON schema")?;
        const KEYWORDS: &[&str] = &[
            "$ref",
            "nullableAny",
            "type",
            "enum",
            "const",
            "format",
            "pattern",
            "minLength",
            "maxLength",
            "minimum",
            "maximum",
            "exclusiveMinimum",
            "exclusiveMaximum",
            "multipleOf",
            "properties",
            "patternProperties",
            "propertyNames",
            "additionalProperties",
            "required",
            "minProperties",
            "maxProperties",
            "minItems",
            "maxItems",
            "uniqueItems",
            "items",
            "prefixItems",
            "contains",
            "minContains",
            "maxContains",
            "allOf",
            "anyOf",
            "oneOf",
            "not",
            "if",
            "then",
            "else",
        ];
        if keys.keys().any(|key| !KEYWORDS.contains(&key.as_str())) {
            return Err("unrecognized compiled JSON schema assertion");
        }
        let wire: WireNode =
            WireNode::deserialize(value).map_err(|_| "invalid JSON schema assertions")?;
        let number = NumericBounds::deserialize(value).map_err(|_| "invalid JSON number bounds")?;
        if let Some(reference) = wire.reference.as_ref() {
            refs.push(reference.clone());
        }
        let seq = |values: Vec<Value>, refs: &mut Vec<String>| {
            values
                .iter()
                .map(|value| Node::compile(value, refs))
                .collect::<Result<_>>()
        };
        let boxed = |value: Option<Value>, refs: &mut Vec<String>| {
            value
                .as_ref()
                .map(|v| Node::compile(v, refs).map(Box::new))
                .transpose()
        };
        Ok(Self {
            reference: wire.reference,
            nullable: wire.nullable_any,
            types: wire.types,
            values: wire.values,
            constant: wire.constant,
            number,
            format: wire.format,
            pattern: wire
                .pattern
                .map(|text| Pattern::compile(&text).map(|pattern| (text, pattern)))
                .transpose()?,
            length: Count::new(wire.min_length, wire.max_length),
            object: Object {
                count: Count::new(wire.min_properties, wire.max_properties),
                required: wire.required,
                children: wire
                    .properties
                    .into_iter()
                    .map(|(key, value)| Ok((key, Node::compile(&value, refs)?)))
                    .collect::<Result<_>>()?,
                patterns: wire
                    .pattern_properties
                    .into_iter()
                    .map(|(pat, value)| Ok((Pattern::compile(&pat)?, Node::compile(&value, refs)?)))
                    .collect::<Result<_>>()?,
                names: boxed(wire.property_names, refs)?,
                additional: boxed(wire.additional_properties, refs)?,
            },
            array: Array {
                count: Count::new(wire.min_items, wire.max_items),
                unique: wire.unique_items,
                items: boxed(wire.items, refs)?,
                prefix: seq(wire.prefix_items, refs)?,
                contains: boxed(wire.contains, refs)?,
                contains_count: Count::new(wire.min_contains.or(Some(1)), wire.max_contains),
            },
            all_of: seq(wire.all_of, refs)?,
            any_of: wire.any_of.map(|values| seq(values, refs)).transpose()?,
            one_of: wire.one_of.map(|values| seq(values, refs)).transpose()?,
            not: boxed(wire.not, refs)?,
            condition: boxed(wire.condition, refs)?,
            then: boxed(wire.then, refs)?,
            otherwise: boxed(wire.otherwise, refs)?,
        })
    }

    fn accepts_string(&self, text: &str) -> bool {
        (self.length.unbounded() || self.length.accepts(text.chars().count()))
            && self.pattern.as_ref().is_none_or(|(_, p)| p.matches(text))
            && self
                .format
                .as_deref()
                .is_none_or(|format| string_format(format, text))
    }

    fn accepts(&self, part: Part<'_>, depth: usize, ctx: &mut Evaluator<'_>) -> Result<bool> {
        // An error and not a verdict: under a `not`, "does not match" let the document through.
        if depth > MAX_SCHEMA_DEPTH {
            return Err("JSON schema evaluation nested too deep");
        }
        ctx.remaining = ctx
            .remaining
            .checked_sub(1)
            .ok_or("JSON schema evaluation budget exceeded")?;
        let deeper = depth + 1;
        let opened = part.open()?;
        let value = opened.part();
        let shape = value.shape();
        if let Some(reference) = &self.reference {
            let target = &ctx.defs[reference];
            if !target.accepts(value, deeper, ctx)? {
                return Ok(false);
            }
        }
        if self.nullable && shape == Shape::Null {
            return Ok(true);
        }
        if self
            .types
            .as_ref()
            .is_some_and(|types| !types.iter().any(|kind| kind.matches(shape)))
        {
            return Ok(false);
        }
        let constant = self.constant.as_ref().map(std::slice::from_ref);
        for choices in [constant, self.values.as_deref()].into_iter().flatten() {
            if !listed(choices, value, &mut ctx.read)? {
                return Ok(false);
            }
        }
        let valid = match shape {
            Shape::String => self.accepts_string(&value.string()?),
            Shape::Number { .. } => value.number().is_some_and(|n| {
                self.number.matches(n) && number_format(self.format.as_deref(), n)
            }),
            Shape::Array => self.array.accepts(value, deeper, ctx)?,
            Shape::Object => self.object.accepts(value, deeper, ctx)?,
            Shape::Null | Shape::Boolean => true,
        };
        if !valid {
            return Ok(false);
        }
        for rule in &self.all_of {
            if !rule.accepts(value, deeper, ctx)? {
                return Ok(false);
            }
        }
        if let Some(rules) = &self.any_of {
            let mut matched = false;
            for rule in rules {
                if rule.accepts(value, deeper, ctx)? {
                    matched = true;
                    break;
                }
            }
            if !matched {
                return Ok(false);
            }
        }
        if let Some(rules) = &self.one_of {
            let mut matched = false;
            for rule in rules {
                if rule.accepts(value, deeper, ctx)? {
                    if matched {
                        return Ok(false);
                    }
                    matched = true;
                }
            }
            if !matched {
                return Ok(false);
            }
        }
        if let Some(rule) = &self.not
            && rule.accepts(value, deeper, ctx)?
        {
            return Ok(false);
        }
        if let Some(test) = &self.condition {
            let branch = if test.accepts(value, deeper, ctx)? {
                &self.then
            } else {
                &self.otherwise
            };
            if let Some(rule) = branch {
                return rule.accepts(value, deeper, ctx);
            }
        }
        Ok(true)
    }
}

impl Object {
    fn accepts(&self, object: Part<'_>, depth: usize, ctx: &mut Evaluator<'_>) -> Result<bool> {
        if self.silent() {
            return Ok(true);
        }
        let values = object.members(&mut ctx.read)?;
        if !self.count.accepts(values.len())
            || self.required.iter().any(|key| values.get(key).is_none())
        {
            return Ok(false);
        }
        for (key, value) in values.fields() {
            if let Some(rule) = &self.names
                && !rule.accepts(Part::Tree(&Value::String(key.to_owned())), depth, ctx)?
            {
                return Ok(false);
            }
            let mut matched = false;
            if let Some(rule) = self.children.get(key) {
                matched = true;
                if !rule.accepts(value, depth, ctx)? {
                    return Ok(false);
                }
            }
            // A key over the value bound matches no pattern, as an over-long value fails a
            // `pattern` keyword, so it falls through to additionalProperties.
            for (pattern, rule) in &self.patterns {
                if pattern.matches(key) {
                    matched = true;
                    if !rule.accepts(value, depth, ctx)? {
                        return Ok(false);
                    }
                }
            }
            if !matched
                && let Some(rule) = &self.additional
                && !rule.accepts(value, depth, ctx)?
            {
                return Ok(false);
            }
        }
        Ok(true)
    }
}

fn child(path: &str, key: &str) -> String {
    format!("{path}/{}", key.replace('~', "~0").replace('/', "~1"))
}

fn value_type(shape: Shape) -> &'static str {
    match shape {
        Shape::Null => "null",
        Shape::Boolean => "boolean",
        Shape::String => "string",
        Shape::Array => "array",
        Shape::Object => "object",
        Shape::Number { whole: true } => "integer",
        Shape::Number { whole: false } => "number",
    }
}

fn format_message(format: &str) -> &'static str {
    match format {
        "int32" => "outside the range of a 32-bit signed integer",
        "int64" => "outside the range this validator can represent exactly (2^53)",
        "date" => "is not an RFC 3339 date",
        "date-time" => "is not an RFC 3339 date-time",
        "time" => "is not an RFC 3339 time",
        "duration" => "is not an ISO 8601 duration",
        "uuid" => "is not a UUID",
        "email" | "idn-email" => "is not an email address",
        "hostname" => "is not a hostname",
        "ipv4" => "is not an IPv4 address",
        "ipv6" => "is not an IPv6 address",
        "uri" | "uri-reference" | "iri" => "is not a URI",
        _ => "is not base64",
    }
}

struct Diagnostic<'a> {
    issues: &'a mut Issues,
    path: &'a str,
    limit: usize,
    depth: usize,
}

impl Diagnostic<'_> {
    fn add(&mut self, rule: &'static str, message: impl Into<String>) {
        self.issues.push(self.path, rule, message, self.limit);
    }

    fn nested(
        &mut self,
        path: &str,
        rule: &Node,
        part: Part<'_>,
        ctx: &mut Evaluator<'_>,
    ) -> Result<()> {
        rule.explain(part, self.depth + 1, ctx, path, self.limit, self.issues)
    }
}

impl Node {
    fn explain(
        &self,
        part: Part<'_>,
        depth: usize,
        ctx: &mut Evaluator<'_>,
        path: &str,
        limit: usize,
        issues: &mut Issues,
    ) -> Result<()> {
        if issues.full(limit) {
            return Ok(());
        }
        ctx.remaining = ctx
            .remaining
            .checked_sub(1)
            .ok_or("JSON schema evaluation budget exceeded")?;
        let mut out = Diagnostic {
            issues,
            path,
            limit,
            depth,
        };
        if depth > MAX_SCHEMA_DEPTH {
            out.add(
                "depth",
                format!("schema evaluation nested deeper than {MAX_SCHEMA_DEPTH}"),
            );
            return Ok(());
        }
        let opened = part.open()?;
        let value = opened.part();
        let shape = value.shape();
        if let Some(reference) = &self.reference {
            out.nested(path, &ctx.defs[reference], value, ctx)?;
        }
        if self.nullable && shape == Shape::Null {
            return Ok(());
        }
        if let Some(types) = &self.types
            && !types.iter().any(|kind| kind.matches(shape))
        {
            let types = types
                .iter()
                .map(|kind| kind.name())
                .collect::<Vec<_>>()
                .join(" or ");
            out.add(
                "type",
                format!("expected {types}, got {}", value_type(shape)),
            );
            return Ok(());
        }
        if let Some(allowed) = &self.values
            && !listed(allowed, value, &mut ctx.read)?
        {
            let allowed = allowed
                .iter()
                .map(wire_literal)
                .collect::<Vec<_>>()
                .join(", ");
            out.add("enum", format!("expected one of {allowed}"));
        }
        if let Some(constant) = &self.constant
            && !listed(std::slice::from_ref(constant), value, &mut ctx.read)?
        {
            out.add("const", format!("expected {}", wire_literal(constant)));
        }
        match shape {
            Shape::String => {
                let text = value.string()?;
                let length = text.chars().count();
                if length < self.length.0 {
                    out.add(
                        "minLength",
                        format!("shorter than {} characters", self.length.0),
                    );
                }
                if length > self.length.1 {
                    out.add(
                        "maxLength",
                        format!("longer than {} characters", self.length.1),
                    );
                }
                if let Some((source, pattern)) = &self.pattern {
                    if text.len() > MAX_PATTERN_BYTES {
                        out.add(
                            "pattern",
                            format!("longer than {MAX_PATTERN_BYTES} bytes, so it was not matched"),
                        );
                    } else if !pattern.matches(&text) {
                        out.add("pattern", format!("does not match {source}"));
                    }
                }
                if let Some(format) = &self.format
                    && !string_format(format, &text)
                {
                    out.add("format", format_message(format));
                }
            }
            Shape::Number { .. } => {
                let n = value.number().ok_or(INVALID)?;
                for (keyword, message) in self.number.issues(n) {
                    out.add(keyword, message);
                }
                if let Some(format) = &self.format
                    && !number_format(Some(format), n)
                {
                    out.add("format", format_message(format));
                }
            }
            Shape::Array => self.array.explain(value, ctx, &mut out)?,
            Shape::Object => self.object.explain(value, ctx, &mut out)?,
            Shape::Null | Shape::Boolean => {}
        }
        for rule in &self.all_of {
            out.nested(path, rule, value, ctx)?;
            if out.issues.full(limit) {
                return Ok(());
            }
        }
        for (one, rules) in [(false, &self.any_of), (true, &self.one_of)] {
            if let Some(rules) = rules {
                let mut matches = 0;
                let mut details = Vec::new();
                for rule in rules {
                    let mut probe = Issues::default();
                    rule.explain(value, depth + 1, ctx, path, 3, &mut probe)?;
                    if probe.items.is_empty() {
                        matches += 1;
                        if !one {
                            break;
                        }
                    } else {
                        details.extend(
                            probe
                                .items
                                .into_iter()
                                .take(3_usize.saturating_sub(details.len()))
                                .map(|issue| format!("{}: {}", issue.path, issue.message)),
                        );
                    }
                }
                if matches == 0 {
                    out.add(
                        if one { "oneOf" } else { "anyOf" },
                        format!(
                            "matched none of the {} alternatives ({})",
                            rules.len(),
                            details.join("; ")
                        ),
                    );
                } else if one && matches != 1 {
                    out.add(
                        "oneOf",
                        format!(
                            "matched {matches} of the {} alternatives, expected exactly one",
                            rules.len()
                        ),
                    );
                }
            }
        }
        if let Some(rule) = &self.not
            && rule.accepts(value, depth + 1, ctx)?
        {
            out.add("not", "matched a schema it must not match");
        }
        if let Some(test) = &self.condition {
            let branch = if test.accepts(value, depth + 1, ctx)? {
                &self.then
            } else {
                &self.otherwise
            };
            if let Some(rule) = branch {
                out.nested(path, rule, value, ctx)?;
            }
        }
        Ok(())
    }
}

impl Object {
    fn explain(
        &self,
        object: Part<'_>,
        ctx: &mut Evaluator<'_>,
        out: &mut Diagnostic<'_>,
    ) -> Result<()> {
        if self.silent() {
            return Ok(());
        }
        let values = object.members(&mut ctx.read)?;
        if values.len() < self.count.0 {
            out.add(
                "minProperties",
                format!("fewer than {} properties", self.count.0),
            );
        }
        if values.len() > self.count.1 {
            out.add(
                "maxProperties",
                format!("more than {} properties", self.count.1),
            );
        }
        for name in &self.required {
            if values.get(name).is_none() {
                out.issues.push(
                    &child(out.path, name),
                    "required",
                    format!("required property \"{name}\" is missing"),
                    out.limit,
                );
                if out.issues.full(out.limit) {
                    return Ok(());
                }
            }
        }
        // JSON.parse exposes canonical array-index property names first.
        let index = |name: &str| {
            name.parse::<u32>()
                .ok()
                .filter(|n| *n != u32::MAX && n.to_string() == name)
                .unwrap_or(u32::MAX)
        };
        let mut fields = values.fields();
        fields.sort_by_cached_key(|(name, _)| index(name));
        for (name, value) in fields {
            let path = child(out.path, name);
            if let Some(rule) = &self.names {
                out.nested(
                    &path,
                    rule,
                    Part::Tree(&Value::String(name.to_owned())),
                    ctx,
                )?;
            }
            let mut matched = false;
            if let Some(rule) = self.children.get(name) {
                matched = true;
                out.nested(&path, rule, value, ctx)?;
            }
            for (pattern, rule) in &self.patterns {
                if pattern.matches(name) {
                    matched = true;
                    out.nested(&path, rule, value, ctx)?;
                }
            }
            if !matched && let Some(rule) = &self.additional {
                out.nested(&path, rule, value, ctx)?;
            }
            if out.issues.full(out.limit) {
                break;
            }
        }
        Ok(())
    }
}

impl Array {
    fn explain(
        &self,
        array: Part<'_>,
        ctx: &mut Evaluator<'_>,
        out: &mut Diagnostic<'_>,
    ) -> Result<()> {
        if !self.count.unbounded() {
            let count = array.count_items(&mut ctx.read)?;
            if count < self.count.0 {
                out.add("minItems", format!("fewer than {} items", self.count.0));
            }
            if count > self.count.1 {
                out.add("maxItems", format!("more than {} items", self.count.1));
            }
        }
        if self.unique
            && let Some(index) = first_repeated(array, &mut ctx.read)?
        {
            out.issues.push(
                &format!("{}/{index}", out.path),
                "uniqueItems",
                "duplicates an earlier item",
                out.limit,
            );
        }
        if self.items.is_some() || !self.prefix.is_empty() {
            ctx.items(array, |ctx, index, item| {
                let Some(rule) = self.prefix.get(index).or(self.items.as_deref()) else {
                    return Ok(false);
                };
                out.nested(&format!("{}/{index}", out.path), rule, item, ctx)?;
                Ok(!out.issues.full(out.limit))
            })?;
            if out.issues.truncated {
                return Ok(());
            }
        }
        if let Some(rule) = &self.contains {
            let mut matching = 0;
            ctx.items(array, |ctx, _, item| {
                matching += usize::from(rule.accepts(item, out.depth + 1, ctx)?);
                Ok(true)
            })?;
            if matching < self.contains_count.0 {
                out.add(
                    "contains",
                    format!(
                        "fewer than {} items match \"contains\"",
                        self.contains_count.0
                    ),
                );
            }
            if matching > self.contains_count.1 {
                out.add(
                    "maxContains",
                    format!(
                        "more than {} items match \"contains\"",
                        self.contains_count.1
                    ),
                );
            }
        }
        Ok(())
    }
}

fn wire_literal(value: &Value) -> String {
    match value {
        Value::Number(n) => n.as_f64().map_or_else(|| n.to_string(), |v| v.to_string()),
        _ => value.to_string(),
    }
}

impl Array {
    fn accepts(&self, array: Part<'_>, depth: usize, ctx: &mut Evaluator<'_>) -> Result<bool> {
        if !self.count.unbounded() && !self.count.accepts(array.count_items(&mut ctx.read)?) {
            return Ok(false);
        }
        if self.unique && first_repeated(array, &mut ctx.read)?.is_some() {
            return Ok(false);
        }
        if self.silent() {
            return Ok(true);
        }
        let mut valid = true;
        let mut contained = 0;
        ctx.items(array, |ctx, index, item| {
            if let Some(rule) = self.prefix.get(index).or(self.items.as_deref()) {
                valid = rule.accepts(item, depth, ctx)?;
            }
            if valid && let Some(rule) = &self.contains {
                contained += usize::from(rule.accepts(item, depth, ctx)?);
            }
            Ok(valid)
        })?;
        Ok(valid && (self.contains.is_none() || self.contains_count.accepts(contained)))
    }
}

fn number_format(format: Option<&str>, n: f64) -> bool {
    match format {
        Some("int32") => n.fract() == 0.0 && (-2147483648.0..=2147483647.0).contains(&n),
        Some("int64") => n.fract() == 0.0 && n.abs() <= 9007199254740991.0,
        _ => true,
    }
}

fn string_format(format: &str, value: &str) -> bool {
    static DATE: LazyLock<Regex> = LazyLock::new(|| builtin(r"^\d{4}-\d{2}-\d{2}$"));
    static TIME: LazyLock<Regex> =
        LazyLock::new(|| builtin(r"^\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})?$"));
    static DATETIME: LazyLock<Regex> = LazyLock::new(|| {
        builtin(r"^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$")
    });
    static DURATION: LazyLock<Regex> = LazyLock::new(|| {
        builtin(r"^P(?!$)(\d+Y)?(\d+M)?(\d+W)?(\d+D)?(T(?!$)(\d+H)?(\d+M)?(\d+(\.\d+)?S)?)?$")
    });
    static UUID: LazyLock<Regex> = LazyLock::new(|| {
        builtin(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
    });
    static HOST: LazyLock<Regex> = LazyLock::new(|| {
        builtin(
            r"^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$",
        )
    });
    static BASE64: LazyLock<Regex> = LazyLock::new(|| builtin(r"^[A-Za-z0-9+/]*={0,2}$"));
    static BASE: LazyLock<url::Url> =
        LazyLock::new(|| url::Url::parse("http://example.invalid").unwrap());
    match format {
        "date" => DATE.find(value).is_some() && real_date(value),
        "time" => TIME.find(value).is_some() && real_time(value),
        "date-time" => {
            DATETIME.find(value).is_some() && real_date(&value[..10]) && real_time(&value[11..])
        }
        "duration" => DURATION.find(value).is_some(),
        "uuid" => UUID.find(value).is_some(),
        "hostname" => value.len() <= 253 && HOST.find(value).is_some(),
        "email" | "idn-email" => value.split_once('@').is_some_and(|(local, domain)| {
            let n = local.encode_utf16().count();
            (1..=64).contains(&n)
                && !local.chars().any(|c| c.is_whitespace() || c == '\u{feff}')
                && domain.contains('.')
                && HOST.find(domain).is_some()
        }),
        "ipv4" => value.parse::<Ipv4Addr>().is_ok(),
        "ipv6" => ipv6(value),
        "uri" => url::Url::parse(value).is_ok(),
        "uri-reference" | "iri" => BASE.join(value).is_ok(),
        "byte" => value.len().is_multiple_of(4) && BASE64.find(value).is_some(),
        _ => true,
    }
}

fn builtin(pattern: &str) -> Regex {
    Regex::new(pattern).expect("fixed schema format expression")
}

fn real_date(value: &str) -> bool {
    let year = value[..4].parse::<i32>().unwrap_or_default();
    let month = value[5..7]
        .parse::<u8>()
        .ok()
        .and_then(|n| time::Month::try_from(n).ok());
    let day = value[8..].parse::<u8>().unwrap_or_default();
    month.is_some_and(|month| time::Date::from_calendar_date(year, month, day).is_ok())
}

/// `hh:mm:ss` with an optional offset, whose form was checked. 60 seconds is a leap second, which there
/// is only at the end of a UTC day (RFC 3339).
fn real_time(value: &str) -> bool {
    let number = |text: &str, limit: i32| text.parse::<i32>().ok().filter(|n| *n < limit);
    let clock = |text: &str| Some(number(&text[..2], 24)? * 60 + number(&text[3..5], 60)?);
    let offset = match value[8..].find(['+', '-']) {
        None => Some(0),
        Some(at) => clock(&value[at + 9..]).map(|offset| {
            if value.as_bytes()[at + 8] == b'-' {
                -offset
            } else {
                offset
            }
        }),
    };
    match (clock(value), number(&value[6..8], 61), offset) {
        (Some(minutes), Some(60), Some(offset)) => (minutes - offset).rem_euclid(1440) == 1439,
        (clock, second, offset) => clock.is_some() && second.is_some() && offset.is_some(),
    }
}

fn ipv6(value: &str) -> bool {
    value.parse::<std::net::Ipv6Addr>().is_ok()
}

#[cfg(test)]
#[test]
fn an_ipv6_address_is_written_whole() {
    for good in ["::", "::1", "1:2:3:4:5:6:7:8", "1::8", "::ffff:10.0.0.1"] {
        assert!(ipv6(good), "{good}");
    }
    for bad in [
        "",
        ":1:2:3:4:5:6:7:8",
        ":::",
        "1:::2",
        "1:2:3:4:5:6:7:8::",
        "1:2:3",
        "fe80::1%eth0",
    ] {
        assert!(!ipv6(bad), "{bad}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn an_unbounded_count_needs_no_measurement() {
        assert!(Count::new(None, None).unbounded());
        assert!(!Count::new(Some(1), None).unbounded());
        assert!(!Count::new(None, Some(3)).unbounded());
    }

    #[test]
    fn an_over_long_property_name_matches_no_pattern_property() {
        let defs = json!({"s": {
            "type": ["object"],
            "patternProperties": {"^a": {"type": ["string"]}}
        }});
        let schema = Schema::compile(&defs, "s").unwrap();

        // A short name that matches the pattern must satisfy the string rule.
        assert!(schema.check(&json!({"ab": 1})).is_err());

        // The same shape under a name over the bound matches no pattern, so the number is
        // unconstrained (additionalProperties is absent) rather than judged by the string rule.
        let mut long = serde_json::Map::new();
        long.insert("a".repeat(MAX_PATTERN_BYTES + 1), json!(1));
        assert!(schema.check(&Value::Object(long)).is_ok());
    }
}

#[cfg(test)]
mod subset_tests {
    //! The JSON Schema runtime: what a compiled definition asserts about a value, the pointers it reports and
    //! the formats it checks. These are the runtime halves of `test/jsonschema.test.ts`. The control plane's
    //! compilation (SchemaCompiler, OAS normalisation, $ref resolution, refusals) stays on the control plane.
    use super::*;
    use serde_json::json;

    fn schema(definition: Value) -> Schema {
        Schema::compile(&json!({"s": definition}), "s").unwrap()
    }

    impl Schema {
        fn explained(&self, value: &Value) -> Issues {
            self.issues(Part::Tree(value), MAX_SCHEMA_VISITS, 0, Issues::LIMIT)
        }
    }

    fn reported(issues: &Issues) -> Vec<(&str, &str)> {
        issues
            .items
            .iter()
            .map(|issue| (issue.path.as_str(), issue.rule))
            .collect()
    }

    #[test]
    fn nested_pointers_escape_each_segment_and_name_the_failing_branch() {
        let defined = schema(json!({
            "type": ["object"],
            "properties": {
                "items/~": {"type": ["array"], "items": {"anyOf": [
                    {"type": ["object"], "properties": {"a/": {"type": ["integer"]}}},
                    {"type": ["object"], "required": ["~b"]}
                ]}},
                "next/~": {"type": ["integer"]}
            }
        }));
        let value = json!({"items/~": [{"a/": "bad"}], "next/~": false});
        assert_eq!(
            reported(&defined.explained(&value)),
            vec![("/items~1~0/0", "anyOf"), ("/next~1~0", "type")]
        );
    }

    #[test]
    fn string_limits_count_code_points_not_bytes_or_utf16_units() {
        let defined = schema(json!({"type": ["string"], "minLength": 4, "maxLength": 4}));
        assert!(defined.check(&json!("a🙂x🙂")).is_ok());
        assert_eq!(
            reported(&defined.explained(&json!("a🙂🙂"))),
            vec![("/", "minLength")]
        );
        assert_eq!(
            reported(&defined.explained(&json!("aaaa🙂"))),
            vec![("/", "maxLength")]
        );
    }

    #[test]
    fn a_property_named_proto_is_an_ordinary_property() {
        let defined = schema(json!({
            "type": ["object"],
            "properties": {"__proto__": {"type": ["integer"]}},
            "additionalProperties": {"not": {}}
        }));
        assert!(defined.check(&json!({"__proto__": 1})).is_ok());
        assert_eq!(
            reported(&defined.explained(&json!({"__proto__": "one"}))),
            vec![("/__proto__", "type")]
        );
        assert!(
            defined
                .explained(&json!({"__proto__": 1, "other": 2}))
                .items
                .iter()
                .any(|issue| issue.path == "/other")
        );
        assert_eq!(
            reported(
                &schema(json!({"type": ["object"], "const": {}}))
                    .explained(&json!({"__proto__": 1}))
            ),
            vec![("/", "const")]
        );
        assert!(
            schema(json!({"type": ["array"], "uniqueItems": true}))
                .check(&json!([{}, {"__proto__": 1}]))
                .is_ok()
        );
    }

    #[test]
    fn type_distinguishes_integer_from_number() {
        assert!(
            schema(json!({"type": ["integer"]}))
                .check(&json!(3))
                .is_ok()
        );
        assert!(
            schema(json!({"type": ["integer"]}))
                .check(&json!(3.5))
                .is_err()
        );
        assert!(
            schema(json!({"type": ["number"]}))
                .check(&json!(3.5))
                .is_ok()
        );
        assert!(
            schema(json!({"type": ["string", "null"]}))
                .check(&json!(null))
                .is_ok()
        );
        assert_eq!(
            reported(&schema(json!({"type": ["string"]})).explained(&json!(7))),
            vec![("/", "type")]
        );
    }

    #[test]
    fn object_keywords_report_pointers_into_the_failure() {
        let object = schema(json!({
            "type": ["object"],
            "required": ["name", "id"],
            "properties": {
                "name": {"type": ["string"], "minLength": 2},
                "id": {"type": ["integer"], "minimum": 1}
            },
            "additionalProperties": {"not": {}}
        }));
        assert!(object.check(&json!({"name": "rex", "id": 1})).is_ok());
        assert_eq!(
            reported(&object.explained(&json!({"name": "r", "id": 1}))),
            vec![("/name", "minLength")]
        );
        assert_eq!(
            reported(&object.explained(&json!({"name": "rex"}))),
            vec![("/id", "required")]
        );
        assert!(
            object
                .explained(&json!({"name": "rex", "id": 1, "extra": 1}))
                .items
                .iter()
                .any(|issue| issue.path == "/extra")
        );
    }

    #[test]
    fn a_pointer_segment_escapes_slash_and_tilde() {
        let defined = schema(json!({
            "type": ["object"],
            "properties": {"a/b": {"type": ["integer"]}}
        }));
        assert_eq!(
            reported(&defined.explained(&json!({"a/b": "no"}))),
            vec![("/a~1b", "type")]
        );
    }

    #[test]
    fn array_keywords_check_count_uniqueness_position_and_containment() {
        assert_eq!(
            reported(
                &schema(json!({"type": ["array"], "items": {"type": ["integer"]}, "minItems": 2}))
                    .explained(&json!([1]))
            ),
            vec![("/", "minItems")]
        );
        assert!(
            schema(json!({"type": ["array"], "uniqueItems": true}))
                .check(&json!([{"a": 1}, {"a": 1}]))
                .is_err()
        );
        assert_eq!(
            reported(
                &schema(json!({"type": ["array"], "items": {"type": ["integer"]}}))
                    .explained(&json!([1, "x"]))
            ),
            vec![("/1", "type")]
        );
        assert!(
            schema(json!({
                "type": ["array"],
                "prefixItems": [{"type": ["string"]}],
                "items": {"type": ["integer"]}
            }))
            .check(&json!(["a", 1]))
            .is_ok()
        );
        assert!(
            schema(json!({"type": ["array"], "contains": {"const": 3}, "minContains": 2}))
                .check(&json!([3, 1]))
                .is_err()
        );
    }

    #[test]
    fn exclusive_and_multiple_of_bounds() {
        assert_eq!(
            reported(
                &schema(json!({"type": ["integer"], "exclusiveMinimum": 0})).explained(&json!(0))
            ),
            vec![("/", "exclusiveMinimum")]
        );
        let decimal = schema(json!({"type": ["number"], "multipleOf": 0.1}));
        assert!(decimal.check(&json!(0.3)).is_ok());
        assert!(decimal.check(&json!(0.35)).is_err());
    }

    #[test]
    fn applicators_compose_and_report_their_branch_counts() {
        assert!(
            schema(json!({"allOf": [{"type": ["integer"]}, {"minimum": 5}]}))
                .check(&json!(4))
                .is_err()
        );
        assert_eq!(
            reported(
                &schema(json!({"anyOf": [{"type": ["string"]}, {"type": ["integer"]}]}))
                    .explained(&json!(true))
            ),
            vec![("/", "anyOf")]
        );
        let exactly_one = schema(json!({"oneOf": [{"type": ["integer"]}, {"minimum": 0}]}));
        assert!(
            exactly_one.explained(&json!(5)).items[0]
                .message
                .contains("matched 2")
        );
        assert!(
            schema(json!({"not": {"type": ["string"]}}))
                .check(&json!("x"))
                .is_err()
        );
        let conditional = schema(json!({
            "if": {"type": ["integer"]},
            "then": {"minimum": 10},
            "else": {"type": ["string"]}
        }));
        assert!(conditional.check(&json!(5)).is_err());
        assert!(conditional.check(&json!(11)).is_ok());
        assert!(conditional.check(&json!("hello")).is_ok());
    }

    #[test]
    fn a_nullable_type_is_the_union_with_null_and_nothing_more() {
        assert!(
            schema(json!({"type": ["string", "null"]}))
                .check(&json!(null))
                .is_ok()
        );
        assert!(
            schema(json!({"type": ["string"]}))
                .check(&json!(null))
                .is_err()
        );
    }

    #[test]
    fn a_recursive_reference_resolves_inside_the_document_and_terminates() {
        let defs = json!({"Node": {
            "type": ["object"],
            "properties": {"value": {"type": ["integer"]}, "next": {"$ref": "Node"}}
        }});
        let node = Schema::compile(&defs, "Node").unwrap();
        assert!(
            node.check(&json!({"value": 1, "next": {"value": 2}}))
                .is_ok()
        );
        assert_eq!(
            reported(&node.explained(&json!({"value": 1, "next": {"value": "x"}}))),
            vec![("/next/value", "type")]
        );
    }

    #[test]
    fn a_pattern_matches_and_a_long_value_is_not_matched_at_all() {
        let defined = schema(json!({"type": ["string"], "pattern": "^[a-z]+$"}));
        assert!(defined.check(&json!("abc")).is_ok());
        assert!(defined.check(&json!("ABC")).is_err());
        let long = "a".repeat(MAX_PATTERN_BYTES + 1);
        assert!(
            defined.explained(&json!(long)).items[0]
                .message
                .contains("was not matched")
        );
    }

    #[test]
    fn errors_are_bounded_and_say_so() {
        let defined = schema(json!({"type": ["array"], "items": {"type": ["integer"]}}));
        let value = Value::Array(vec![json!("x"); 100]);
        let issues = defined.explained(&value);
        assert_eq!(issues.items.len(), Issues::LIMIT);
        assert!(issues.truncated);
    }

    /// Review 2026-12-23, round 4.
    #[test]
    fn a_document_too_deep_to_judge_does_not_pass_a_negation() {
        let node = json!({"type": ["object"], "properties": {"a": {"$ref": "node"}}, "additionalProperties": {"not": {}}});
        let defs = json!({"node": node, "root": {"not": {"$ref": "node"}}});
        let nested = |levels: usize| (0..levels).fold(json!({}), |inner, _| json!({"a": inner}));
        let schema = Schema::compile(&defs, "root").unwrap();
        assert!(schema.check(&nested(5)).is_err());
        assert!(schema.check(&nested(100)).is_err());
        assert!(schema.check(&json!({"b": 1})).is_ok());
    }

    #[test]
    fn formats_assert_their_syntax_and_an_unknown_format_asserts_nothing() {
        assert!(!string_format("date", "2026-02-30"));
        assert!(string_format("date", "2026-02-28"));
        assert!(string_format("date-time", "2026-09-01T10:00:00Z"));
        assert!(string_format("date", "0000-02-29"));
        assert!(string_format("date-time", "2026-12-31T23:59:60.5Z"));
        assert!(string_format("date-time", "2027-01-01T00:59:60+01:00"));
        assert!(!string_format("date-time", "2026-12-31T23:59:60.5+01:00"));
        assert!(!string_format("time", "10:00:60"));
        assert!(!string_format("date-time", "2026-09-01T25:00:00Z"));
        assert!(!string_format("date-time", "2026-09-01T10:00:00+01:60"));
        assert!(string_format("time", "10:00:00"));
        assert!(!string_format("time", "10:60:00"));
        assert!(!string_format("uuid", "not-a-uuid"));
        assert!(string_format("ipv4", "10.0.0.1"));
        assert!(!string_format("ipv4", "10.0.0.256"));
        assert!(string_format("ipv6", "::1"));
        assert!(!number_format(Some("int32"), 2f64.powi(40)));
        assert!(string_format("iban", "anything"));
    }
}

#[cfg(test)]
mod text_tests {
    //! A document kept as text is judged as its tree is: one verdict, and the same reasons in the same words.
    use super::*;
    use crate::json_part::{Key, same};
    use serde_json::json;
    use std::hash::{BuildHasher, RandomState};

    /// Too long for a tree, wherever it is written.
    const PAD: usize = (64 << 10) + 1;

    struct Dice(u64);

    impl Dice {
        fn below(&mut self, sides: u64) -> u64 {
            self.0 = self
                .0
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            (self.0 >> 33) % sides
        }

        fn value(&mut self, depth: usize) -> Value {
            let kinds = if depth == 0 { 6 } else { 10 };
            match self.below(kinds) {
                0 => Value::Null,
                1 => json!(self.below(2) == 0),
                2 => json!(self.below(4)),
                3 => json!(self.below(8) as f64 / 2.0),
                4 | 5 => {
                    json!(["", "a", "ab", "b/~\"\u{e9}\n", "2026-12-29"][self.below(5) as usize])
                }
                6 | 7 => (0..self.below(4)).map(|_| self.value(depth - 1)).collect(),
                _ => {
                    let names = ["a", "ab", "b/~", "1", "0"];
                    let members = (0..self.below(5)).map(|_| {
                        (
                            names[self.below(5) as usize].to_owned(),
                            self.value(depth - 1),
                        )
                    });
                    Value::Object(members.collect())
                }
            }
        }
    }

    /// The value with room inside each object and array, so none of them is short enough for a tree. A name is
    /// written twice when `twice` says so, and the second value counts.
    fn spread(value: &Value, twice: bool, out: &mut String) {
        let pad = |out: &mut String| out.extend(std::iter::repeat_n(' ', PAD));
        match value {
            Value::Array(items) => {
                out.push('[');
                pad(out);
                for (index, item) in items.iter().enumerate() {
                    out.push_str(if index == 0 { "" } else { " , " });
                    spread(item, twice, out);
                }
                out.push(']');
            }
            Value::Object(members) => {
                out.push('{');
                pad(out);
                for (index, (name, member)) in members.iter().enumerate() {
                    out.push_str(if index == 0 { "" } else { "," });
                    let name = Value::String(name.clone());
                    if twice {
                        out.push_str(&format!("{name}:[7],"));
                    }
                    out.push_str(&format!("{name} : "));
                    spread(member, twice, out);
                }
                out.push('}');
            }
            other => out.push_str(&other.to_string()),
        }
    }

    fn told(issues: &Issues) -> Vec<(String, &'static str, String, usize)> {
        issues
            .items
            .iter()
            .map(|i| (i.path.clone(), i.rule, i.message.clone(), i.quoted))
            .collect()
    }

    #[test]
    fn a_document_kept_as_text_is_judged_as_its_tree_is() {
        let schemas = [
            json!({"type": ["object"], "required": ["a", "ab"], "properties": {"a": {"type": ["integer"]}, "1": {"type": ["string"]}},
                "additionalProperties": {"type": ["array", "null"]}}),
            json!({"patternProperties": {"^a": {"type": ["number", "string"]}}, "propertyNames": {"maxLength": 2},
                "minProperties": 1, "maxProperties": 2}),
            json!({"type": ["array", "object"], "minItems": 1, "maxItems": 2, "uniqueItems": true, "items": {"type": ["integer", "array"]}}),
            json!({"prefixItems": [{"type": ["string"]}, {"type": ["object"]}], "contains": {"type": ["integer"]}, "minContains": 1, "maxContains": 1}),
            json!({"anyOf": [{"type": ["array"], "contains": {"type": ["array"]}}, {"required": ["a"]}, {"type": ["string"], "format": "date"}]}),
            json!({"oneOf": [{"type": ["object"]}, {"properties": {"a": {"minimum": 1}}}, {"type": ["array"], "maxItems": 0}]}),
            json!({"not": {"properties": {"a": {"type": ["object"]}}, "required": ["a"]}}),
            json!({"if": {"required": ["ab"]}, "then": {"minProperties": 2}, "else": {"allOf": [{"type": ["array"]}, {"uniqueItems": true}]}}),
            json!({"enum": [[], {}, [1], {"a": 1}, "a", null, 2]}),
            json!({"const": {"a": [], "ab": null}}),
            json!({"nullableAny": true, "type": ["object"], "properties": {"a": {"$ref": "s"}, "ab": {"$ref": "s"}}}),
            json!({"items": {"$ref": "s"}, "additionalProperties": {"$ref": "s"}, "pattern": "^a", "multipleOf": 1}),
        ];
        let compiled: Vec<_> = schemas
            .iter()
            .map(|schema| Schema::compile(&json!({"s": schema}), "s").unwrap())
            .collect();
        let (mut accepted, mut refused) = (0, 0);
        let mut dice = Dice(20261229);
        for round in 0..1500 {
            let value = loop {
                let value = dice.value(3);
                if value.is_array() || value.is_object() {
                    break value;
                }
            };
            let mut text = String::new();
            spread(&value, round % 2 == 0, &mut text);
            for (index, schema) in compiled.iter().enumerate() {
                let verdict =
                    |part| schema.accepts(part, &mut { MAX_SCHEMA_VISITS }, &mut { usize::MAX });
                let expected = verdict(Part::Tree(&value));
                assert_eq!(
                    verdict(Part::Text(&text)),
                    expected,
                    "schema {index}: {value}"
                );
                let reasons =
                    |part| told(&schema.issues(part, MAX_SCHEMA_VISITS, usize::MAX, Issues::LIMIT));
                let tree = reasons(Part::Tree(&value));
                assert_eq!(reasons(Part::Text(&text)), tree, "schema {index}: {value}");
                assert_eq!(
                    tree.is_empty(),
                    expected == Ok(true),
                    "schema {index}: {value}"
                );
                if expected == Ok(true) {
                    accepted += 1;
                } else {
                    refused += 1;
                }
            }
        }
        assert!(
            accepted > 1000 && refused > 1000,
            "{accepted} accepted, {refused} refused"
        );
    }

    #[test]
    fn equal_values_are_equal_however_they_are_held() {
        let hasher = RandomState::new();
        let mut dice = Dice(7);
        let mut equal = 0;
        for _ in 0..3000 {
            let (a, b) = (dice.value(2), dice.value(2));
            let (mut left, mut right) = (String::new(), String::new());
            spread(&a, false, &mut left);
            spread(&b, true, &mut right);
            let expected = crate::validation::same_json(&a, &b);
            equal += usize::from(expected);
            for (x, y) in [
                (Part::Text(&left), Part::Text(&right)),
                (Part::Tree(&a), Part::Text(&right)),
                (Part::Text(&left), Part::Tree(&b)),
            ] {
                assert_eq!(same(x, y), expected, "{a} and {b}");
                if expected {
                    assert_eq!(
                        hasher.hash_one(Key(x)),
                        hasher.hash_one(Key(y)),
                        "{a} and {b}"
                    );
                }
            }
        }
        assert!(equal > 50, "{equal}");
        let long = format!("\"{}\\n\"", "x".repeat(PAD));
        let value: Value = serde_json::from_str(&long).unwrap();
        assert!(same(Part::Text(&long), Part::Tree(&value)));
        assert!(!same(Part::Text(&long), Part::Tree(&json!("x"))));
    }

    #[test]
    fn reading_a_large_document_again_and_again_ends_without_a_verdict() {
        let mut text = String::new();
        spread(&json!([[[[1]]]]), false, &mut text);
        let schema = Schema::compile(&json!({"s": {"items": {"$ref": "s"}}}), "s").unwrap();
        let mut read = text.len() * 2;
        let verdict = schema.accepts(Part::Text(&text), &mut { MAX_SCHEMA_VISITS }, &mut read);
        assert!(verdict.is_err());
        let issues = schema.issues(
            Part::Text(&text),
            MAX_SCHEMA_VISITS,
            text.len() * 2,
            Issues::LIMIT,
        );
        assert_eq!(issues.items[0].rule, "schema");
        assert_eq!(
            schema.accepts(Part::Text(&text), &mut { MAX_SCHEMA_VISITS }, &mut {
                text.len() * 4
            }),
            Ok(true)
        );
    }
}
