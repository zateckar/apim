use crate::{
    json_schema::compile_pattern,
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
    patterns: Option<Vec<Regex>>,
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
) -> std::result::Result<Option<Vec<Regex>>, D::Error> {
    Option::<Vec<String>>::deserialize(input)?
        .map(|patterns| {
            patterns
                .iter()
                .map(|pattern| compile_pattern(pattern).map_err(D::Error::custom))
                .collect()
        })
        .transpose()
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
        if let Some(fixed) = &declaration.fixed
            && xml_trim(&node_text) != fixed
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
            self.explain_complex(node, kind, path, depth, issues);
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
                    if attr.namespace().is_none() {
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
                            && fixed != attr.value()
                        {
                            issues.push(
                                &attr_path,
                                "fixed",
                                format!("must be exactly \"{fixed}\""),
                                LIMIT,
                            );
                        }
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
                self.explain_value(&text(node), kind, path, depth, issues);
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
                        for word in raw.split_whitespace() {
                            self.explain_value(word, item, path, depth + 1, issues);
                            if issues.items.len() >= LIMIT {
                                break;
                            }
                        }
                    }
                }
                Variety::Union
                    if !kind
                        .member_refs
                        .iter()
                        .any(|member| self.value(raw, member, 65 - depth).is_ok()) =>
                {
                    issues.push(
                        path,
                        "union",
                        format!(
                            "\"{}\" matches none of the union's member types",
                            short_value(raw)
                        ),
                        LIMIT,
                    );
                }
                Variety::Union => {}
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
        if let Some(fixed) = &decl.fixed
            && xml_trim(&text(node)) != fixed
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
            return self.atomic(&text(node), builtin, &Facets::default());
        }
        let kind = &self.types[&decl.type_ref];
        if kind.kind == "simple" {
            if has_children {
                return Err("XSD simple value has children");
            }
            return self.simple(&text(node), &kind.simple, depth);
        }
        self.complex(node, kind, depth)
    }

    fn complex(&self, node: Node<'_, '_>, kind: &XmlType, depth: usize) -> Result<()> {
        for attr in node
            .attributes()
            .filter(|attr| attr.namespace() != Some(XSI))
        {
            let rule = kind
                .attributes
                .iter()
                .find(|rule| matches_parts(attr.namespace(), attr.name(), &rule.qname));
            if let Some(rule) = rule {
                if attr.namespace().is_none()
                    && (rule.usage == AttributeUse::Prohibited
                        || rule.fixed.as_deref().is_some_and(|v| v != attr.value()))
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
            return self.value(&text(node), kind, depth);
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
            if count >= min && !can_start(particle, children.get(index).copied(), 0) {
                break;
            }
            let Some(after) = self.particle_once(particle, children, index, depth)? else {
                break;
            };
            if after == index {
                break;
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
                    if can_start(item, candidate, 0)
                        && let Some(next) = self.particle(item, children, index, depth)?
                    {
                        return Ok(Some(next));
                    }
                }
                Ok(particle
                    .items
                    .iter()
                    .any(|item| item.min == 0)
                    .then_some(index))
            }
            "all" => {
                let mut seen = HashSet::new();
                while let Some(node) = children.get(index).copied() {
                    let Some((id, item)) = particle
                        .items
                        .iter()
                        .enumerate()
                        .rev()
                        .find(|(_, item)| item.kind != "any" && can_start(item, Some(node), 0))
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
                    .all(|(id, item)| item.min == 0 || seen.contains(&id))
                    .then_some(index))
            }
            _ => Err("unrecognized compiled XSD particle"),
        }
    }

    fn value(&self, text: &str, name: &str, depth: usize) -> Result<()> {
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
                    for word in text.split_whitespace() {
                        self.value(word, item, depth - 1)?;
                    }
                }
                Ok(())
            }
            Variety::Union => {
                if kind
                    .member_refs
                    .iter()
                    .any(|member| self.value(text, member, depth - 1).is_ok())
                {
                    Ok(())
                } else {
                    Err("XML value matches no XSD union member")
                }
            }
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
            .is_some_and(|values| !values.iter().any(|v| v == &value))
        {
            return Err("XML value is outside its XSD enumeration");
        }
        if facets
            .patterns
            .as_ref()
            .is_some_and(|patterns| !patterns.iter().any(|p| p.find(&value).is_some()))
        {
            return Err("XML value does not match its XSD pattern");
        }
        let length = value.chars().count();
        if facets.length.is_some_and(|n| length != n)
            || facets.min_length.is_some_and(|n| length < n)
            || facets.max_length.is_some_and(|n| length > n)
        {
            return Err("XML value is outside its XSD length restriction");
        }
        if integer_range(builtin).is_some() || matches!(builtin, "decimal" | "float" | "double") {
            let number = f64_value(&value);
            let bound = |v: &Option<String>, compare: fn(f64, f64) -> bool| {
                v.as_deref()
                    .is_some_and(|v| number.is_nan() || compare(number, f64_value(v)))
            };
            if bound(&facets.min_inclusive, |v, b| v < b)
                || bound(&facets.max_inclusive, |v, b| v > b)
                || bound(&facets.min_exclusive, |v, b| v <= b)
                || bound(&facets.max_exclusive, |v, b| v >= b)
                || facets.fraction_digits.is_some_and(|max| {
                    value
                        .split_once('.')
                        .is_some_and(|(_, digits)| digits.len() > max)
                })
                || facets.total_digits.is_some_and(|max| {
                    value
                        .bytes()
                        .filter(u8::is_ascii_digit)
                        .skip_while(|b| *b == b'0')
                        .count()
                        > max
                })
            {
                return Err("XML number is outside its XSD restriction");
            }
        } else if facets
            .min_inclusive
            .as_deref()
            .is_some_and(|min| value.as_ref() < min)
            || facets
                .max_inclusive
                .as_deref()
                .is_some_and(|max| value.as_ref() > max)
        {
            return Err("XML value is outside its XSD ordered range");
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
            if count >= min && !can_start(particle, self.children.get(index).copied(), 0) {
                break;
            }
            let Some(after) = self.once(particle, index) else {
                break;
            };
            if after == index {
                break;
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
                    if can_start(item, candidate, 0)
                        && let Some(next) = self.particle(item, index)
                    {
                        return Some(next);
                    }
                }
                particle
                    .items
                    .iter()
                    .any(|item| item.min == 0)
                    .then_some(index)
            }
            "all" => {
                let mut seen = HashSet::new();
                while let Some(node) = self.children.get(index).copied() {
                    let Some((id, item)) = particle
                        .items
                        .iter()
                        .enumerate()
                        .rev()
                        .find(|(_, item)| item.kind != "any" && can_start(item, Some(node), 0))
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
                    .find(|(id, item)| item.min != 0 && !seen.contains(id))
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
                if particle.kind == "sequence" && item.min != 0 {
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
    let mut add = |name, message| issues.push(path, name, message, Issues::LIMIT);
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
        add("type", format!("\"{value_text}\" {message}"));
        return;
    }
    if let Some(values) = &facets.enumeration
        && !values.iter().any(|entry| entry == &value)
    {
        let options = values
            .iter()
            .take(8)
            .map(String::as_str)
            .collect::<Vec<_>>()
            .join(", ");
        add(
            "enumeration",
            format!("\"{}\" is not one of {options}", short_value(&value)),
        );
    }
    if facets
        .patterns
        .as_ref()
        .is_some_and(|rules| !rules.iter().any(|rule| rule.find(&value).is_some()))
    {
        add(
            "pattern",
            format!(
                "\"{}\" does not match the declared pattern",
                short_value(&value)
            ),
        );
    }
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
    if integer_range(builtin).is_some() || matches!(builtin, "decimal" | "float" | "double") {
        let number = f64_value(&value);
        for (bound, compare, rule, message) in [
            (
                &facets.min_inclusive,
                (|a, b| a < b) as fn(f64, f64) -> bool,
                "minInclusive",
                "less than",
            ),
            (
                &facets.max_inclusive,
                |a, b| a > b,
                "maxInclusive",
                "greater than",
            ),
            (
                &facets.min_exclusive,
                |a, b| a <= b,
                "minExclusive",
                "not greater than",
            ),
            (
                &facets.max_exclusive,
                |a, b| a >= b,
                "maxExclusive",
                "not less than",
            ),
        ] {
            if let Some(bound) = bound
                && compare(number, f64_value(bound))
            {
                add(rule, format!("{message} {bound}"));
            }
        }
        if let Some(max) = facets.fraction_digits
            && value
                .split_once('.')
                .is_some_and(|(_, digits)| digits.len() > max)
        {
            add(
                "fractionDigits",
                format!("more than {max} fractional digits"),
            );
        }
        if let Some(max) = facets.total_digits
            && value
                .bytes()
                .filter(u8::is_ascii_digit)
                .skip_while(|b| *b == b'0')
                .count()
                > max
        {
            add("totalDigits", format!("more than {max} digits"));
        }
    } else {
        if let Some(min) = &facets.min_inclusive
            && value.as_ref() < min.as_str()
        {
            add("minInclusive", format!("earlier than {min}"));
        }
        if let Some(max) = &facets.max_inclusive
            && value.as_ref() > max.as_str()
        {
            add("maxInclusive", format!("later than {max}"));
        }
    }
}

fn check_xml_structure(bytes: &[u8], max_depth: usize, max_elements: usize) -> Result<()> {
    let mut reader = Reader::from_reader(bytes);
    reader.config_mut().expand_empty_elements = true;
    reader.config_mut().check_comments = true;
    let mut elements = 0;
    let mut depth = 0usize;
    loop {
        let initial = reader.buffer_position() == 0;
        match reader.read_event().map_err(|_| "malformed XML")? {
            Event::Start(_) => {
                if elements == max_elements || depth == max_depth {
                    return Err("XML structure exceeds configured limits");
                }
                elements += 1;
                depth += 1;
            }
            Event::End(_) => depth = depth.checked_sub(1).ok_or("unmatched XML end")?,
            Event::Text(text)
                if valid_xml_characters(&text, true)
                    && memchr::memmem::find(&text, b"]]>").is_none() => {}
            Event::CData(text) if depth != 0 && valid_xml_characters(&text, true) => {}
            Event::GeneralRef(reference) if depth != 0 && xml_reference(&reference).is_some() => {}
            Event::Comment(comment) if valid_xml_characters(&comment, true) => {}
            Event::Decl(decl)
                if initial
                    && decl.len() <= 250
                    && decl.version().is_ok_and(|value| value.as_ref() == b"1.0")
                    && decl.encoding().is_none_or(|value| {
                        value.is_ok_and(|encoding| encoding.eq_ignore_ascii_case(b"utf-8"))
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

fn can_start(particle: &Particle, next: Option<Node<'_, '_>>, depth: usize) -> bool {
    if depth > 32 {
        return false;
    }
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
                if can_start(item, next, depth + 1) {
                    return true;
                }
                if item.min != 0 {
                    return false;
                }
            }
            false
        }
        _ => particle
            .items
            .iter()
            .any(|item| can_start(item, next, depth + 1)),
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
fn xml_trim(value: &str) -> &str {
    value.trim_matches(|c: char| matches!(c, ' ' | '\t' | '\r' | '\n') || c == '\u{feff}')
}

fn white_space(value: &str, mode: Whitespace) -> Cow<'_, str> {
    match mode {
        Whitespace::Preserve => Cow::Borrowed(value),
        Whitespace::Replace => Cow::Owned(value.replace(['\n', '\r', '\t'], " ")),
        Whitespace::Collapse => Cow::Owned(
            xml_trim(value)
                .split([' ', '\n', '\r', '\t'])
                .filter(|v| !v.is_empty())
                .collect::<Vec<_>>()
                .join(" "),
        ),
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
                r"^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$|^-?INF$|^NaN$",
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
            ("base64Binary", r"^[A-Za-z0-9+/\s]*={0,2}$"),
            ("hexBinary", r"^([0-9a-fA-F]{2})*$"),
            ("language", r"^[a-zA-Z]{1,8}(-[a-zA-Z0-9]{1,8})*$"),
            ("Name", r"^[A-Za-z_:][A-Za-z0-9_.:-]*$"),
            ("NCName", r"^[A-Za-z_][A-Za-z0-9_.-]*$"),
            ("NMTOKEN", r"^[A-Za-z0-9_.:-]+$"),
        ]
        .into_iter()
        .map(|(name, pattern)| (name, Regex::new(pattern).expect("fixed XSD pattern")))
        .collect()
    });
    let lookup = match builtin {
        "boolean" => return matches!(value, "true" | "false" | "1" | "0"),
        "anyURI" => return !value.contains(' '),
        "double" => "float",
        "ID" | "IDREF" | "ENTITY" => "NCName",
        "QName" => "Name",
        "base64Binary"
            if !value
                .chars()
                .filter(|c| !c.is_whitespace())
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

    #[test]
    fn xml_whitespace_is_space_tab_carriage_return_and_line_feed_only() {
        assert_eq!(xml_trim(" \t\r\n x \n"), "x");
        assert_eq!(xml_trim("\u{a0}x\u{2003}"), "\u{a0}x\u{2003}");
        assert_eq!(
            white_space("\u{a0}a\tb\u{a0}", Whitespace::Collapse),
            "\u{a0}a b\u{a0}"
        );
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
}
