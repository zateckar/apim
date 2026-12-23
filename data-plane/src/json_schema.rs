use crate::pattern::{MAX_PATTERN_BYTES, Pattern};
use crate::validation::{Issues, NumericBounds, same_json, weight};
use regress::Regex;
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    hash::{Hash, Hasher},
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

    /// An error is not a verdict: the evaluation ran out of `visits` or depth.
    pub(crate) fn accepts(&self, value: &Value, visits: &mut usize) -> Result<bool> {
        let mut eval = Evaluator {
            remaining: *visits,
            defs: &self.defs,
        };
        let accepted = self.root.accepts(value, 0, &mut eval);
        *visits = eval.remaining;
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
        match self.accepts(value, &mut { MAX_SCHEMA_VISITS }) {
            Ok(true) => Ok(()),
            Ok(false) => Err("JSON value failed schema validation"),
            Err(reason) => Err(reason),
        }
    }

    pub(crate) fn issues(&self, value: &Value, limit: usize) -> Issues {
        let mut eval = Evaluator {
            remaining: MAX_SCHEMA_VISITS,
            defs: &self.defs,
        };
        let mut issues = Issues::default();
        if let Err(message) = self
            .root
            .explain(value, 0, &mut eval, "", limit, &mut issues)
        {
            issues.push("", "schema", message, limit);
        }
        issues
    }
}

struct Evaluator<'a> {
    defs: &'a HashMap<String, Node>,
    remaining: usize,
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

    fn matches(self, value: &Value) -> bool {
        match self {
            Self::Null => value.is_null(),
            Self::Boolean => value.is_boolean(),
            Self::String => value.is_string(),
            Self::Object => value.is_object(),
            Self::Array => value.is_array(),
            Self::Number => value.is_number(),
            Self::Integer => value.as_f64().is_some_and(|n| n.fract() == 0.0),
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

    fn accepts(&self, value: &Value, depth: usize, ctx: &mut Evaluator<'_>) -> Result<bool> {
        // An error and not a verdict: under a `not`, "does not match" let the document through.
        if depth > MAX_SCHEMA_DEPTH {
            return Err("JSON schema evaluation nested too deep");
        }
        ctx.remaining = ctx
            .remaining
            .checked_sub(1)
            .ok_or("JSON schema evaluation budget exceeded")?;
        let deeper = depth + 1;
        if let Some(reference) = &self.reference {
            let target = &ctx.defs[reference];
            if !target.accepts(value, deeper, ctx)? {
                return Ok(false);
            }
        }
        if self.nullable && value.is_null() {
            return Ok(true);
        }
        if self
            .types
            .as_ref()
            .is_some_and(|types| !types.iter().any(|kind| kind.matches(value)))
            || self
                .constant
                .as_ref()
                .is_some_and(|constant| !same_json(constant, value))
            || self
                .values
                .as_ref()
                .is_some_and(|values| !values.iter().any(|v| same_json(v, value)))
        {
            return Ok(false);
        }
        let valid = match value {
            Value::String(text) => self.accepts_string(text),
            Value::Number(number) => number.as_f64().is_some_and(|n| {
                self.number.matches(n) && number_format(self.format.as_deref(), n)
            }),
            Value::Array(values) => self.array.accepts(values, deeper, ctx)?,
            Value::Object(values) => self.object.accepts(values, deeper, ctx)?,
            _ => true,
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
    fn accepts(
        &self,
        values: &serde_json::Map<String, Value>,
        depth: usize,
        ctx: &mut Evaluator<'_>,
    ) -> Result<bool> {
        if !self.count.accepts(values.len())
            || self.required.iter().any(|key| !values.contains_key(key))
        {
            return Ok(false);
        }
        for (key, value) in values {
            if let Some(rule) = &self.names
                && !rule.accepts(&Value::String(key.clone()), depth, ctx)?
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

fn value_type(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
        Value::Number(_) if Kind::Integer.matches(value) => "integer",
        Value::Number(_) => "number",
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
        value: &Value,
        ctx: &mut Evaluator<'_>,
    ) -> Result<()> {
        rule.explain(value, self.depth + 1, ctx, path, self.limit, self.issues)
    }
}

impl Node {
    fn explain(
        &self,
        value: &Value,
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
        if let Some(reference) = &self.reference {
            out.nested(path, &ctx.defs[reference], value, ctx)?;
        }
        if self.nullable && value.is_null() {
            return Ok(());
        }
        if let Some(types) = &self.types
            && !types.iter().any(|kind| kind.matches(value))
        {
            let types = types
                .iter()
                .map(|kind| kind.name())
                .collect::<Vec<_>>()
                .join(" or ");
            out.add(
                "type",
                format!("expected {types}, got {}", value_type(value)),
            );
            return Ok(());
        }
        if let Some(allowed) = &self.values
            && !allowed.iter().any(|v| same_json(v, value))
        {
            let allowed = allowed
                .iter()
                .map(wire_literal)
                .collect::<Vec<_>>()
                .join(", ");
            out.add("enum", format!("expected one of {allowed}"));
        }
        if let Some(constant) = &self.constant
            && !same_json(constant, value)
        {
            out.add("const", format!("expected {}", wire_literal(constant)));
        }
        match value {
            Value::String(text) => {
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
                    } else if !pattern.matches(text) {
                        out.add("pattern", format!("does not match {source}"));
                    }
                }
                if let Some(format) = &self.format
                    && !string_format(format, text)
                {
                    out.add("format", format_message(format));
                }
            }
            Value::Number(number) => {
                let n = number.as_f64().expect("finite JSON number");
                for (keyword, message) in self.number.issues(n) {
                    out.add(keyword, message);
                }
                if let Some(format) = &self.format
                    && !number_format(Some(format), n)
                {
                    out.add("format", format_message(format));
                }
            }
            Value::Array(values) => self.array.explain(values, ctx, &mut out)?,
            Value::Object(values) => self.object.explain(values, ctx, &mut out)?,
            _ => {}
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
        values: &serde_json::Map<String, Value>,
        ctx: &mut Evaluator<'_>,
        out: &mut Diagnostic<'_>,
    ) -> Result<()> {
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
            if !values.contains_key(name) {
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
        let mut fields: Vec<_> = values.iter().collect();
        fields.sort_by_cached_key(|(name, _)| index(name));
        for (name, value) in fields {
            let path = child(out.path, name);
            if let Some(rule) = &self.names {
                out.nested(&path, rule, &Value::String(name.clone()), ctx)?;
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
        values: &[Value],
        ctx: &mut Evaluator<'_>,
        out: &mut Diagnostic<'_>,
    ) -> Result<()> {
        if values.len() < self.count.0 {
            out.add("minItems", format!("fewer than {} items", self.count.0));
        }
        if values.len() > self.count.1 {
            out.add("maxItems", format!("more than {} items", self.count.1));
        }
        if self.unique {
            let mut unique = HashSet::new();
            if let Some(index) = values.iter().position(|value| !unique.insert(Key(value))) {
                out.issues.push(
                    &format!("{}/{index}", out.path),
                    "uniqueItems",
                    "duplicates an earlier item",
                    out.limit,
                );
            }
        }
        for (index, value) in values.iter().enumerate() {
            if let Some(rule) = self.prefix.get(index).or(self.items.as_deref()) {
                out.nested(&format!("{}/{index}", out.path), rule, value, ctx)?;
                if out.issues.full(out.limit) {
                    return Ok(());
                }
            }
        }
        if let Some(rule) = &self.contains {
            let mut matching = 0;
            for value in values {
                matching += usize::from(rule.accepts(value, out.depth + 1, ctx)?);
            }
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
    fn accepts(&self, values: &[Value], depth: usize, ctx: &mut Evaluator<'_>) -> Result<bool> {
        if !self.count.accepts(values.len()) {
            return Ok(false);
        }
        if self.unique {
            let mut unique = HashSet::with_capacity(values.len());
            if !values.iter().all(|value| unique.insert(Key(value))) {
                return Ok(false);
            }
        }
        let mut contained = 0;
        for (index, value) in values.iter().enumerate() {
            if let Some(rule) = self.prefix.get(index).or(self.items.as_deref())
                && !rule.accepts(value, depth, ctx)?
            {
                return Ok(false);
            }
            if let Some(rule) = &self.contains
                && rule.accepts(value, depth, ctx)?
            {
                contained += 1;
            }
        }
        Ok(self.contains.is_none() || self.contains_count.accepts(contained))
    }
}

struct Key<'a>(&'a Value);

impl PartialEq for Key<'_> {
    fn eq(&self, other: &Self) -> bool {
        same_json(self.0, other.0)
    }
}
impl Eq for Key<'_> {}
impl Hash for Key<'_> {
    fn hash<H: Hasher>(&self, state: &mut H) {
        std::mem::discriminant(self.0).hash(state);
        match self.0 {
            Value::Null => {}
            Value::Bool(value) => value.hash(state),
            Value::String(value) => value.hash(state),
            Value::Number(value) => {
                let value = value.as_f64().expect("JSON numbers are finite");
                if value == 0.0 {
                    0_u64.hash(state)
                } else {
                    value.to_bits().hash(state)
                }
            }
            Value::Array(values) => {
                values.len().hash(state);
                for value in values {
                    Key(value).hash(state);
                }
            }
            Value::Object(values) => {
                values.len().hash(state);
                let mut fields: Vec<_> = values.iter().collect();
                fields.sort_unstable_by_key(|(key, _)| key.as_str());
                for (key, value) in fields {
                    key.hash(state);
                    Key(value).hash(state);
                }
            }
        }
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
            reported(&defined.issues(&value, Issues::LIMIT)),
            vec![("/items~1~0/0", "anyOf"), ("/next~1~0", "type")]
        );
    }

    #[test]
    fn string_limits_count_code_points_not_bytes_or_utf16_units() {
        let defined = schema(json!({"type": ["string"], "minLength": 4, "maxLength": 4}));
        assert!(defined.check(&json!("a🙂x🙂")).is_ok());
        assert_eq!(
            reported(&defined.issues(&json!("a🙂🙂"), Issues::LIMIT)),
            vec![("/", "minLength")]
        );
        assert_eq!(
            reported(&defined.issues(&json!("aaaa🙂"), Issues::LIMIT)),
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
            reported(&defined.issues(&json!({"__proto__": "one"}), Issues::LIMIT)),
            vec![("/__proto__", "type")]
        );
        assert!(
            defined
                .issues(&json!({"__proto__": 1, "other": 2}), Issues::LIMIT)
                .items
                .iter()
                .any(|issue| issue.path == "/other")
        );
        assert_eq!(
            reported(
                &schema(json!({"type": ["object"], "const": {}}))
                    .issues(&json!({"__proto__": 1}), Issues::LIMIT)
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
            reported(&schema(json!({"type": ["string"]})).issues(&json!(7), Issues::LIMIT)),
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
            reported(&object.issues(&json!({"name": "r", "id": 1}), Issues::LIMIT)),
            vec![("/name", "minLength")]
        );
        assert_eq!(
            reported(&object.issues(&json!({"name": "rex"}), Issues::LIMIT)),
            vec![("/id", "required")]
        );
        assert!(
            object
                .issues(&json!({"name": "rex", "id": 1, "extra": 1}), Issues::LIMIT)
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
            reported(&defined.issues(&json!({"a/b": "no"}), Issues::LIMIT)),
            vec![("/a~1b", "type")]
        );
    }

    #[test]
    fn array_keywords_check_count_uniqueness_position_and_containment() {
        assert_eq!(
            reported(
                &schema(json!({"type": ["array"], "items": {"type": ["integer"]}, "minItems": 2}))
                    .issues(&json!([1]), Issues::LIMIT)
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
                    .issues(&json!([1, "x"]), Issues::LIMIT)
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
                &schema(json!({"type": ["integer"], "exclusiveMinimum": 0}))
                    .issues(&json!(0), Issues::LIMIT)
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
                    .issues(&json!(true), Issues::LIMIT)
            ),
            vec![("/", "anyOf")]
        );
        let exactly_one = schema(json!({"oneOf": [{"type": ["integer"]}, {"minimum": 0}]}));
        assert!(
            exactly_one.issues(&json!(5), Issues::LIMIT).items[0]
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
            reported(&node.issues(&json!({"value": 1, "next": {"value": "x"}}), Issues::LIMIT)),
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
            defined.issues(&json!(long), Issues::LIMIT).items[0]
                .message
                .contains("was not matched")
        );
    }

    #[test]
    fn errors_are_bounded_and_say_so() {
        let defined = schema(json!({"type": ["array"], "items": {"type": ["integer"]}}));
        let value = Value::Array(vec![json!("x"); 100]);
        let issues = defined.issues(&value, Issues::LIMIT);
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
