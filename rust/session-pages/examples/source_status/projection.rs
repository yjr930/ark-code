//! Optional byte ranges for ordinary messages in the shared status index.

use super::{parse, Index, Record};
use serde::de::{value::MapAccessDeserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use std::borrow::Cow;
use std::fmt;
use std::io::{self, ErrorKind::InvalidData, Write};

pub(super) const MAX_REPLY_BYTES: usize = 1024 * 1024;
pub(super) const MAX_SAFE_OFFSET: u64 = (1 << 53) - 1;

pub(super) struct Range {
    offset: u64,
    length: u32,
    visible: u8,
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
    #[serde(borrow, deserialize_with = "message_object")]
    message: Message<'a>,
}

#[derive(Deserialize)]
struct Message<'a> {
    #[serde(borrow)]
    role: Cow<'a, str>,
    #[serde(rename = "content", deserialize_with = "content_shape")]
    _content: (),
}

// Serde also decodes a struct from a positional array. Require an object.
fn message_object<'de, D: Deserializer<'de>>(de: D) -> Result<Message<'de>, D::Error> {
    struct Object;
    impl<'de> Visitor<'de> for Object {
        type Value = Message<'de>;
        fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
            f.write_str("a message object")
        }
        fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<Self::Value, A::Error> {
            Message::deserialize(MapAccessDeserializer::new(map))
        }
    }
    de.deserialize_map(Object)
}

fn content_shape<'de, D: Deserializer<'de>>(de: D) -> Result<(), D::Error> {
    struct Content;
    impl<'de> Visitor<'de> for Content {
        type Value = ();
        fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
            f.write_str("string or array content")
        }
        fn visit_str<E>(self, _: &str) -> Result<(), E> {
            Ok(())
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
            while seq.next_element::<IgnoredAny>()?.is_some() {}
            Ok(())
        }
    }
    de.deserialize_any(Content)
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
    let visible = match row.message.role.as_ref() {
        "user" | "assistant" | "toolResult" => Some(1),
        "system" => Some(0),
        _ => None,
    };
    match visible {
        Some(visible) if row.kind == "message" && valid_unicode(text) => {
            rows.push(Range {
                offset,
                length: text.len() as u32,
                visible,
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
        type Row<'a> = (&'a str, Option<&'a str>, u64, u32, u8);
        #[derive(Serialize)]
        struct Response<'a> {
            cache: &'a str,
            rows: Vec<Row<'a>>,
        }
        let ranges = self.ranges.as_ref().ok_or(InvalidData)?;
        if self.session != session || ranges.len() != self.entries.len() {
            return Err(InvalidData.into());
        }
        let mut rows = vec![("", None, 0, 0, 0); ranges.len()];
        for (id, entry) in &self.entries {
            let range = &ranges[entry.order];
            rows[entry.order] = (
                id,
                entry.parent.as_deref(),
                range.offset,
                range.length,
                range.visible,
            );
        }
        let mut reply = Reply::default();
        serde_json::to_writer(&mut reply, &Response { cache, rows })?;
        Ok(reply.0)
    }
}
