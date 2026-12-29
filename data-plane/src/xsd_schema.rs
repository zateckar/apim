use crate::{
    pattern::Pattern,
    validation::{
        Declaration, Issues, Particle, SoapVersion, XmlType, valid_xml_characters, xml_reference,
    },
};
use quick_xml::{Reader, events::Event};
use regress::Regex;
use roxmltree::{Document, Node, ParsingOptions};
use serde::{Deserialize, Deserializer, de::Error};
use std::{
    borrow::Cow,
    cmp::Ordering,
    collections::{HashMap, HashSet},
    sync::{Arc, LazyLock},
};

const XSD: &str = "{http://www.w3.org/2001/XMLSchema}";
const XSI: &str = "http://www.w3.org/2001/XMLSchema-instance";
type Result<T> = std::result::Result<T, &'static str>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Attribute {
    qname: String,
    type_ref: String,
    #[serde(rename = "use")]
    usage: AttributeUse,
    fixed: Option<String>,
}

impl Attribute {
    pub(crate) fn required(&self) -> bool {
        self.usage == AttributeUse::Required
    }
}

#[derive(Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum AttributeUse {
    Optional,
    Required,
    Prohibited,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Simple {
    builtin: String,
    variety: Variety,
    facets: Facets,
    item_ref: Option<String>,
    member_refs: Vec<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Variety {
    #[default]
    Atomic,
    List,
    Union,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Facets {
    enumeration: Option<Vec<String>>,
    #[serde(deserialize_with = "patterns")]
    patterns: Option<Vec<Pattern>>,
    #[serde(deserialize_with = "pattern_steps")]
    base_patterns: Vec<Vec<Pattern>>,
    length: Option<usize>,
    min_length: Option<usize>,
    max_length: Option<usize>,
    min_inclusive: Option<String>,
    max_inclusive: Option<String>,
    min_exclusive: Option<String>,
    max_exclusive: Option<String>,
    total_digits: Option<usize>,
    fraction_digits: Option<usize>,
    white_space: Option<Whitespace>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Whitespace {
    Preserve,
    Replace,
    Collapse,
}

fn patterns<'de, D: Deserializer<'de>>(
    input: D,
) -> std::result::Result<Option<Vec<Pattern>>, D::Error> {
    Option::<Vec<String>>::deserialize(input)?
        .map(|patterns| {
            patterns
                .iter()
                .map(|pattern| Pattern::compile(pattern).map_err(D::Error::custom))
                .collect()
        })
        .transpose()
}

/// The patterns of the types a type was derived from, a list for each step (review 2026-12-23, round 6).
fn pattern_steps<'de, D: Deserializer<'de>>(
    input: D,
) -> std::result::Result<Vec<Vec<Pattern>>, D::Error> {
    Vec::<Vec<String>>::deserialize(input)?
        .iter()
        .map(|step| {
            step.iter()
                .map(|pattern| Pattern::compile(pattern).map_err(D::Error::custom))
                .collect()
        })
        .collect()
}

impl Facets {
    /// One pattern of each derivation step. Within a step they are alternatives.
    fn matches(&self, value: &str) -> bool {
        self.patterns
            .iter()
            .chain(&self.base_patterns)
            .all(|step| step.iter().any(|pattern| pattern.matches(value)))
    }

    fn fits(&self, length: usize) -> bool {
        self.length.is_none_or(|n| length == n)
            && self.min_length.is_none_or(|n| length >= n)
            && self.max_length.is_none_or(|n| length <= n)
    }
}

pub(crate) struct Schema {
    types: Arc<HashMap<String, XmlType>>,
    element: Declaration,
    version: SoapVersion,
}

impl Schema {
    pub(crate) fn new(
        types: Arc<HashMap<String, XmlType>>,
        element: Declaration,
        version: SoapVersion,
    ) -> Result<Self> {
        let schema = Self {
            types,
            element,
            version,
        };
        schema.ensure_type(&schema.element.type_ref, &mut HashSet::new())?;
        Ok(schema)
    }

    fn ensure_type<'a>(&'a self, name: &'a str, checked: &mut HashSet<&'a str>) -> Result<()> {
        if name.starts_with(XSD) || !checked.insert(name) {
            return Ok(());
        }
        let kind = self.types.get(name).ok_or("missing compiled XSD type")?;
        match kind.kind.as_str() {
            "simple" => {
                for referenced in kind.simple.item_ref.iter().chain(&kind.simple.member_refs) {
                    self.ensure_type(referenced, checked)?;
                }
            }
            "complex" => {
                for attr in &kind.attributes {
                    self.ensure_type(&attr.type_ref, checked)?;
                }
                if let Some(text) = &kind.text_type_ref {
                    self.ensure_type(text, checked)?;
                }
                if let Some(particle) = &kind.particle {
                    self.ensure_particle(particle, checked)?;
                }
            }
            _ => return Err("unrecognized compiled XSD type"),
        }
        Ok(())
    }

    fn ensure_particle<'a>(
        &'a self,
        particle: &'a Particle,
        checked: &mut HashSet<&'a str>,
    ) -> Result<()> {
        occurrence(particle)?;
        match particle.kind.as_str() {
            "element" => self.ensure_type(
                &particle
                    .decl
                    .as_ref()
                    .ok_or("missing XSD element")?
                    .type_ref,
                checked,
            ),
            "any" => Ok(()),
            "sequence" | "choice" | "all" => {
                for child in &particle.items {
                    self.ensure_particle(child, checked)?;
                }
                Ok(())
            }
            _ => Err("unrecognized compiled XSD particle"),
        }
    }

    pub(crate) fn check(&self, bytes: &[u8], depth: usize, count: usize) -> Result<()> {
        let doc = self.document(bytes, depth, count)?;
        let envelope = doc.root_element();
        let ns = self.version.namespace();
        if !envelope.has_tag_name((ns, "Envelope")) {
            return Err("expected SOAP Envelope");
        }
        let mut children = envelope.children().filter(Node::is_element);
        let mut next = children.next();
        if next.is_some_and(|node| node.has_tag_name((ns, "Header"))) {
            next = children.next();
        }
        let Some(body) = next.filter(|node| node.has_tag_name((ns, "Body"))) else {
            return Err("expected SOAP Body");
        };
        if children.next().is_some() {
            return Err("unexpected SOAP Envelope element");
        }
        if [envelope, body]
            .iter()
            .any(|node| !xml_trim(&text(*node)).is_empty())
        {
            return Err("unexpected text in the SOAP Envelope or Body");
        }
        let mut payloads = body.children().filter(Node::is_element);
        let first = payloads.next().ok_or("missing SOAP operation")?;
        if payloads.next().is_some() {
            return Err("SOAP Body carries several operations");
        }
        self.element(first, &self.element, depth)
    }

    fn document<'a>(&self, bytes: &'a [u8], depth: usize, count: usize) -> Result<Document<'a>> {
        check_xml_structure(bytes, depth, count)?;
        let xml = crate::scan::utf8(bytes).ok_or("invalid XML UTF-8")?;
        let nodes = count.saturating_mul(8).saturating_add(32);
        Document::parse_with_options(
            xml,
            ParsingOptions {
                nodes_limit: u32::try_from(nodes).unwrap_or(u32::MAX),
                ..ParsingOptions::default()
            },
        )
        .map_err(|_| "malformed XML or XML node limit exceeded")
    }

    pub(crate) fn issues(
        &self,
        bytes: &[u8],
        depth: usize,
        count: usize,
        reason: &'static str,
    ) -> Issues {
        let Ok(doc) = self.document(bytes, depth, count) else {
            return Issues::single("/", "xml", reason);
        };
        let ns = self.version.namespace();
        let envelope = doc.root_element();
        let payload = envelope
            .has_tag_name((ns, "Envelope"))
            .then(|| {
                envelope
                    .children()
                    .find(|node| node.has_tag_name((ns, "Body")))
                    .and_then(|body| body.children().find(Node::is_element))
            })
            .flatten();
        let Some(payload) = payload else {
            return Issues::single("/", "xml", "expected a SOAP envelope with a body element");
        };
        let tag = payload.tag_name();
        if !matches_name(payload, &self.element.qname) {
            let actual = format!("{{{}}}{}", tag.namespace().unwrap_or_default(), tag.name());
            return Issues::single(
                "/",
                "element",
                format!(
                    "expected the SOAP body element {}, found {actual}",
                    self.element.qname
                ),
            );
        }
        let mut issues = Issues::default();
        self.explain_element(
            payload,
            &self.element,
            &format!("/{}", tag.name()),
            0,
            &mut issues,
        );
        if issues.items.is_empty() {
            Issues::single("/", "xml", reason)
        } else {
            issues
        }
    }

    fn explain_element(
        &self,
        node: Node<'_, '_>,
        declaration: &Declaration,
        path: &str,
        depth: usize,
        issues: &mut Issues,
    ) {
        const LIMIT: usize = Issues::LIMIT;
        if issues.items.len() >= LIMIT {
            return;
        }
        if depth > 64 {
            issues.push(path, "depth", "nested deeper than 64 elements", LIMIT);
            return;
        }
        let node_text = text(node);
        let has_children = node.children().any(|child| child.is_element());
        if matches!(node.attribute((XSI, "nil")), Some("true" | "1")) {
            if !declaration.nillable {
                issues.push(
                    path,
                    "nillable",
                    format!("{} is not declared nillable", declaration.qname),
                    LIMIT,
                );
            } else if has_children || !xml_trim(&node_text).is_empty() {
                issues.push(path, "nillable", "an xsi:nil element must be empty", LIMIT);
            }
            return;
        }
        let node_text = match &declaration.fixed {
            Some(fixed) if node_text.is_empty() && !has_children => Cow::Borrowed(fixed.as_str()),
            _ => node_text,
        };
        if let Some(fixed) = &declaration.fixed
            && !self.same(&declaration.type_ref, &node_text, fixed)
        {
            issues.push(path, "fixed", format!("must be exactly \"{fixed}\""), LIMIT);
        }
        if declaration.type_ref == format!("{XSD}anyType") {
            return;
        }
        if let Some(kind) = self
            .types
            .get(&declaration.type_ref)
            .filter(|kind| kind.kind == "complex")
        {
            self.explain_complex(node, &node_text, kind, path, depth, issues);
        } else if has_children {
            issues.push(
                path,
                "content",
                "expected simple content, found child elements",
                LIMIT,
            );
        } else {
            self.explain_value(&node_text, &declaration.type_ref, path, depth, issues);
        }
    }

    fn explain_complex(
        &self,
        node: Node<'_, '_>,
        node_text: &str,
        kind: &XmlType,
        path: &str,
        depth: usize,
        issues: &mut Issues,
    ) {
        const LIMIT: usize = Issues::LIMIT;
        for attr in node.attributes().filter(|a| a.namespace().is_none()).chain(
            node.attributes()
                .filter(|a| a.namespace().is_some_and(|ns| ns != XSI)),
        ) {
            let rule = kind
                .attributes
                .iter()
                .find(|rule| matches_parts(attr.namespace(), attr.name(), &rule.qname));
            let label = attr.namespace().map_or_else(
                || attr.name().into(),
                |ns| format!("{{{ns}}}{}", attr.name()),
            );
            let attr_path = format!("{path}/@{label}");
            match rule {
                Some(rule) => {
                    if rule.usage == AttributeUse::Prohibited {
                        issues.push(
                            &attr_path,
                            "attribute",
                            format!("attribute \"{label}\" is prohibited here"),
                            LIMIT,
                        );
                        continue;
                    }
                    if let Some(fixed) = &rule.fixed
                        && !self.same(&rule.type_ref, attr.value(), fixed)
                    {
                        issues.push(
                            &attr_path,
                            "fixed",
                            format!("must be exactly \"{fixed}\""),
                            LIMIT,
                        );
                    }
                    self.explain_value(attr.value(), &rule.type_ref, &attr_path, depth, issues);
                }
                None if !kind.any_attribute => {
                    let name = if attr.namespace().is_none() {
                        format!("\"{label}\"")
                    } else {
                        label
                    };
                    issues.push(
                        &attr_path,
                        "attribute",
                        format!("attribute {name} is not declared here"),
                        LIMIT,
                    );
                }
                None => {}
            }
        }
        for attr in &kind.attributes {
            if attr.usage == AttributeUse::Required
                && !node
                    .attributes()
                    .any(|a| matches_parts(a.namespace(), a.name(), &attr.qname))
            {
                issues.push(
                    path,
                    "attribute",
                    format!("required attribute {} is missing", attr.qname),
                    LIMIT,
                );
            }
        }
        if issues.items.len() >= LIMIT {
            return;
        }
        let children: Vec<_> = node.children().filter(Node::is_element).collect();
        if let Some(kind) = &kind.text_type_ref {
            if children.is_empty() {
                self.explain_value(node_text, kind, path, depth, issues);
            } else {
                issues.push(
                    path,
                    "content",
                    "expected simple content, found child elements",
                    LIMIT,
                );
            }
            return;
        }
        let has_text = !kind.mixed && !xml_trim(&text(node)).is_empty();
        if let Some(particle) = &kind.particle {
            if has_text && !children.is_empty() {
                issues.push(
                    path,
                    "content",
                    "text is not allowed between elements of a non-mixed type",
                    LIMIT,
                );
            }
            if let Some(end) = (XsdDiagnostic {
                schema: self,
                children: &children,
                path,
                depth,
                issues,
            })
            .particle(particle, 0)
                && let Some(child) = children.get(end)
            {
                let name = child.tag_name().name();
                issues.push(
                    &format!("{path}/{name}"),
                    "content",
                    format!("<{name}> is unexpected here"),
                    LIMIT,
                );
            }
        } else {
            if let Some(child) = children.first() {
                issues.push(
                    path,
                    "content",
                    format!(
                        "expected no child elements, found <{}>",
                        child.tag_name().name()
                    ),
                    LIMIT,
                );
            }
            if has_text {
                issues.push(path, "content", "expected no text content", LIMIT);
            }
        }
    }

    fn explain_value(&self, raw: &str, name: &str, path: &str, depth: usize, issues: &mut Issues) {
        const LIMIT: usize = Issues::LIMIT;
        if issues.items.len() >= LIMIT || depth > 64 {
            return;
        }
        if let Some(builtin) = name.strip_prefix(XSD) {
            explain_atomic(raw, builtin, &Facets::default(), path, issues);
        } else if let Some(kind) = self.types.get(name).filter(|kind| kind.kind == "simple") {
            let kind = &kind.simple;
            match kind.variety {
                Variety::Atomic => explain_atomic(raw, &kind.builtin, &kind.facets, path, issues),
                Variety::List => {
                    if let Some(item) = &kind.item_ref {
                        for word in words(raw) {
                            self.explain_value(word, item, path, depth + 1, issues);
                            if issues.items.len() >= LIMIT {
                                break;
                            }
                        }
                    }
                    if let Some((rule, message)) = self.broken(raw, kind, None) {
                        issues.push(path, rule, message, LIMIT);
                    }
                }
                Variety::Union => {
                    let member = kind
                        .member_refs
                        .iter()
                        .find(|member| self.value(raw, member, 65 - depth).is_ok());
                    if member.is_none() {
                        issues.push_quoting(
                            path,
                            "union",
                            &short_value(raw),
                            "matches none of the union's member types",
                            LIMIT,
                        );
                    } else if let Some((rule, message)) = self.broken(raw, kind, member) {
                        issues.push(path, rule, message, LIMIT);
                    }
                }
            }
        }
    }

    fn element(&self, node: Node<'_, '_>, decl: &Declaration, depth: usize) -> Result<()> {
        if depth == 0 || !matches_name(node, &decl.qname) {
            return Err("unexpected XSD element");
        }
        let nil = matches!(node.attribute((XSI, "nil")), Some("true" | "1"));
        let has_children = node.children().any(|child| child.is_element());
        if nil {
            return if decl.nillable && !has_children && xml_trim(&text(node)).is_empty() {
                Ok(())
            } else {
                Err("invalid xsi:nil element")
            };
        }
        // An empty element that has a fixed value stands for that value (XSD 1.0, cvc-elt 5.1).
        let node_text = match &decl.fixed {
            Some(fixed) if !has_children && text(node).is_empty() => Cow::Borrowed(fixed.as_str()),
            _ => text(node),
        };
        if let Some(fixed) = &decl.fixed
            && !self.same(&decl.type_ref, &node_text, fixed)
        {
            return Err("XML element differs from its fixed value");
        }
        if let Some(builtin) = decl.type_ref.strip_prefix(XSD) {
            if builtin == "anyType" {
                return Ok(());
            }
            if has_children {
                return Err("XSD simple value has children");
            }
            return self.atomic(&node_text, builtin, &Facets::default());
        }
        let kind = &self.types[&decl.type_ref];
        if kind.kind == "simple" {
            if has_children {
                return Err("XSD simple value has children");
            }
            return self.simple(&node_text, &kind.simple, depth);
        }
        self.complex(node, &node_text, kind, depth)
    }

    fn complex(
        &self,
        node: Node<'_, '_>,
        node_text: &str,
        kind: &XmlType,
        depth: usize,
    ) -> Result<()> {
        for attr in node
            .attributes()
            .filter(|attr| attr.namespace() != Some(XSI))
        {
            let rule = kind
                .attributes
                .iter()
                .find(|rule| matches_parts(attr.namespace(), attr.name(), &rule.qname));
            if let Some(rule) = rule {
                if rule.usage == AttributeUse::Prohibited
                    || rule
                        .fixed
                        .as_deref()
                        .is_some_and(|v| !self.same(&rule.type_ref, attr.value(), v))
                {
                    return Err("XML attribute fails its XSD declaration");
                }
                self.value(attr.value(), &rule.type_ref, depth)?;
            } else if !kind.any_attribute {
                return Err("undeclared XML attribute");
            }
        }
        for attr in &kind.attributes {
            if attr.usage == AttributeUse::Required
                && !node
                    .attributes()
                    .any(|a| matches_parts(a.namespace(), a.name(), &attr.qname))
            {
                return Err("missing required XML attribute");
            }
        }
        let children: Vec<_> = node.children().filter(Node::is_element).collect();
        if let Some(kind) = &kind.text_type_ref {
            if !children.is_empty() {
                return Err("XSD simple content has children");
            }
            return self.value(node_text, kind, depth);
        }
        if !kind.mixed
            && (!children.is_empty() || kind.particle.is_none())
            && !xml_trim(&text(node)).is_empty()
        {
            return Err("unexpected text in non-mixed XML element");
        }
        match &kind.particle {
            Some(particle)
                if self.particle(particle, &children, 0, depth)? == Some(children.len()) =>
            {
                Ok(())
            }
            None if children.is_empty() => Ok(()),
            _ => Err("XML children do not match the XSD content model"),
        }
    }

    fn particle(
        &self,
        particle: &Particle,
        children: &[Node<'_, '_>],
        mut index: usize,
        depth: usize,
    ) -> Result<Option<usize>> {
        let (min, max) = occurrence(particle)?;
        let mut count = 0;
        while count < max {
            if count >= min && !can_start(particle, children.get(index).copied()) {
                break;
            }
            let Some(after) = self.particle_once(particle, children, index, depth)? else {
                break;
            };
            if after == index {
                // The particle matched nothing, so it can do so as often as its minimum asks.
                return Ok(Some(index));
            }
            count += 1;
            index = after;
        }
        Ok((count >= min).then_some(index))
    }

    fn particle_once(
        &self,
        particle: &Particle,
        children: &[Node<'_, '_>],
        mut index: usize,
        depth: usize,
    ) -> Result<Option<usize>> {
        let candidate = children.get(index).copied();
        match particle.kind.as_str() {
            "element" => {
                let decl = particle.decl.as_ref().expect("validated particle");
                if let Some(child) = candidate.filter(|child| matches_name(*child, &decl.qname)) {
                    self.element(child, decl, depth - 1)?;
                    return Ok(Some(index + 1));
                }
                Ok(None)
            }
            "any" => Ok(candidate.map(|_| index + 1)),
            "sequence" => {
                for item in &particle.items {
                    let Some(next) = self.particle(item, children, index, depth)? else {
                        return Ok(None);
                    };
                    index = next;
                }
                Ok(Some(index))
            }
            "choice" => {
                for item in &particle.items {
                    if can_start(item, candidate)
                        && let Some(next) = self.particle(item, children, index, depth)?
                    {
                        return Ok(Some(next));
                    }
                }
                Ok(particle.items.iter().any(emptiable).then_some(index))
            }
            "all" => {
                let mut seen = HashSet::new();
                while let Some(node) = children.get(index).copied() {
                    let Some((id, item)) = particle
                        .items
                        .iter()
                        .enumerate()
                        .rev()
                        .find(|(_, item)| item.kind != "any" && can_start(item, Some(node)))
                    else {
                        break;
                    };
                    if !seen.insert(id) {
                        break;
                    }
                    let Some(next) = self.particle(item, children, index, depth)? else {
                        break;
                    };
                    if next == index {
                        break;
                    }
                    index = next;
                }
                Ok(particle
                    .items
                    .iter()
                    .enumerate()
                    .all(|(id, item)| emptiable(item) || seen.contains(&id))
                    .then_some(index))
            }
            _ => Err("unrecognized compiled XSD particle"),
        }
    }

    pub(crate) fn value(&self, text: &str, name: &str, depth: usize) -> Result<()> {
        if depth == 0 {
            return Err("XSD type evaluation depth exceeded");
        }
        if let Some(builtin) = name.strip_prefix(XSD) {
            return self.atomic(text, builtin, &Facets::default());
        }
        if let Some(kind) = self.types.get(name).filter(|kind| kind.kind == "simple") {
            return self.simple(text, &kind.simple, depth);
        }
        Ok(())
    }

    fn simple(&self, text: &str, kind: &Simple, depth: usize) -> Result<()> {
        match kind.variety {
            Variety::Atomic => self.atomic(text, &kind.builtin, &kind.facets),
            Variety::List => {
                if let Some(item) = &kind.item_ref {
                    for word in words(text) {
                        self.value(word, item, depth - 1)?;
                    }
                }
                match self.broken(text, kind, None) {
                    Some((_, message)) => Err(message),
                    None => Ok(()),
                }
            }
            Variety::Union => {
                let member = kind
                    .member_refs
                    .iter()
                    .find(|member| self.value(text, member, depth - 1).is_ok())
                    .ok_or("XML value matches no XSD union member")?;
                match self.broken(text, kind, Some(member)) {
                    Some((_, message)) => Err(message),
                    None => Ok(()),
                }
            }
        }
    }

    /// The facet of a list or a union that its value breaks, whose items or member type were checked. A
    /// list is counted in items. The length comes before the patterns, as it does for one value.
    fn broken(
        &self,
        text: &str,
        kind: &Simple,
        member: Option<&String>,
    ) -> Option<(&'static str, &'static str)> {
        let facets = &kind.facets;
        let list = matches!(kind.variety, Variety::List);
        if list && !facets.fits(words(text).count()) {
            return Some(("length", "XML list has the wrong number of items"));
        }
        // A union's own facets see the value as the member it matched reads it: a string keeps its spaces.
        let spaced = |text| match member {
            Some(member) if !list => self.spaced(member, text, 64),
            _ => (
                white_space(text, Whitespace::Collapse),
                kind.item_ref
                    .as_ref()
                    .map_or("string", |item| self.spaced(item, "", 64).1),
            ),
        };
        let (value, builtin) = spaced(text);
        if let Some(values) = &facets.enumeration
            && !values
                .iter()
                .any(|entry| same_words(builtin, &spaced(entry).0, &value))
        {
            return Some(("enumeration", "XML value is outside its XSD enumeration"));
        }
        if !facets.matches(&value) {
            return Some(("pattern", "XML value does not match its XSD pattern"));
        }
        None
    }

    /// Whether two texts are the same value of the type `name`, as a `fixed` value is compared.
    fn same(&self, name: &str, a: &str, b: &str) -> bool {
        let ((a, builtin), (b, _)) = (self.spaced(name, a, 64), self.spaced(name, b, 64));
        same_words(builtin, &a, &b)
    }

    /// The text with its whitespace as the type `name` reads it, and the built-in type it, or an item of
    /// it, is compared as. Element-only and mixed content has no such type, and is compared as it stands.
    fn spaced<'a>(&'a self, name: &'a str, text: &'a str, depth: usize) -> (Cow<'a, str>, &'a str) {
        if let Some(builtin) = name.strip_prefix(XSD) {
            return (normalized(text, builtin, &Facets::default()), builtin);
        }
        let plain = (Cow::Borrowed(text), "string");
        let Some(kind) = self.types.get(name).filter(|_| depth != 0) else {
            return plain;
        };
        if kind.kind != "simple" {
            return kind
                .text_type_ref
                .as_deref()
                .map_or(plain, |inner| self.spaced(inner, text, depth - 1));
        }
        let kind = &kind.simple;
        match kind.variety {
            Variety::Atomic => (normalized(text, &kind.builtin, &kind.facets), &kind.builtin),
            Variety::List => (
                white_space(text, Whitespace::Collapse),
                kind.item_ref
                    .as_deref()
                    .map_or("string", |item| self.spaced(item, "", depth - 1).1),
            ),
            Variety::Union => kind
                .member_refs
                .iter()
                .find(|member| self.value(text, member, depth).is_ok())
                .map_or(plain, |member| self.spaced(member, text, depth - 1)),
        }
    }

    fn atomic(&self, raw: &str, builtin: &str, facets: &Facets) -> Result<()> {
        let value = normalized(raw, builtin, facets);
        if !builtin_accepts(builtin, &value) {
            return Err("XML value fails its XSD type");
        }
        if facets
            .enumeration
            .as_ref()
            .is_some_and(|values| !values.iter().any(|v| same_value(builtin, v, &value)))
        {
            return Err("XML value is outside its XSD enumeration");
        }
        // The length facets first: they are cheap, and a pattern is only run on text they allow
        // (review 2026-12-23 §H2).
        let length = value.chars().count();
        if !facets.fits(length) {
            return Err("XML value is outside its XSD length restriction");
        }
        if !facets.matches(&value) {
            return Err("XML value does not match its XSD pattern");
        }
        if out_of_bounds(builtin, &value, facets).next().is_some() {
            return Err("XML value is outside its XSD ordered range");
        }
        if facets.fraction_digits.is_some() || facets.total_digits.is_some() {
            let (total, fraction) = digits(&value);
            if facets.fraction_digits.is_some_and(|max| fraction > max)
                || facets.total_digits.is_some_and(|max| total > max)
            {
                return Err("XML number is outside its XSD restriction");
            }
        }
        Ok(())
    }
}

struct XsdDiagnostic<'schema, 'a, 'input> {
    schema: &'schema Schema,
    children: &'schema [Node<'a, 'input>],
    path: &'schema str,
    depth: usize,
    issues: &'schema mut Issues,
}

impl XsdDiagnostic<'_, '_, '_> {
    fn missing(&mut self, particle: &Particle, index: usize) {
        let mut names = Vec::new();
        first_names(particle, &mut names, 0);
        let expected = names
            .into_iter()
            .take(5)
            .map(|name| {
                let local = if name == "*" {
                    "any element"
                } else {
                    name.split_once('}').map_or(name, |(_, local)| local)
                };
                format!("<{local}>")
            })
            .collect::<Vec<_>>()
            .join(" or ");
        let expected = if expected.is_empty() {
            "content"
        } else {
            &expected
        };
        let found = self.children.get(index).map_or_else(
            || "the end of the element".into(),
            |child| format!("<{}>", child.tag_name().name()),
        );
        self.issues.push(
            self.path,
            "content",
            format!("expected {expected}, found {found}"),
            Issues::LIMIT,
        );
    }

    fn particle(&mut self, particle: &Particle, mut index: usize) -> Option<usize> {
        let (min, max) = occurrence(particle).ok()?;
        let mut count = 0;
        while count < max {
            if self.issues.items.len() >= Issues::LIMIT {
                return Some(self.children.len());
            }
            if count >= min && !can_start(particle, self.children.get(index).copied()) {
                break;
            }
            let Some(after) = self.once(particle, index) else {
                break;
            };
            if after == index {
                return Some(index);
            }
            index = after;
            count += 1;
        }
        if count < min {
            if self.issues.items.len() < Issues::LIMIT {
                self.missing(particle, index);
            }
            None
        } else {
            Some(index)
        }
    }

    fn once(&mut self, particle: &Particle, mut index: usize) -> Option<usize> {
        let candidate = self.children.get(index).copied();
        match particle.kind.as_str() {
            "element" => {
                let decl = particle.decl.as_ref()?;
                let child = candidate.filter(|child| matches_name(*child, &decl.qname))?;
                let path = format!("{}/{}", self.path, child.tag_name().name());
                self.schema
                    .explain_element(child, decl, &path, self.depth + 1, self.issues);
                Some(index + 1)
            }
            "any" => candidate.map(|_| index + 1),
            "sequence" => {
                for item in &particle.items {
                    index = self.particle(item, index)?;
                }
                Some(index)
            }
            "choice" => {
                for item in &particle.items {
                    if can_start(item, candidate)
                        && let Some(next) = self.particle(item, index)
                    {
                        return Some(next);
                    }
                }
                particle.items.iter().any(emptiable).then_some(index)
            }
            "all" => {
                let mut seen = HashSet::new();
                while let Some(node) = self.children.get(index).copied() {
                    let Some((id, item)) = particle
                        .items
                        .iter()
                        .enumerate()
                        .rev()
                        .find(|(_, item)| item.kind != "any" && can_start(item, Some(node)))
                    else {
                        break;
                    };
                    if !seen.insert(id) {
                        break;
                    }
                    let Some(next) = self.particle(item, index) else {
                        break;
                    };
                    if next == index {
                        break;
                    }
                    index = next;
                }
                if let Some((_, item)) = particle
                    .items
                    .iter()
                    .enumerate()
                    .find(|(id, item)| !emptiable(item) && !seen.contains(id))
                {
                    self.missing(item, index);
                    None
                } else {
                    Some(index)
                }
            }
            _ => None,
        }
    }
}

/// Whether no element at all satisfies the particle: a required sequence of optional elements accepts
/// an empty parent, and refusing one refused a valid document (review 2026-12-23).
fn emptiable(particle: &Particle) -> bool {
    particle.min == 0
        || match particle.kind.as_str() {
            "sequence" | "all" => particle.items.iter().all(emptiable),
            "choice" => particle.items.iter().any(emptiable),
            _ => false,
        }
}

fn first_names<'a>(particle: &'a Particle, names: &mut Vec<&'a str>, depth: usize) {
    if depth > 32 || names.len() >= 5 {
        return;
    }
    match particle.kind.as_str() {
        "element" => names.extend(
            particle
                .decl
                .as_ref()
                .map(|declaration| declaration.qname.as_str()),
        ),
        "any" => names.push("*"),
        _ => {
            for item in &particle.items {
                first_names(item, names, depth + 1);
                if particle.kind == "sequence" && !emptiable(item) {
                    break;
                }
            }
        }
    }
}

fn short_value(value: &str) -> String {
    if value.encode_utf16().count() > 64 {
        let mut count = 0;
        let mut result: String = value
            .chars()
            .take_while(|c| {
                count += c.len_utf16();
                count <= 61
            })
            .collect();
        result.push('…');
        result
    } else {
        value.into()
    }
}

fn normalized<'a>(raw: &'a str, builtin: &str, facets: &Facets) -> Cow<'a, str> {
    white_space(
        raw,
        facets.white_space.unwrap_or(match builtin {
            "string" => Whitespace::Preserve,
            "normalizedString" => Whitespace::Replace,
            _ => Whitespace::Collapse,
        }),
    )
}

fn explain_atomic(raw: &str, builtin: &str, facets: &Facets, path: &str, issues: &mut Issues) {
    let value = normalized(raw, builtin, facets);
    if !builtin_accepts(builtin, &value) {
        let value_text = short_value(&value);
        let article = if matches!(builtin, "base64Binary" | "hexBinary") {
            ""
        } else {
            "an "
        };
        let mut message = format!("is not {article}xs:{builtin}");
        if let Some((lo, hi)) = integer_range(builtin)
            && let Ok(n) = value.parse::<i128>()
        {
            if lo.is_some_and(|v| n < v) {
                message = format!("is below the range of xs:{builtin}");
            }
            if hi.is_some_and(|v| n > v) {
                message = format!("is above the range of xs:{builtin}");
            }
        }
        issues.push_quoting(path, "type", &value_text, &message, Issues::LIMIT);
        return;
    }
    if let Some(values) = &facets.enumeration
        && !values
            .iter()
            .any(|entry| same_value(builtin, entry, &value))
    {
        let options = values
            .iter()
            .take(8)
            .map(String::as_str)
            .collect::<Vec<_>>()
            .join(", ");
        issues.push_quoting(
            path,
            "enumeration",
            &short_value(&value),
            &format!("is not one of {options}"),
            Issues::LIMIT,
        );
    }
    if !facets.matches(&value) {
        issues.push_quoting(
            path,
            "pattern",
            &short_value(&value),
            "does not match the declared pattern",
            Issues::LIMIT,
        );
    }
    let mut add = |name, message| issues.push(path, name, message, Issues::LIMIT);
    let length = value.chars().count();
    for (bound, rule, message) in [
        (
            facets.length.filter(|n| length != *n),
            "length",
            "must be exactly",
        ),
        (
            facets.min_length.filter(|n| length < *n),
            "minLength",
            "shorter than",
        ),
        (
            facets.max_length.filter(|n| length > *n),
            "maxLength",
            "longer than",
        ),
    ] {
        if let Some(bound) = bound {
            add(rule, format!("{message} {bound} characters"));
        }
    }
    for (bound, rule, message) in out_of_bounds(builtin, &value, facets) {
        add(rule, format!("{message} {bound}"));
    }
    let (total, fraction) = digits(&value);
    if let Some(max) = facets.fraction_digits.filter(|max| fraction > *max) {
        add(
            "fractionDigits",
            format!("more than {max} fractional digits"),
        );
    }
    if let Some(max) = facets.total_digits.filter(|max| total > *max) {
        add("totalDigits", format!("more than {max} digits"));
    }
}

/// The most attributes one element may carry. Reading an element compares each of its attributes with every other
/// one, so 40,000 in half a megabyte took a second of CPU. All of them together are limited to four for each element
/// the document may have, because the tree holds every one.
pub(crate) const MAX_ATTRIBUTES: usize = 1_000;

fn check_xml_structure(bytes: &[u8], max_depth: usize, max_elements: usize) -> Result<()> {
    let mut reader = Reader::from_reader(bytes);
    reader.config_mut().expand_empty_elements = true;
    reader.config_mut().check_comments = true;
    let mut elements = 0;
    let mut attributes = 0;
    let mut depth = 0usize;
    loop {
        let initial = reader.buffer_position() == 0;
        match reader.read_event().map_err(|_| "malformed XML")? {
            Event::Start(start) => {
                if elements == max_elements || depth == max_depth {
                    return Err("XML structure exceeds configured limits");
                }
                let own = start
                    .attributes()
                    .with_checks(false)
                    .take(MAX_ATTRIBUTES + 1)
                    .count();
                attributes += own;
                if own > MAX_ATTRIBUTES || attributes > max_elements.saturating_mul(4) {
                    return Err("too many XML attributes");
                }
                elements += 1;
                depth += 1;
            }
            Event::End(_) => depth = depth.checked_sub(1).ok_or("unmatched XML end")?,
            Event::Text(text)
                if valid_xml_characters(text.as_bytes(), true) && !text.contains("]]>") => {}
            Event::CData(text) if depth != 0 && valid_xml_characters(text.as_bytes(), true) => {}
            Event::GeneralRef(reference) if depth != 0 && xml_reference(&reference).is_some() => {}
            Event::Comment(comment) if valid_xml_characters(comment.as_bytes(), true) => {}
            Event::Decl(decl)
                if initial
                    && decl.len() <= 250
                    && decl.version().is_ok_and(|value| value.as_ref() == "1.0")
                    && decl.encoding().is_none_or(|value| {
                        value.is_ok_and(|encoding| encoding.eq_ignore_ascii_case("utf-8"))
                    }) => {}
            Event::Eof if depth == 0 && elements != 0 => return Ok(()),
            _ => return Err("unsupported XML markup"),
        }
    }
}

fn occurrence(particle: &Particle) -> Result<(usize, usize)> {
    let count = |value: &serde_json::Value| value.as_u64().and_then(|n| usize::try_from(n).ok());
    let min = count(&particle.min).ok_or("invalid XSD minimum occurrences")?;
    let max = if particle.max == -1 {
        usize::MAX
    } else {
        count(&particle.max).ok_or("invalid XSD maximum occurrences")?
    };
    Ok((min, max))
}

fn matches_name(node: Node<'_, '_>, expected: &str) -> bool {
    let name = node.tag_name();
    matches_parts(name.namespace(), name.name(), expected)
}

fn matches_parts(namespace: Option<&str>, local: &str, expected: &str) -> bool {
    if let Some((ns, name)) = expected
        .strip_prefix('{')
        .and_then(|qname| qname.split_once('}'))
    {
        namespace == Some(ns) && name == local
    } else {
        namespace.is_none() && expected == local
    }
}

// Follows the particle as the artifact nests it, and the artifact's reader bounds that nesting. A
// ceiling of its own here made a deeper model refuse the documents it describes (review 2026-12-23).
fn can_start(particle: &Particle, next: Option<Node<'_, '_>>) -> bool {
    let Some(node) = next else {
        return particle.min == 0;
    };
    match particle.kind.as_str() {
        "element" => particle
            .decl
            .as_ref()
            .is_some_and(|decl| matches_name(node, &decl.qname)),
        "any" => true,
        "sequence" => {
            for item in &particle.items {
                if can_start(item, next) {
                    return true;
                }
                if !emptiable(item) {
                    return false;
                }
            }
            false
        }
        _ => particle.items.iter().any(|item| can_start(item, next)),
    }
}

fn text<'a, 'input>(node: Node<'a, 'input>) -> Cow<'a, str> {
    let mut text = node
        .children()
        .filter(Node::is_text)
        .filter_map(|child| child.text());
    let Some(first) = text.next() else {
        return Cow::Borrowed("");
    };
    if let Some(second) = text.next() {
        let mut value = first.to_owned();
        value.push_str(second);
        for part in text {
            value.push_str(part);
        }
        Cow::Owned(value)
    } else {
        Cow::Borrowed(first)
    }
}

// XML whitespace is exactly space, tab, carriage return and line feed. `char::is_whitespace` also
// accepts Unicode spaces, which XSD does not treat as whitespace.
pub(crate) fn xml_trim(value: &str) -> &str {
    value.trim_matches([' ', '\t', '\r', '\n'])
}

/// The items of a list. A no-break space is part of an item, not a break between two.
fn words(value: &str) -> impl Iterator<Item = &str> {
    xml_trim(value)
        .split([' ', '\n', '\r', '\t'])
        .filter(|word| !word.is_empty())
}

/// Equal item by item. Text that keeps its spaces has an empty item between two of them, so it has to
/// have the same ones.
fn same_words(builtin: &str, a: &str, b: &str) -> bool {
    a == b
        || (a.split(' ').count() == b.split(' ').count()
            && a.split(' ')
                .zip(b.split(' '))
                .all(|(a, b)| same_value(builtin, a, b)))
}

fn white_space(value: &str, mode: Whitespace) -> Cow<'_, str> {
    match mode {
        Whitespace::Preserve => Cow::Borrowed(value),
        Whitespace::Replace => Cow::Owned(value.replace(['\n', '\r', '\t'], " ")),
        Whitespace::Collapse => Cow::Owned(words(value).collect::<Vec<_>>().join(" ")),
    }
}

fn integer_range(builtin: &str) -> Option<(Option<i128>, Option<i128>)> {
    let range = |min, max| Some((Some(min), Some(max)));
    match builtin {
        "integer" => Some((None, None)),
        "nonPositiveInteger" => Some((None, Some(0))),
        "negativeInteger" => Some((None, Some(-1))),
        "nonNegativeInteger" => Some((Some(0), None)),
        "positiveInteger" => Some((Some(1), None)),
        "long" => range(i64::MIN.into(), i64::MAX.into()),
        "int" => range(i32::MIN.into(), i32::MAX.into()),
        "short" => range(i16::MIN.into(), i16::MAX.into()),
        "byte" => range(i8::MIN.into(), i8::MAX.into()),
        "unsignedLong" => range(0, u64::MAX.into()),
        "unsignedInt" => range(0, u32::MAX.into()),
        "unsignedShort" => range(0, u16::MAX.into()),
        "unsignedByte" => range(0, u8::MAX.into()),
        _ => None,
    }
}

// XSD spells the infinities `INF` and `-INF`. Mapping them to NaN skipped every min or max facet
// for such a value, so they are parsed as infinities and a NaN fails every present bound.
fn f64_value(value: &str) -> f64 {
    match value {
        "INF" | "+INF" => f64::INFINITY,
        "-INF" => f64::NEG_INFINITY,
        _ => value.parse().unwrap_or(f64::NAN),
    }
}

/// The bounds a value breaks. Compared as values: as doubles, one past the largest bound was the bound
/// itself, and as text a time in another zone or a year of five digits was ordered by its first
/// character (review 2026-12-23, round 4). A value that cannot be ordered, such as `NaN`, breaks each.
fn out_of_bounds<'a>(
    builtin: &'a str,
    value: &'a str,
    facets: &'a Facets,
) -> impl Iterator<Item = (&'a str, &'static str, &'static str)> {
    use Ordering::{Equal, Greater, Less};
    const ABOVE: &[Ordering] = &[Equal, Greater];
    const BELOW: &[Ordering] = &[Equal, Less];
    [
        (&facets.min_inclusive, ABOVE, "minInclusive", "less than"),
        (&facets.max_inclusive, BELOW, "maxInclusive", "greater than"),
        (
            &facets.min_exclusive,
            &ABOVE[1..],
            "minExclusive",
            "not greater than",
        ),
        (
            &facets.max_exclusive,
            &BELOW[1..],
            "maxExclusive",
            "not less than",
        ),
    ]
    .into_iter()
    .filter_map(move |(bound, allowed, rule, message)| {
        let bound = bound.as_deref()?;
        let fits = ordered(builtin, value, bound).is_some_and(|order| allowed.contains(&order));
        (!fits).then_some((bound, rule, message))
    })
}

fn ordered(builtin: &str, a: &str, b: &str) -> Option<Ordering> {
    match builtin {
        "float" | "double" => f64_value(a).partial_cmp(&f64_value(b)),
        "decimal" => Some(decimal_order(a, b)),
        _ if integer_range(builtin).is_some() => Some(decimal_order(a, b)),
        "duration" => Some(duration(a)?.cmp(&duration(b)?)),
        _ if TEMPORAL.contains(&builtin) => Some(moment(builtin, a)?.cmp(&moment(builtin, b)?)),
        "boolean" => Some(matches!(a, "1" | "true").cmp(&matches!(b, "1" | "true"))),
        "hexBinary" => Some(a.to_ascii_lowercase().cmp(&b.to_ascii_lowercase())),
        _ => Some(a.cmp(b)),
    }
}

/// `1.0` is the value `1`. Two durations are only the same when they are written the same, because
/// their order is that of an average month.
fn same_value(builtin: &str, a: &str, b: &str) -> bool {
    a == b || (builtin != "duration" && ordered(builtin, a, b) == Some(Ordering::Equal))
}

/// Sign, whole digits and fraction digits, without the zeros that do not change the value.
fn decimal(value: &str) -> (bool, &str, &str) {
    let digits = value.trim_start_matches(['+', '-']);
    let (whole, fraction) = digits.split_once('.').unwrap_or((digits, ""));
    let (whole, fraction) = (
        whole.trim_start_matches('0'),
        fraction.trim_end_matches('0'),
    );
    let zero = whole.is_empty() && fraction.is_empty();
    (value.starts_with('-') && !zero, whole, fraction)
}

fn decimal_order(a: &str, b: &str) -> Ordering {
    let ((a_minus, a_whole, a_part), (b_minus, b_whole, b_part)) = (decimal(a), decimal(b));
    let size = (a_whole.len(), a_whole, a_part).cmp(&(b_whole.len(), b_whole, b_part));
    match (a_minus, b_minus) {
        (true, true) => size.reverse(),
        (false, false) => size,
        (true, false) => Ordering::Less,
        (false, true) => Ordering::Greater,
    }
}

/// What `totalDigits` and `fractionDigits` count: those of the value and not of its spelling, so
/// `1.50` has one digit after the point and `0.05` one digit in all.
fn digits(value: &str) -> (usize, usize) {
    let (_, whole, fraction) = decimal(value);
    let total = if whole.is_empty() {
        fraction.trim_start_matches('0').len()
    } else {
        whole.len() + fraction.len()
    };
    (total, fraction.len())
}

const TEMPORAL: [&str; 8] = [
    "date",
    "time",
    "dateTime",
    "gYear",
    "gYearMonth",
    "gMonth",
    "gMonthDay",
    "gDay",
];

/// The instant a date or time type names, in nanoseconds, or `None` where there is no such day or hour.
/// The text has the type's form already. Without a zone it is read as UTC, and a part the type leaves out
/// is that of 1 January 2000, a leap year, so that `--02-29` is a day.
fn moment(builtin: &str, value: &str) -> Option<i128> {
    let zone = value.len().checked_sub(6).and_then(|at| {
        let zone = value.get(at..)?.as_bytes();
        (matches!(zone[0], b'+' | b'-') && zone[3] == b':').then_some(at)
    });
    let (value, offset) = match (value.strip_suffix('Z'), zone) {
        (Some(value), _) => (value, 0),
        (None, Some(at)) => {
            let hours: i64 = value[at + 1..at + 3].parse().ok()?;
            let minutes: i64 = value[at + 4..].parse().ok()?;
            let offset = hours * 60 + minutes;
            if minutes > 59 || offset > 14 * 60 {
                return None;
            }
            let ahead = value.as_bytes()[at] == b'+';
            (&value[..at], if ahead { offset } else { -offset })
        }
        _ => (value, 0),
    };
    let (date, clock) = match builtin {
        "time" => ("", value),
        "dateTime" => value.split_once('T')?,
        _ => (value, "00:00:00"),
    };
    let last =
        |text: &'_ str| -> Option<i64> { text.get(text.len().checked_sub(2)?..)?.parse().ok() };
    // Checked, because a bound comes from the definition and nothing has looked at its form.
    let without = |cut: usize| date.get(..date.len().checked_sub(cut)?);
    let (year, month, day) = match builtin {
        "date" | "dateTime" => (without(6)?, last(without(3)?)?, last(date)?),
        "gYear" => (date, 1, 1),
        "gYearMonth" => (without(3)?, last(date)?, 1),
        "gMonth" => ("2000", last(date)?, 1),
        "gMonthDay" => ("2000", last(without(3)?)?, last(date)?),
        "gDay" => ("2000", 1, last(date)?),
        _ => ("2000", 1, 1),
    };
    // A bound of the implementation, which XSD allows: longer years would not fit the arithmetic.
    let year: i64 = year
        .parse()
        .ok()
        .filter(|year: &i64| year.abs() < 1_000_000_000)?;
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let longest = match month {
        2 => 28 + i64::from(leap),
        4 | 6 | 9 | 11 => 30,
        1..=12 => 31,
        _ => return None,
    };
    if !(1..=longest).contains(&day) {
        return None;
    }
    let hour: i64 = clock.get(..2)?.parse().ok()?;
    let minute: i64 = clock.get(3..5)?.parse().ok()?;
    let second: i64 = clock.get(6..8)?.parse().ok()?;
    let fraction = clock.get(9..).unwrap_or_default();
    let midnight = minute == 0 && second == 0 && fraction.bytes().all(|b| b == b'0');
    if hour > 24 || (hour == 24 && !midnight) || minute > 59 || second > 60 {
        return None;
    }
    // Days since 1 March of the year 0, whose leap day is then the last of its year.
    let (from_march, years) = ((month + 9) % 12, year - i64::from(month < 3));
    let days = years * 365 + years.div_euclid(4) - years.div_euclid(100)
        + years.div_euclid(400)
        + (from_march * 306 + 5) / 10
        + day;
    let seconds = ((days * 24 + hour) * 60 + minute - offset) * 60 + second;
    let nanos: i128 = format!("{fraction:0<9.9}").parse().ok()?;
    Some(i128::from(seconds) * 1_000_000_000 + nanos)
}

/// A duration in nanoseconds, with a month taken as the average one. Compared as text, ten days were
/// shorter than nine.
fn duration(value: &str) -> Option<i128> {
    let (mut total, mut clock, mut number) = (0_i128, false, String::new());
    for c in value.chars() {
        let seconds = match c {
            '-' | 'P' => continue,
            'T' => {
                clock = true;
                continue;
            }
            '0'..='9' | '.' => {
                number.push(c);
                continue;
            }
            'Y' => 31_556_952,
            'M' if clock => 60,
            'M' => 2_629_746,
            'W' => 604_800,
            'D' => 86_400,
            'H' => 3_600,
            _ => 1,
        };
        let (whole, fraction) = number.split_once('.').unwrap_or((&number, ""));
        let whole: i128 = whole.parse().ok()?;
        let nanos: i128 = format!("{fraction:0<9.9}").parse().ok()?;
        let part = whole.checked_mul(seconds)?.checked_mul(1_000_000_000)?;
        total = total.checked_add(part)?.checked_add(nanos)?;
        number.clear();
    }
    Some(if value.starts_with('-') {
        -total
    } else {
        total
    })
}

/// `NameStartChar` and `NameChar` of XML 1.0: a name may be written in any script, not only in ASCII.
fn name_start(c: char) -> bool {
    matches!(c, ':' | '_' | 'A'..='Z' | 'a'..='z' | '\u{c0}'..='\u{d6}' | '\u{d8}'..='\u{f6}'
        | '\u{f8}'..='\u{2ff}' | '\u{370}'..='\u{37d}' | '\u{37f}'..='\u{1fff}'
        | '\u{200c}'..='\u{200d}' | '\u{2070}'..='\u{218f}' | '\u{2c00}'..='\u{2fef}'
        | '\u{3001}'..='\u{d7ff}' | '\u{f900}'..='\u{fdcf}' | '\u{fdf0}'..='\u{fffd}'
        | '\u{10000}'..='\u{effff}')
}

fn name_char(c: char) -> bool {
    name_start(c)
        || matches!(c, '-' | '.' | '0'..='9' | '\u{b7}' | '\u{300}'..='\u{36f}'
            | '\u{203f}'..='\u{2040}')
}

fn builtin_accepts(builtin: &str, value: &str) -> bool {
    if let Some((min, max)) = integer_range(builtin) {
        let digits = value.strip_prefix(['+', '-']).unwrap_or(value);
        if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
        return match value.parse::<i128>() {
            Ok(n) => min.is_none_or(|bound| n >= bound) && max.is_none_or(|bound| n <= bound),
            Err(_) if value.starts_with('-') => min.is_none(),
            Err(_) => max.is_none(),
        };
    }
    static PATTERNS: LazyLock<HashMap<&'static str, Regex>> = LazyLock::new(|| {
        [
            ("decimal", r"^[+-]?(\d+(\.\d*)?|\.\d+)$"),
            (
                "float",
                r"^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$|^[+-]?INF$|^NaN$",
            ),
            ("date", r"^-?\d{4,}-\d{2}-\d{2}(Z|[+-]\d{2}:\d{2})?$"),
            ("time", r"^\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})?$"),
            (
                "dateTime",
                r"^-?\d{4,}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})?$",
            ),
            (
                "duration",
                r"^-?P(?!$)(\d+Y)?(\d+M)?(\d+W)?(\d+D)?(T(?!$)(\d+H)?(\d+M)?(\d+(\.\d+)?S)?)?$",
            ),
            ("gYear", r"^-?\d{4,}(Z|[+-]\d{2}:\d{2})?$"),
            ("gYearMonth", r"^-?\d{4,}-\d{2}(Z|[+-]\d{2}:\d{2})?$"),
            ("gMonth", r"^--\d{2}(Z|[+-]\d{2}:\d{2})?$"),
            ("gMonthDay", r"^--\d{2}-\d{2}(Z|[+-]\d{2}:\d{2})?$"),
            ("gDay", r"^---\d{2}(Z|[+-]\d{2}:\d{2})?$"),
            ("base64Binary", r"^[A-Za-z0-9+/ \t\r\n]*={0,2}$"),
            ("hexBinary", r"^([0-9a-fA-F]{2})*$"),
            ("language", r"^[a-zA-Z]{1,8}(-[a-zA-Z0-9]{1,8})*$"),
        ]
        .into_iter()
        .map(|(name, pattern)| (name, Regex::new(pattern).expect("fixed XSD pattern")))
        .collect()
    });
    let lookup = match builtin {
        "boolean" => return matches!(value, "true" | "false" | "1" | "0"),
        "anyURI" => return !value.contains(' '),
        "double" => "float",
        "Name" | "QName" => {
            return value.starts_with(name_start) && value.chars().all(name_char);
        }
        "NCName" | "ID" | "IDREF" | "ENTITY" => {
            return value.starts_with(name_start)
                && value.chars().all(|c| c != ':' && name_char(c));
        }
        "NMTOKEN" => return !value.is_empty() && value.chars().all(name_char),
        "base64Binary"
            if !value
                .chars()
                .filter(|c| !matches!(c, ' ' | '\t' | '\r' | '\n'))
                .count()
                .is_multiple_of(4) =>
        {
            return false;
        }
        _ => builtin,
    };
    PATTERNS
        .get(lookup)
        .is_none_or(|pattern| pattern.find(value).is_some())
        // The form alone lets the 31st of February and 25 o'clock through.
        && (!TEMPORAL.contains(&builtin) || moment(builtin, value).is_some())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn xsd_infinities_parse_as_infinities_so_their_bounds_apply() {
        assert_eq!(f64_value("INF"), f64::INFINITY);
        assert_eq!(f64_value("-INF"), f64::NEG_INFINITY);
        assert!(f64_value("NaN").is_nan());
    }

    fn simple_schema(types: serde_json::Value, type_ref: &str, fixed: Option<&str>) -> Schema {
        let element = serde_json::json!({"qname": "v", "typeRef": type_ref, "fixed": fixed});
        Schema::new(
            Arc::new(serde_json::from_value(types).unwrap()),
            serde_json::from_value(element).unwrap(),
            SoapVersion::V11,
        )
        .unwrap()
    }

    #[test]
    fn a_no_break_space_is_part_of_a_list_item() {
        assert_eq!(
            words(" a\u{a0}b\tc ").collect::<Vec<_>>(),
            ["a\u{a0}b", "c"]
        );
        assert!(!builtin_accepts("NMTOKEN", "a\u{a0}b"));
        assert!(!builtin_accepts("base64Binary", "QUJD\u{a0}"));
        assert!(builtin_accepts("base64Binary", "QUJD QUJD"));
    }

    #[test]
    fn names_may_be_written_in_any_script() {
        for builtin in ["Name", "NCName", "NMTOKEN", "ID"] {
            assert!(builtin_accepts(builtin, "caf\u{e9}-1"), "{builtin}");
            assert!(!builtin_accepts(builtin, "a b"), "{builtin}");
            assert!(!builtin_accepts(builtin, ""), "{builtin}");
        }
        assert!(!builtin_accepts("NCName", "a:b"));
        assert!(!builtin_accepts("Name", "1a"));
        assert!(builtin_accepts("double", "+INF"));
    }

    #[test]
    fn a_fixed_value_is_compared_as_its_type_reads_it() {
        let check = |type_ref: &str, fixed: &str, raw: &str| {
            let schema = simple_schema(
                serde_json::json!({}),
                &format!("{XSD}{type_ref}"),
                Some(fixed),
            );
            let xml = format!("<v>{raw}</v>");
            let document = Document::parse(&xml).unwrap();
            schema
                .element(document.root_element(), &schema.element, 64)
                .is_ok()
        };
        assert!(check("string", "x", "x"));
        assert!(!check("string", "x", " x "));
        assert!(check("token", "x", " x "));
        assert!(check("decimal", "1", " 1.0 "));
        assert!(
            check("int", "1", ""),
            "an empty element stands for the fixed value"
        );
        assert!(!check("int", "1", "2"));
    }

    #[test]
    fn a_union_facet_sees_the_spaces_its_string_member_keeps() {
        let types = |facets: serde_json::Value| {
            serde_json::json!({"u": {"kind": "simple", "variety": "union",
                "memberRefs": [format!("{XSD}int"), format!("{XSD}string")], "facets": facets}})
        };
        let schema = simple_schema(
            types(serde_json::json!({"enumeration": ["a b", "1"]})),
            "u",
            None,
        );
        assert!(schema.value("a b", "u", 64).is_ok());
        assert!(schema.value("a  b", "u", 64).is_err());
        assert!(schema.value(" 1 ", "u", 64).is_ok());
    }

    #[test]
    fn xml_whitespace_is_space_tab_carriage_return_and_line_feed_only() {
        assert_eq!(xml_trim(" \t\r\n x \n"), "x");
        assert_eq!(xml_trim("\u{a0}x\u{2003}"), "\u{a0}x\u{2003}");
        assert_eq!(xml_trim("\u{feff}x"), "\u{feff}x");
        assert_eq!(
            white_space("\u{a0}a\tb\u{a0}", Whitespace::Collapse),
            "\u{a0}a b\u{a0}"
        );
    }
}

#[cfg(test)]
mod restriction_tests {
    use super::*;
    use crate::validation::{Validation, Xsd};
    use serde_json::{Value, json};

    fn soap(particle: Value, types: Value) -> Validation {
        let mut all = types;
        all["root"] = json!({"kind": "complex", "particle": particle});
        let xsd: Xsd = serde_json::from_value(json!({
            "types": all, "elements": {"Order": {"qname": "Order", "typeRef": "root"}}
        }))
        .unwrap();
        Validation::soap(&xsd, "Order", SoapVersion::V11, 64, 1000).unwrap()
    }

    fn envelope(body: &str) -> Vec<u8> {
        format!(
            "<s:Envelope xmlns:s=\"{}\"><s:Body><Order>{body}</Order></s:Body></s:Envelope>",
            crate::validation::SOAP11
        )
        .into_bytes()
    }

    fn element(name: &str, type_ref: &str) -> Value {
        json!({"kind": "element", "min": 1, "max": 1, "decl": {"qname": name, "typeRef": type_ref}})
    }

    /// Review 2026-12-23 §H2: 26 characters took 1.06 s, and each further one doubled it.
    #[test]
    fn a_nested_quantifier_in_a_pattern_facet_costs_no_time() {
        let rule = soap(
            json!({"kind": "sequence", "min": 1, "max": 1, "items": [element("Code", "code")]}),
            json!({"code": {
                "kind": "simple", "builtin": "string", "variety": "atomic",
                "facets": {"patterns": ["^(?:([a-z]+)+X)$"], "maxLength": 3000}
            }}),
        );
        let started = std::time::Instant::now();
        assert!(rule.check(&envelope("<Code>abcX</Code>"), true).is_ok());
        for length in [40, 2999, 100_000] {
            let body = envelope(&format!("<Code>{}</Code>", "a".repeat(length)));
            assert!(rule.check(&body, true).is_err());
        }
        assert!(started.elapsed() < std::time::Duration::from_secs(1));
    }

    #[test]
    fn an_optional_group_starts_after_a_part_that_may_be_empty() {
        let string = "{http://www.w3.org/2001/XMLSchema}string";
        let mut a = element("a", string);
        a["min"] = json!(0);
        let group = json!({"kind": "sequence", "min": 1, "max": 1, "items": [a]});
        let outer =
            json!({"kind": "sequence", "min": 0, "max": 2, "items": [group, element("b", string)]});
        let rule = soap(
            json!({"kind": "sequence", "min": 1, "max": 1, "items": [outer]}),
            json!({}),
        );
        for body in ["", "<b/>", "<a/><b/>", "<b/><b/>"] {
            assert!(rule.check(&envelope(body), true).is_ok(), "{body}");
        }
        assert!(rule.check(&envelope("<a/>"), true).is_err());
    }

    /// Review 2026-12-23, round 6: a list and a union keep the facets a restriction adds, and the
    /// patterns of the base are still asked.
    #[test]
    fn a_restriction_of_any_simple_type_restricts() {
        let xsd = "{http://www.w3.org/2001/XMLSchema}";
        let int = format!("{xsd}int");
        let boolean = format!("{xsd}boolean");
        let cases = [
            (
                json!({"builtin": "string", "variety": "list", "itemRef": int, "facets": {"maxLength": 2}}),
                vec!["", "1", " 100 200 "],
                vec!["1 2 3", "x"],
            ),
            (
                json!({"builtin": "string", "variety": "list", "itemRef": int, "facets": {"enumeration": ["1 2"]}}),
                vec!["1  02"],
                vec!["2 1", "1"],
            ),
            (
                json!({"builtin": "string", "variety": "union", "memberRefs": [int, boolean], "facets": {"enumeration": ["1", "true"]}}),
                vec!["1", "01", "true"],
                vec!["2", "false", "abc"],
            ),
            (
                json!({"builtin": "string", "variety": "atomic", "facets": {
                    "patterns": ["^(?:.{1,3})$"], "basePatterns": [["^(?:[A-Z]+)$", "^(?:[0-9]+)$"]]}}),
                vec!["ABC", "12"],
                vec!["abc", "ABCD"],
            ),
            (
                json!({"builtin": "boolean", "variety": "atomic", "facets": {"enumeration": ["true"]}}),
                vec!["1", "true"],
                vec!["0"],
            ),
            (
                json!({"builtin": "hexBinary", "variety": "atomic", "facets": {"enumeration": ["abcd"]}}),
                vec!["ABCD"],
                vec!["ABCE"],
            ),
        ];
        for (mut kind, good, bad) in cases {
            kind["kind"] = json!("simple");
            let rule = soap(
                json!({"kind": "sequence", "min": 1, "max": 1, "items": [element("Code", "code")]}),
                json!({"code": kind}),
            );
            for value in good {
                let body = envelope(&format!("<Code>{value}</Code>"));
                assert!(rule.check(&body, true).is_ok(), "{value} {kind}");
            }
            for value in bad {
                let body = envelope(&format!("<Code>{value}</Code>"));
                assert!(rule.check(&body, true).is_err(), "{value} {kind}");
                let issues = rule.issues(&body, "invalid");
                assert!(!issues.items.is_empty(), "{value} {kind}");
                assert!(!issues.logged_detail().contains(&format!("\"{value}\"")));
            }
        }
    }

    #[test]
    fn a_model_nested_past_thirty_two_levels_accepts_its_documents() {
        let string = "{http://www.w3.org/2001/XMLSchema}string";
        let mut particle = element("Code", string);
        for level in 0..40 {
            let kind = if level % 2 == 0 { "choice" } else { "sequence" };
            particle = json!({"kind": kind, "min": 0, "max": 1, "items": [particle]});
        }
        let rule = soap(particle, json!({}));
        assert!(rule.check(&envelope("<Code>a</Code>"), true).is_ok());
        assert!(rule.check(&envelope("<Other/>"), true).is_err());
    }

    #[test]
    fn a_required_group_of_optional_elements_accepts_an_empty_parent() {
        let string = "{http://www.w3.org/2001/XMLSchema}string";
        let mut optional = element("a", string);
        optional["min"] = json!(0);
        for kind in ["sequence", "all", "choice"] {
            let group = json!({"kind": kind, "min": 1, "max": 1, "items": [optional]});
            let nested = json!({"kind": "choice", "min": 2, "max": 2, "items": [group]});
            for particle in [group, nested] {
                let rule = soap(particle, json!({}));
                assert!(rule.check(&envelope(""), true).is_ok(), "{kind}");
                assert!(rule.check(&envelope("<a>x</a>"), true).is_ok(), "{kind}");
                assert!(rule.check(&envelope("<b/>"), true).is_err(), "{kind}");
            }
        }
        let required = json!({"kind": "sequence", "min": 1, "max": 1, "items": [
            {"kind": "choice", "min": 1, "max": 1, "items": [element("a", string)]}
        ]});
        assert!(
            soap(required, json!({}))
                .check(&envelope(""), true)
                .is_err()
        );
    }

    /// Review 2026-12-23, round 4.
    #[test]
    fn text_beside_the_payload_and_a_wrong_qualified_attribute_are_refused() {
        let rule = soap(
            json!({"kind": "sequence", "min": 1, "max": 1, "items": [element("Code", "code")]}),
            json!({"code": {"kind": "complex", "attributes": [
                {"qname": "{urn:x}a", "typeRef": "{http://www.w3.org/2001/XMLSchema}string", "use": "optional", "fixed": "1"}
            ]}}),
        );
        let ok = envelope("<Code xmlns:x=\"urn:x\" x:a=\"1\"/>");
        assert!(rule.check(&ok, true).is_ok());
        let text = String::from_utf8(ok).unwrap();
        for wrong in [
            text.replace("x:a=\"1\"", "x:a=\"2\""),
            text.replace("<s:Body>", "<s:Body>junk"),
            text.replace("<s:Body>", "junk<s:Body>"),
        ] {
            assert!(rule.check(wrong.as_bytes(), true).is_err(), "{wrong}");
        }
        assert!(
            rule.check(text.replace("<s:Body>", "\n<s:Body>\n").as_bytes(), true)
                .is_ok()
        );
    }

    /// Types that each hold two elements of the next type: 2^30 elements if the fast path wrote them out.
    #[test]
    fn types_that_double_are_not_written_out() {
        let mut types = serde_json::Map::new();
        for level in 0..30 {
            let next = if level == 29 {
                "{http://www.w3.org/2001/XMLSchema}string".to_owned()
            } else {
                format!("t{}", level + 1)
            };
            let mut items = [element("a", &next), element("b", &next)];
            for item in &mut items {
                item["min"] = json!(0);
            }
            types.insert(
                format!("t{level}"),
                json!({"kind": "complex", "particle": {"kind": "sequence", "min": 1, "max": 1, "items": items}}),
            );
        }
        let started = std::time::Instant::now();
        let rule = soap(
            json!({"kind": "sequence", "min": 1, "max": 1, "items": [element("Top", "t0")]}),
            Value::Object(types),
        );
        assert!(
            rule.check(&envelope("<Top><a><b/></a></Top>"), true)
                .is_ok()
        );
        assert!(rule.check(&envelope("<Top><b/><a/></Top>"), true).is_err());
        assert!(started.elapsed() < std::time::Duration::from_secs(1));
    }
}

#[cfg(test)]
mod builtin_lexical_tests {
    //! The built-in lexical forms the gateway checks an element's text against. These are the runtime half of
    //! `builtinError` in `test/xsd.test.ts`.
    use super::*;

    #[test]
    fn built_in_lexical_forms_accept_their_spellings_and_refuse_the_rest() {
        assert!(builtin_accepts("int", "42"));
        assert!(!builtin_accepts("int", "2147483648"));
        assert!(builtin_accepts("boolean", "1"));
        assert!(!builtin_accepts("boolean", "yes"));
        assert!(builtin_accepts("decimal", "1.5"));
        assert!(!builtin_accepts("decimal", "1e5"));
        assert!(builtin_accepts("double", "1e5"));
        assert!(builtin_accepts("dateTime", "2026-09-01T10:00:00Z"));
        assert!(builtin_accepts("date", "2026-09-01"));
        assert!(builtin_accepts("duration", "P1Y2M"));
        assert!(builtin_accepts("hexBinary", "abcd"));
        assert!(!builtin_accepts("hexBinary", "abc"));
        assert!(!builtin_accepts("unsignedByte", "-1"));
    }

    /// Review 2026-12-23, round 4.
    #[test]
    fn a_day_or_an_hour_that_does_not_exist_is_refused() {
        for (builtin, value) in [
            ("date", "2028-02-29"),
            ("date", "-0044-03-15+14:00"),
            ("dateTime", "2026-12-31T24:00:00Z"),
            ("dateTime", "2026-12-23T10:00:00.123456789123-05:30"),
            ("time", "23:59:60"),
            ("gYear", "2026Z"),
            ("gYearMonth", "2026-12"),
            ("gMonth", "--12"),
            ("gMonthDay", "--02-29"),
            ("gDay", "---31"),
        ] {
            assert!(builtin_accepts(builtin, value), "{builtin} {value}");
        }
        for (builtin, value) in [
            ("date", "2026-02-29"),
            ("date", "2100-02-29"),
            ("date", "2026-13-01"),
            ("date", "2026-12-00"),
            ("dateTime", "2026-12-23T25:00:00Z"),
            ("dateTime", "2026-12-23T24:00:01Z"),
            ("dateTime", "2026-12-23T10:61:00Z"),
            ("time", "10:00:00+15:00"),
            ("gYearMonth", "2026-00"),
            ("gMonthDay", "--04-31"),
            ("gDay", "---32"),
        ] {
            assert!(!builtin_accepts(builtin, value), "{builtin} {value}");
        }
    }

    #[test]
    fn values_are_ordered_as_values_and_not_as_text_or_doubles() {
        use Ordering::{Equal, Greater, Less};
        for (builtin, a, b, order) in [
            (
                "long",
                "9223372036854775807",
                "9223372036854775806",
                Greater,
            ),
            ("integer", "-10", "-9", Less),
            ("integer", "+007", "7", Equal),
            ("decimal", "0.10000000000000000001", "0.1", Greater),
            ("decimal", "-0.0", "0", Equal),
            ("decimal", "1.50", "1.5", Equal),
            ("double", "1e2", "99", Greater),
            (
                "dateTime",
                "2026-12-23T10:00:00+02:00",
                "2026-12-23T09:00:00Z",
                Less,
            ),
            (
                "dateTime",
                "2026-12-31T24:00:00Z",
                "2027-01-01T00:00:00Z",
                Equal,
            ),
            (
                "dateTime",
                "2026-12-23T10:00:00.25Z",
                "2026-12-23T10:00:00.3Z",
                Less,
            ),
            ("date", "2028-03-01", "2028-02-29", Greater),
            ("date", "10000-01-01", "9999-12-31", Greater),
            ("gYear", "10000", "2026", Greater),
            ("time", "09:00:00", "10:00:00", Less),
            ("duration", "P10D", "P9D", Greater),
            ("duration", "PT0.5S", "PT1S", Less),
        ] {
            assert_eq!(ordered(builtin, a, b), Some(order), "{builtin} {a} {b}");
        }
        assert_eq!(ordered("double", "NaN", "1"), None);
        for builtin in TEMPORAL {
            for bound in ["", "x", "é", "T", "2026", "+aé:00", "-:", "2026-12-23T1"] {
                let _ = ordered(builtin, bound, bound);
            }
        }
        assert!(same_value("decimal", "1.0", "1") && !same_value("string", "1.0", "1"));
        assert!(!same_value("duration", "P1M", "PT2629746S"));
        assert_eq!(
            [digits("1.50"), digits("0.05"), digits("-100"), digits("0")],
            [(2, 1), (1, 2), (3, 0), (0, 0)]
        );
    }
}
