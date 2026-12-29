//! A JSON document as the schema evaluator reads it: a tree, or the text itself when the tree would be large.
//!
//! A tree of small values takes some 45 times the text it came from, and no budget counts it: naming the one bad
//! line of a 20 MB body took 940 MB, which killed two gateways of 480 MB (operator report 2026-12-29). So a
//! value longer than [`TREE_BYTES`] is walked where it lies, and only its small parts become trees, one at a
//! time. The text has passed the structure scan by then, so it is JSON and its depth and counts are bounded.
use crate::validation::same_json;
use serde::de::{Deserializer as _, Error as _, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Value, value::RawValue};
use std::{
    borrow::Cow,
    collections::{HashMap, HashSet},
    fmt,
    hash::{Hash, Hasher},
};

type Result<T> = std::result::Result<T, &'static str>;

/// The longest text made into a tree: at most a few megabytes of one.
const TREE_BYTES: usize = 64 << 10;

pub(crate) const INVALID: &str = "invalid JSON document";
const REREAD: &str = "JSON schema evaluation budget exceeded";

/// Pays for reading `bytes` of a document again. Alternatives and nested large values each read their part once
/// more, so the total is bounded apart from the number of rules evaluated.
pub(crate) fn pay(left: &mut usize, bytes: usize) -> Result<()> {
    *left = left.checked_sub(bytes).ok_or(REREAD)?;
    Ok(())
}

/// A value of the document. `Text` has not been looked at yet; `Large` is an object, an array or a string that
/// stays text.
#[derive(Clone, Copy)]
pub(crate) enum Part<'v> {
    Tree(&'v Value),
    Text(&'v str),
    Large(&'v str),
}

/// What [`Part::open`] made, which holds the tree if there is one.
pub(crate) enum Opened<'v> {
    As(Part<'v>),
    Tree(Value),
}

impl Opened<'_> {
    pub(crate) fn part(&self) -> Part<'_> {
        match self {
            Self::As(part) => *part,
            Self::Tree(value) => Part::Tree(value),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum Shape {
    Null,
    Boolean,
    String,
    Object,
    Array,
    Number { whole: bool },
}

impl<'v> Part<'v> {
    pub(crate) fn open(self) -> Result<Opened<'v>> {
        let Self::Text(text) = self else {
            return Ok(Opened::As(self));
        };
        let text = text.trim_ascii();
        if text.len() > TREE_BYTES && matches!(text.as_bytes()[0], b'{' | b'[' | b'"') {
            return Ok(Opened::As(Self::Large(text)));
        }
        serde_json::from_str(text)
            .map(Opened::Tree)
            .map_err(|_| INVALID)
    }

    /// Of an opened part.
    pub(crate) fn shape(self) -> Shape {
        match self {
            Self::Tree(Value::Null) => Shape::Null,
            Self::Tree(Value::Bool(_)) => Shape::Boolean,
            Self::Tree(Value::String(_)) => Shape::String,
            Self::Tree(Value::Object(_)) => Shape::Object,
            Self::Tree(Value::Array(_)) => Shape::Array,
            Self::Tree(Value::Number(number)) => Shape::Number {
                whole: number.as_f64().is_some_and(|n| n.fract() == 0.0),
            },
            Self::Text(text) | Self::Large(text) => match text.as_bytes().first() {
                Some(b'{') => Shape::Object,
                Some(b'[') => Shape::Array,
                _ => Shape::String,
            },
        }
    }

    pub(crate) fn number(self) -> Option<f64> {
        match self {
            Self::Tree(value) => value.as_f64(),
            _ => None,
        }
    }

    /// Copied only where an escape has to be undone.
    pub(crate) fn string(self) -> Result<Cow<'v, str>> {
        match self {
            Self::Tree(value) => value.as_str().map(Cow::Borrowed).ok_or(INVALID),
            Self::Text(text) | Self::Large(text) => serde_json::from_str::<&str>(text)
                .map(Cow::Borrowed)
                .or_else(|_| serde_json::from_str(text).map(Cow::Owned))
                .map_err(|_| INVALID),
        }
    }

    /// Calls `each` with the index and the value of every item of an array, until it says to stop.
    pub(crate) fn items(
        self,
        read: &mut usize,
        mut each: impl FnMut(&mut usize, usize, Part<'v>) -> Result<bool>,
    ) -> Result<()> {
        match self {
            Self::Tree(value) => {
                for (index, value) in value.as_array().into_iter().flatten().enumerate() {
                    if !each(read, index, Part::Tree(value))? {
                        break;
                    }
                }
                Ok(())
            }
            Self::Text(text) | Self::Large(text) => {
                pay(read, text.len())?;
                let mut end = None;
                let walked = serde_json::Deserializer::from_str(text).deserialize_seq(Items(
                    |index, item: &'v RawValue| match each(read, index, Part::Text(item.get())) {
                        Ok(true) => true,
                        stop => {
                            end = Some(stop.map(|_| ()));
                            false
                        }
                    },
                ));
                end.unwrap_or_else(|| walked.map_err(|_| INVALID))
            }
        }
    }

    pub(crate) fn count_items(self, read: &mut usize) -> Result<usize> {
        if let Self::Tree(value) = self {
            return Ok(value.as_array().map_or(0, Vec::len));
        }
        let mut count = 0;
        self.items(read, |_, _, _| {
            count += 1;
            Ok(true)
        })?;
        Ok(count)
    }

    pub(crate) fn members(self, read: &mut usize) -> Result<Members<'v>> {
        match self {
            Self::Tree(Value::Object(fields)) => Ok(Members::Tree(fields)),
            Self::Tree(_) => Err(INVALID),
            Self::Text(text) | Self::Large(text) => {
                pay(read, text.len())?;
                members(text).map(Members::Text).ok_or(INVALID)
            }
        }
    }

    /// Hashes what `same` compares. A part that cannot be read hashes as nothing, and equals nothing.
    fn digest(self, state: &mut impl Hasher) {
        let Ok(opened) = self.open() else { return };
        let part = opened.part();
        let shape = part.shape();
        std::mem::discriminant(&shape).hash(state);
        match shape {
            Shape::Null => {}
            Shape::Boolean => matches!(part, Part::Tree(Value::Bool(true))).hash(state),
            Shape::String => {
                if let Ok(text) = part.string() {
                    text.hash(state);
                }
            }
            Shape::Number { .. } => {
                let number = part.number().unwrap_or_default();
                // Zero and minus zero are one value.
                (if number == 0.0 { 0 } else { number.to_bits() }).hash(state);
            }
            Shape::Array => {
                let mut count = 0_usize;
                let _ = part.items(&mut { usize::MAX }, |_, _, item| {
                    count += 1;
                    item.digest(state);
                    Ok(true)
                });
                count.hash(state);
            }
            Shape::Object => {
                if let Ok(members) = part.members(&mut { usize::MAX }) {
                    let mut fields = members.fields();
                    fields.sort_unstable_by_key(|(name, _)| *name);
                    fields.len().hash(state);
                    for (name, value) in fields {
                        name.hash(state);
                        value.digest(state);
                    }
                }
            }
        }
    }
}

/// Whether two values are equal as JSON: numbers by value, members whatever their order.
pub(crate) fn same(a: Part<'_>, b: Part<'_>) -> bool {
    if let (Part::Tree(a), Part::Tree(b)) = (a, b) {
        return same_json(a, b);
    }
    let (Ok(a), Ok(b)) = (a.open(), b.open()) else {
        return false;
    };
    let (a, b) = (a.part(), b.part());
    if let (Part::Tree(a), Part::Tree(b)) = (a, b) {
        return same_json(a, b);
    }
    // One of them is large, so neither is a number, a boolean or null if they are alike at all.
    match (a.shape(), b.shape()) {
        (Shape::String, Shape::String) => {
            matches!((a.string(), b.string()), (Ok(a), Ok(b)) if a == b)
        }
        (Shape::Array, Shape::Array) => {
            let mut left = Vec::new();
            let listed = a.items(&mut { usize::MAX }, |_, _, item| {
                left.push(item);
                Ok(true)
            });
            let mut count = 0;
            let mut equal = listed.is_ok();
            let compared = b.items(&mut { usize::MAX }, |_, index, item| {
                count += 1;
                equal = equal && left.get(index).is_some_and(|other| same(*other, item));
                Ok(equal)
            });
            equal && compared.is_ok() && count == left.len()
        }
        (Shape::Object, Shape::Object) => {
            let (Ok(a), Ok(b)) = (
                a.members(&mut { usize::MAX }),
                b.members(&mut { usize::MAX }),
            ) else {
                return false;
            };
            a.len() == b.len()
                && a.fields()
                    .into_iter()
                    .all(|(name, value)| b.get(name).is_some_and(|other| same(value, other)))
        }
        _ => false,
    }
}

/// Whether the value is one of `choices`.
pub(crate) fn listed(choices: &[Value], part: Part<'_>, read: &mut usize) -> Result<bool> {
    let opened = part.open()?;
    let part = opened.part();
    for choice in choices {
        let choice = Part::Tree(choice);
        if let Part::Large(text) = part {
            if choice.shape() != part.shape() {
                continue;
            }
            pay(read, text.len())?;
        }
        if same(choice, part) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// A value as a member of a set.
pub(crate) struct Key<'v>(pub(crate) Part<'v>);

impl PartialEq for Key<'_> {
    fn eq(&self, other: &Self) -> bool {
        same(self.0, other.0)
    }
}
impl Eq for Key<'_> {}
impl Hash for Key<'_> {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.0.digest(state);
    }
}

/// The position of the first item equal to an earlier one.
pub(crate) fn first_repeated(array: Part<'_>, read: &mut usize) -> Result<Option<usize>> {
    // Sized before it is filled: growing would read every item once more.
    let mut seen = HashSet::with_capacity(array.count_items(read)?);
    let mut repeated = None;
    array.items(read, |_, index, item| {
        if !seen.insert(Key(item)) {
            repeated = Some(index);
        }
        Ok(repeated.is_none())
    })?;
    Ok(repeated)
}

/// An object's members, in the order they were written. Of two equal names the last value counts, in the place of
/// the first, as in a tree; where that is not allowed the structure scan has refused the document.
pub(crate) enum Members<'v> {
    Tree(&'v Map<String, Value>),
    Text(HashMap<String, (usize, &'v str)>),
}

impl<'v> Members<'v> {
    pub(crate) fn len(&self) -> usize {
        match self {
            Self::Tree(fields) => fields.len(),
            Self::Text(fields) => fields.len(),
        }
    }

    pub(crate) fn get(&self, name: &str) -> Option<Part<'v>> {
        match self {
            Self::Tree(fields) => fields.get(name).map(Part::Tree),
            Self::Text(fields) => fields.get(name).map(|(_, text)| Part::Text(text)),
        }
    }

    pub(crate) fn fields(&self) -> Vec<(&str, Part<'v>)> {
        match self {
            Self::Tree(fields) => fields
                .iter()
                .map(|(name, value)| (name.as_str(), Part::Tree(value)))
                .collect(),
            Self::Text(fields) => {
                let mut fields: Vec<_> = fields.iter().collect();
                fields.sort_unstable_by_key(|(_, (index, _))| *index);
                fields
                    .into_iter()
                    .map(|(name, (_, text))| (name.as_str(), Part::Text(text)))
                    .collect()
            }
        }
    }
}

/// The members of the object `text` is, each as its own text. `None` when it is not an object.
pub(crate) fn members(text: &str) -> Option<HashMap<String, (usize, &str)>> {
    serde_json::Deserializer::from_str(text)
        .deserialize_map(Fields)
        .ok()
}

struct Items<F>(F);

impl<'de, F: FnMut(usize, &'de RawValue) -> bool> Visitor<'de> for Items<F> {
    type Value = ();

    fn expecting(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str("an array")
    }

    fn visit_seq<A: SeqAccess<'de>>(mut self, mut items: A) -> std::result::Result<(), A::Error> {
        let mut index = 0;
        while let Some(item) = items.next_element()? {
            if !self.0(index, item) {
                return Err(A::Error::custom("stopped"));
            }
            index += 1;
        }
        Ok(())
    }
}

struct Fields;

impl<'de> Visitor<'de> for Fields {
    type Value = HashMap<String, (usize, &'de str)>;

    fn expecting(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str("an object")
    }

    fn visit_map<A: MapAccess<'de>>(
        self,
        mut fields: A,
    ) -> std::result::Result<Self::Value, A::Error> {
        let mut found: Self::Value = HashMap::new();
        while let Some(name) = fields.next_key::<String>()? {
            let value: &'de RawValue = fields.next_value()?;
            let index = found.len();
            found.entry(name).or_insert((index, "")).1 = value.get();
        }
        Ok(found)
    }
}
