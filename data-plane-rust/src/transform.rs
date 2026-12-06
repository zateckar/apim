use crate::validation::{SOAP11, valid_xml_characters, xml_reference};
use quick_xml::{NsReader, events::Event, name::ResolveResult};
use serde_json::{Map, Value};
use std::{collections::BTreeMap, str};

const SOAP12: &[u8] = b"http://www.w3.org/2003/05/soap-envelope";
const XSI: &[u8] = b"http://www.w3.org/2001/XMLSchema-instance";

#[derive(Clone, Copy)]
pub struct SoapTransform {
    pub depth: usize,
    pub elements: usize,
}

#[derive(Default)]
struct Node {
    envelope: bool,
    body: bool,
    nil: bool,
    name: String,
    text: String,
    attributes: Map<String, Value>,
    children: BTreeMap<String, Vec<Value>>,
}

impl Node {
    fn convert(self) -> Value {
        if self.nil {
            return Value::Null;
        }
        let text = self
            .text
            .trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
        if self.attributes.is_empty() && self.children.is_empty() {
            return Value::String(text.to_owned());
        }
        let mut result = self.attributes;
        if !text.is_empty() {
            result.insert("#text".into(), Value::String(text.to_owned()));
        }
        for (name, mut values) in self.children {
            let value = if values.len() == 1 {
                values.pop().unwrap()
            } else {
                Value::Array(values)
            };
            result.insert(name, value);
        }
        Value::Object(result)
    }
}

impl SoapTransform {
    pub fn convert(self, bytes: &[u8]) -> Option<Value> {
        let mut reader = NsReader::from_reader(bytes);
        reader.config_mut().expand_empty_elements = true;
        reader.config_mut().check_comments = true;
        let mut stack: Vec<Node> = Vec::new();
        let mut elements = 0;
        let mut result = None;
        let mut soap_ns = None;
        loop {
            let initial = reader.buffer_position() == 0;
            match reader.read_event().ok()? {
                Event::Start(start) => {
                    if elements >= self.elements || stack.len() >= self.depth {
                        return None;
                    }
                    elements += 1;
                    let (namespace, local) = reader.resolver().resolve_element(start.name());
                    let uri = match &namespace {
                        ResolveResult::Bound(uri) => uri.as_ref(),
                        ResolveResult::Unbound => &[],
                        ResolveResult::Unknown(_) => return None,
                    };
                    let local = str::from_utf8(local.as_ref()).ok()?;
                    let mut node = Node {
                        name: local.to_owned(),
                        ..Node::default()
                    };
                    if stack.is_empty() {
                        if local != "Envelope"
                            || elements != 1
                            || (uri != SOAP11.as_bytes() && uri != SOAP12)
                        {
                            return None;
                        }
                        soap_ns = Some(uri.to_vec());
                        node.envelope = true;
                    }
                    node.body = stack.len() == 1
                        && stack[0].envelope
                        && local == "Body"
                        && soap_ns.as_deref() == Some(uri);
                    for attr in start.attributes() {
                        let attr = attr.ok()?;
                        let key = attr.key.as_ref();
                        if key == b"xmlns" || key.starts_with(b"xmlns:") {
                            continue;
                        }
                        let value = str::from_utf8(attr.value.as_ref()).ok()?;
                        if value.contains('<') {
                            return None;
                        }
                        let value = quick_xml::escape::unescape(value).ok()?;
                        if !valid_xml_characters(value.as_bytes(), true) {
                            return None;
                        }
                        let (namespace, local) = reader.resolver().resolve_attribute(attr.key);
                        match namespace {
                            ResolveResult::Unbound => {
                                node.attributes.insert(
                                    format!("@{}", str::from_utf8(local.as_ref()).ok()?),
                                    Value::String(value.into_owned()),
                                );
                            }
                            ResolveResult::Bound(ns)
                                if ns.as_ref() == XSI && local.as_ref() == b"nil" =>
                            {
                                node.nil = value == "true"
                            }
                            ResolveResult::Unknown(_) => return None,
                            _ => (),
                        }
                    }
                    stack.push(node);
                }
                Event::End(_) => {
                    let node = stack.pop()?;
                    if node.body && result.is_none() {
                        result = Some(Value::Object(Map::new()));
                    }
                    if let Some(parent) = stack.last_mut() {
                        if parent.body {
                            if result.is_none() {
                                result = Some(node.convert());
                            }
                        } else if !parent.envelope {
                            parent
                                .children
                                .entry(node.name.clone())
                                .or_default()
                                .push(node.convert());
                        }
                    }
                }
                Event::Text(text) => {
                    let text = str::from_utf8(&text).ok()?;
                    if text.contains("]]>") || !append_text(&mut stack, text) {
                        return None;
                    }
                }
                Event::CData(text) if !stack.is_empty() => {
                    if !append_text(&mut stack, str::from_utf8(&text).ok()?) {
                        return None;
                    }
                }
                Event::GeneralRef(reference) if !stack.is_empty() => {
                    stack
                        .last_mut()?
                        .text
                        .push(xml_reference(reference.as_ref())?);
                }
                Event::Decl(decl) if initial && decl.version().ok()?.as_ref() == b"1.0" => (),
                Event::Comment(comment) if valid_xml_characters(&comment, true) => (),
                Event::Eof if stack.is_empty() => return result,
                _ => return None,
            }
        }
    }
}

fn append_text(stack: &mut [Node], text: &str) -> bool {
    if let Some(node) = stack.last_mut() {
        if valid_xml_characters(text.as_bytes(), true) {
            node.text.push_str(text);
            return true;
        }
        return false;
    }
    text.bytes()
        .all(|b| matches!(b, b' ' | b'\t' | b'\r' | b'\n'))
}
