//! Optional byte ranges and SDK display counts in the shared status index.

use super::{parse, Index, Record};
use serde::de::{value::MapAccessDeserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use std::borrow::Cow;
use std::fmt;
use std::io::{self, ErrorKind::InvalidData, Write};

pub(super) const MAX_REPLY_BYTES: usize = 1024 * 1024;
pub(super) const MAX_SAFE_OFFSET: u64 = (1 << 53) - 1;

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "snake_case")]
pub(super) enum Kind {
    Message,
    SessionInfo,
    CustomMessage,
    BranchSummary,
    Compaction,
    Metadata,
}

#[derive(Serialize, Deserialize)]
pub(super) struct Range {
    pub offset: u64,
    pub length: u32,
    pub visible: u8,
    pub kind: Kind,
}

// IgnoredAny checks JSON escape syntax but accepts unpaired UTF-16 surrogates.
// Check those escapes even in skipped fields, without decoding the payload.
fn valid_unicode(mut text: &str) -> bool {
    while let Some((_, escaped)) = text.split_once('\\') {
        if let Some(rest) = escaped.strip_prefix('\\') {
            text = rest;
            continue;
        }
        text = escaped;
        let Some(hex) = escaped.strip_prefix('u').and_then(|s| s.get(..4)) else {
            continue;
        };
        match u16::from_str_radix(hex, 16) {
            Ok(0xd800..=0xdbff) => {
                let Some(low) = escaped[5..].strip_prefix("\\u").and_then(|s| s.get(..4)) else {
                    return false;
                };
                if !matches!(u16::from_str_radix(low, 16), Ok(0xdc00..=0xdfff)) {
                    return false;
                }
                text = &escaped[11..];
            }
            Ok(0xdc00..=0xdfff) => return false,
            _ => {}
        }
    }
    true
}

pub(super) fn header_supported(text: &str) -> bool {
    #[derive(Deserialize)]
    struct Timestamp<'a> {
        #[serde(borrow, rename = "timestamp")]
        _timestamp: Cow<'a, str>,
    }
    serde_json::from_str::<Timestamp>(text).is_ok() && valid_unicode(text)
}

// The common case decodes the envelope once. If projection fails, retry with
// the original status schema, which deliberately ignores message and timestamp.
#[derive(Deserialize)]
struct MessageRecord<'a> {
    #[serde(rename = "type")]
    kind: String,
    id: String,
    #[serde(
        rename = "parentId",
        deserialize_with = "Option::<String>::deserialize"
    )]
    parent: Option<String>,
    #[serde(borrow, rename = "timestamp")]
    _timestamp: Cow<'a, str>,
    #[serde(default)]
    message: Option<Object<Message>>,
    #[serde(rename = "name", default, deserialize_with = "present")]
    _name: Option<StringShape>,
    #[serde(rename = "customType")]
    custom_type: Option<String>,
    display: Option<bool>,
    content: Option<Content>,
    summary: Option<StringShape>,
    #[serde(rename = "fromId")]
    from_id: Option<StringShape>,
    #[serde(rename = "tokensBefore")]
    tokens_before: Option<f64>,
    #[serde(rename = "firstKeptEntryId")]
    first_kept: Option<StringShape>,
    #[serde(rename = "systemMessage", default, deserialize_with = "present")]
    system_message: Option<Object<System>>,
    provider: Option<StringShape>,
    #[serde(rename = "modelId")]
    model_id: Option<StringShape>,
    #[serde(rename = "thinkingLevel")]
    thinking_level: Option<StringShape>,
    #[serde(rename = "kind")]
    usage_kind: Option<StringShape>,
    model: Option<StringShape>,
    usage: Option<Object<IgnoredAny>>,
    #[serde(rename = "targetId")]
    target_id: Option<StringShape>,
    #[serde(rename = "label", default, deserialize_with = "present")]
    _label: Option<StringShape>,
    #[serde(default, deserialize_with = "present")]
    replacement: Option<Option<Object<Replacement>>>,
}

#[derive(Deserialize)]
struct System {
    role: String,
}

#[derive(Deserialize)]
struct Replacement {
    #[serde(rename = "content")]
    _content: Content,
}

#[derive(Deserialize)]
struct Message {
    role: String,
    content: Option<Content>,
    #[serde(rename = "customType")]
    custom_type: Option<String>,
    display: Option<bool>,
    command: Option<StringShape>,
    output: Option<StringShape>,
    summary: Option<StringShape>,
}

fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(de: D) -> Result<Option<T>, D::Error> {
    T::deserialize(de).map(Some)
}

// Serde also accepts positional arrays for structs. Require a JSON object.
struct Object<T>(T);
impl<'de, T: Deserialize<'de>> Deserialize<'de> for Object<T> {
    fn deserialize<D: Deserializer<'de>>(de: D) -> Result<Self, D::Error> {
        struct Map<T>(std::marker::PhantomData<T>);
        impl<'de, T: Deserialize<'de>> Visitor<'de> for Map<T> {
            type Value = Object<T>;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("an object")
            }
            fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<Self::Value, A::Error> {
                T::deserialize(MapAccessDeserializer::new(map)).map(Object)
            }
        }
        de.deserialize_map(Map(std::marker::PhantomData))
    }
}

// Keep only the nonempty bit of a summary, and skip arrays without materializing blocks.
struct StringShape(bool);
impl<'de> Deserialize<'de> for StringShape {
    fn deserialize<D: Deserializer<'de>>(de: D) -> Result<Self, D::Error> {
        struct Shape;
        impl<'de> Visitor<'de> for Shape {
            type Value = StringShape;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("a string")
            }
            fn visit_str<E>(self, text: &str) -> Result<StringShape, E> {
                Ok(StringShape(!text.is_empty()))
            }
        }
        de.deserialize_str(Shape)
    }
}

struct Content;
impl<'de> Deserialize<'de> for Content {
    fn deserialize<D: Deserializer<'de>>(de: D) -> Result<Self, D::Error> {
        de.deserialize_any(Content)
    }
}
impl<'de> Visitor<'de> for Content {
    type Value = Content;
    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("string or array content")
    }
    fn visit_str<E>(self, _: &str) -> Result<Content, E> {
        Ok(Content)
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Content, A::Error> {
        while seq.next_element::<IgnoredAny>()?.is_some() {}
        Ok(Content)
    }
}

fn custom_visible(kind: Option<&str>, display: Option<bool>) -> Option<bool> {
    let display = display?;
    Some(kind? == "pi-ark.project-instructions" || display)
}

impl MessageRecord<'_> {
    // Match isSessionEntry and visibleMessages. Steering markers are ordinary
    // custom metadata. Every physical entry still consumes a message ordinal.
    fn projection(&self) -> Option<(Kind, bool)> {
        let projected = match self.kind.as_str() {
            "message" => {
                let m = &self.message.as_ref()?.0;
                let visible = match m.role.as_str() {
                    "user" | "assistant" | "toolResult" if m.content.is_some() => true,
                    "system" if m.content.is_some() => false,
                    "custom" if m.content.is_some() => {
                        custom_visible(m.custom_type.as_deref(), m.display)?
                    }
                    "bashExecution" if m.command.is_some() && m.output.is_some() => true,
                    "branchSummary" | "compactionSummary" if m.summary.is_some() => true,
                    _ => return None,
                };
                (Kind::Message, visible)
            }
            "custom_message" if self.content.is_some() => (
                Kind::CustomMessage,
                custom_visible(self.custom_type.as_deref(), self.display)?,
            ),
            "branch_summary" if self.from_id.is_some() => {
                (Kind::BranchSummary, self.summary.as_ref()?.0)
            }
            "compaction"
                if self.summary.is_some()
                    && self.tokens_before.is_some()
                    && self.first_kept.is_some()
                    && self
                        .system_message
                        .as_ref()
                        .is_none_or(|m| m.0.role == "system") =>
            {
                (Kind::Compaction, true)
            }
            "session_info" => (Kind::SessionInfo, false),
            "custom" if self.custom_type.is_some() => (Kind::Metadata, false),
            "model_change" if self.provider.is_some() && self.model_id.is_some() => {
                (Kind::Metadata, false)
            }
            "thinking_level_change" if self.thinking_level.is_some() => (Kind::Metadata, false),
            "usage"
                if self.usage_kind.is_some()
                    && self.provider.is_some()
                    && self.model.is_some()
                    && self.usage.is_some() =>
            {
                (Kind::Metadata, false)
            }
            "label" if self.target_id.is_some() => (Kind::Metadata, false),
            "context_edit" if self.target_id.is_some() && self.replacement.is_some() => {
                (Kind::Metadata, false)
            }
            _ => return None,
        };
        Some(projected)
    }
}

pub(super) fn read_record(
    text: &str,
    offset: u64,
    ranges: &mut Option<Vec<Range>>,
) -> io::Result<Option<Record>> {
    let Some(rows) = ranges else {
        return parse(text);
    };
    let Some(row) = serde_json::from_str::<MessageRecord>(text)
        .ok()
        .filter(|_| text.trim_start().starts_with('{'))
    else {
        let record = parse::<Record>(text)?;
        if record.is_some() {
            *ranges = None;
        }
        return Ok(record);
    };
    match row.projection() {
        Some((kind, visible)) if valid_unicode(text) => {
            rows.push(Range {
                offset,
                length: text.len() as u32,
                visible: visible.into(),
                kind,
            });
        }
        _ => *ranges = None,
    }
    Ok(Some(Record {
        kind: row.kind,
        id: row.id,
        parent: row.parent,
    }))
}

// Serialize borrowed identifiers directly. Never emit a partial reply or build
// an unbounded escaped string before checking its wire size.
#[derive(Default)]
struct Reply(Vec<u8>);

impl Write for Reply {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if buf.len() > MAX_REPLY_BYTES - self.0.len() {
            return Err(InvalidData.into());
        }
        self.0.extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl Index {
    pub(super) fn index_reply(&self, session: &str, cache: &str) -> io::Result<Vec<u8>> {
        #[derive(Serialize)]
        struct Row<'a>(
            &'a str,
            Option<&'a str>,
            u64,
            u32,
            u8,
            #[serde(skip_serializing_if = "Option::is_none")] Option<Kind>,
        );
        #[derive(Serialize)]
        struct Response<'a> {
            cache: &'a str,
            rows: Vec<Row<'a>>,
        }
        let ranges = self.ranges.as_ref().ok_or(InvalidData)?;
        if self.session != session || ranges.len() != self.entries.len() {
            return Err(InvalidData.into());
        }
        let mut rows = Vec::with_capacity(ranges.len());
        rows.resize_with(ranges.len(), || Row("", None, 0, 0, 0, None));
        for (id, entry) in &self.entries {
            let range = &ranges[entry.order];
            rows[entry.order] = Row(
                id,
                entry.parent.as_deref(),
                range.offset,
                range.length,
                range.visible,
                (range.kind != Kind::Message).then_some(range.kind),
            );
        }
        let mut reply = Reply::default();
        serde_json::to_writer(&mut reply, &Response { cache, rows })?;
        Ok(reply.0)
    }
}
