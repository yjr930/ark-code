//! SessionReader's optional v3 source status and pagination worker.
//! cargo run --release --example source_status -- FILE SESSION_ID ENTRY_ID MESSAGE_ID LEAF_ENTRY_ID
//! --worker accepts trusted JSONL on stdin (64 KiB/request). Send path,
//! sessionId, entryId, messageId, leafEntryId or {op:"index",path,sessionId}.
//! Index rows contain [id,parentId,byteOffset,byteLength,visible,kind?] in
//! file order; omitted kind denotes a message. {"clear":true} drops RAM state.
//! Persistence requires both an absolute ARKCODE_RUST_INDEX_DIR and a fileStamp
//! supplied and independently rechecked by the service. The standalone probe
//! uses native metadata only (stable Rust lacks Windows file identity).
//! Both paths retain identifiers and ranges, never message bodies.

#![forbid(unsafe_code)]

#[path = "source_status/cache.rs"]
mod cache;
#[path = "source_status/projection.rs"]
mod projection;

use serde::de::{DeserializeOwned, IgnoredAny};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::HashMap;
use std::fs::{self, File, Metadata};
use std::io::{self, BufRead, BufReader, ErrorKind::InvalidData, Read, Write};
use std::path::Path;
use std::process::ExitCode;
use std::time::SystemTime;

const MAX_REQUEST_BYTES: usize = 64 * 1024;
const MAX_RECORD_BYTES: usize = 8 * 1024 * 1024;
const MAX_ENTRIES: usize = 10_000_000;
const MAX_INDEX_METADATA_BYTES: usize = 16 * 1024 * 1024;
const MAX_CACHED_ENTRIES: usize = 8192;
const MAX_CACHED_UNITS: usize = 512 * 1024;

#[derive(Deserialize)]
struct Header {
    #[serde(rename = "type")]
    kind: String,
    version: u32,
    id: String,
}

#[derive(Deserialize)]
struct Record {
    #[serde(rename = "type")]
    kind: String,
    id: String,
    // pi requires this field even when its value is null.
    #[serde(
        rename = "parentId",
        deserialize_with = "Option::<String>::deserialize"
    )]
    parent: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct Entry {
    parent: Option<String>,
    order: usize,
    is_message: bool,
}

#[derive(Default, Serialize, Deserialize)]
struct Index {
    #[serde(skip)]
    reuse: cache::Reuse,
    #[serde(skip)]
    skipped: bool,
    header_end: u64,
    session: String,
    entries: HashMap<String, Entry>,
    leaf: String,
    // None keeps status usable for files outside the projection subset.
    ranges: Option<Vec<projection::Range>>,
}

// JSON.parse failures do not advance the pi entry index. A typed decode error
// can also be valid JSON with unusable metadata, so check syntax separately.
fn parse<T: DeserializeOwned>(line: &str) -> io::Result<Option<T>> {
    match serde_json::from_str(line) {
        Ok(record) if line.trim_start().starts_with('{') => Ok(Some(record)),
        Err(_) if serde_json::from_str::<IgnoredAny>(line).is_err() => Ok(None),
        _ => Err(InvalidData.into()),
    }
}

impl Index {
    fn empty() -> Self {
        Self {
            ranges: Some(Vec::new()),
            ..Self::default()
        }
    }

    fn read(reader: impl BufRead) -> io::Result<Self> {
        Self::empty().extend(reader, 0)
    }

    fn extend(mut self, mut reader: impl BufRead, mut position: u64) -> io::Result<Self> {
        let index = &mut self;
        // Recalculate the prefix's charge before accepting any additional rows.
        let mut metadata_bytes = index.session.len()
            + index
                .entries
                .iter()
                .map(|(id, entry)| {
                    std::mem::size_of::<(String, Entry)>()
                        + id.len()
                        + entry.parent.as_ref().map_or(0, String::len)
                })
                .sum::<usize>();
        let mut line = Vec::new();
        let mut first = position == 0;
        loop {
            line.clear();
            // Cap the read itself, including room for CRLF, before allocating
            // or parsing the rest of an oversized physical line.
            let mut capped = reader.by_ref().take((MAX_RECORD_BYTES + 2) as u64);
            if capped.read_until(b'\n', &mut line)? == 0 {
                break;
            }
            let offset = position;
            position = position.checked_add(line.len() as u64).ok_or(InvalidData)?;
            if position > projection::MAX_SAFE_OFFSET {
                index.ranges = None;
            }
            let terminated = line.last() == Some(&b'\n');
            if terminated {
                line.pop();
            }
            // Match scanLines on a final CR while keeping the legacy cap on
            // unterminated physical records.
            if (terminated || line.len() <= MAX_RECORD_BYTES) && line.last() == Some(&b'\r') {
                line.pop();
            }
            if line.len() > MAX_RECORD_BYTES {
                return Err(InvalidData.into());
            }
            let mut text = std::str::from_utf8(&line).map_err(|_| InvalidData)?;
            if first {
                text = text.trim_start_matches('\u{feff}');
                first = false;
            }
            if text.trim().is_empty() {
                index.skipped = true;
                continue;
            }
            if index.session.is_empty() {
                // JS trimStart may admit a header that the legacy parser skips.
                let start = text.trim_start_matches([' ', '\t', '\r']);
                if start.starts_with('\u{feff}') || start.starts_with(char::is_whitespace) {
                    index.ranges = None;
                }
                let Some(header) = parse::<Header>(text)? else {
                    index.skipped = true;
                    continue;
                };
                if header.kind != "session" || header.version != 3 || header.id.is_empty() {
                    return Err(InvalidData.into());
                }
                if !projection::header_supported(text) {
                    index.ranges = None;
                }
                metadata_bytes = header.id.len();
                index.header_end = position;
                index.session = header.id;
            } else {
                let Some(record) = projection::read_record(text, offset, &mut index.ranges)? else {
                    index.skipped = true;
                    continue;
                };
                let order = index.entries.len();
                if record.kind.is_empty()
                    || record.kind == "session"
                    || record.id.is_empty()
                    || record.parent.as_deref() == Some("")
                    || order >= MAX_ENTRIES
                {
                    return Err(InvalidData.into());
                }
                metadata_bytes += std::mem::size_of::<(String, Entry)>()
                    + record.id.len()
                    + record.parent.as_ref().map_or(0, String::len);
                // The current leaf is also stored separately from its map key.
                if metadata_bytes + record.id.len() > MAX_INDEX_METADATA_BYTES {
                    return Err(InvalidData.into());
                }
                if index.ranges.as_ref().is_some_and(|ranges| {
                    ranges.len() > MAX_CACHED_ENTRIES
                        || metadata_bytes
                            + record.id.len()
                            + std::mem::size_of_val(ranges.as_slice())
                            > MAX_INDEX_METADATA_BYTES
                }) {
                    index.ranges = None;
                }
                let entry = Entry {
                    order,
                    parent: record.parent,
                    is_message: record.kind == "message",
                };
                index.leaf.clone_from(&record.id);
                if index.entries.insert(record.id, entry).is_some() {
                    return Err(InvalidData.into());
                }
            }
        }
        if index.session.is_empty() {
            return Err(InvalidData.into());
        }
        index.check_cycles()?;
        Ok(self)
    }

    fn can_retain(&self) -> bool {
        if self.entries.len() > MAX_CACHED_ENTRIES {
            return false;
        }
        // Match JavaScript string lengths, including both copies of the leaf.
        let units = |s: &str| s.encode_utf16().count();
        let mut total = units(&self.session) + units(&self.leaf);
        for (key, entry) in &self.entries {
            total += units(key) + entry.parent.as_deref().map_or(0, units);
            if total > MAX_CACHED_UNITS {
                return false;
            }
        }
        total <= MAX_CACHED_UNITS
    }

    fn parent(&self, entry: &Entry) -> Option<&Entry> {
        // Like getBranch(), stop at null or an absent parent.
        self.entries.get(entry.parent.as_ref()?)
    }

    fn check_cycles(&self) -> io::Result<()> {
        // Mark each node with the first walk that visited it. Joining an older
        // walk is safe; joining the current walk means a cycle on any branch.
        let mut visited = vec![usize::MAX; self.entries.len()];
        for start in self.entries.values() {
            let mut current = Some(start);
            while let Some(entry) = current {
                if visited[entry.order] == start.order {
                    return Err(InvalidData.into());
                }
                if visited[entry.order] != usize::MAX {
                    break;
                }
                visited[entry.order] = start.order;
                current = self.parent(entry);
            }
        }
        Ok(())
    }

    fn contains(&self, leaf: &str, ancestor: &Entry) -> bool {
        std::iter::successors(self.entries.get(leaf), |entry| self.parent(entry))
            .take(self.entries.len())
            .any(|entry| entry.order == ancestor.order)
    }

    fn status(&self, session: &str, source: &str, message: &str, leaf: &str) -> &'static str {
        let (Some(source), Some(target)) = (self.entries.get(source), self.entries.get(leaf))
        else {
            return "missing";
        };
        if self.session != session
            || !source.is_message
            || message_id(session, source.order) != message
            || !self.contains(leaf, source)
        {
            "missing"
        } else if self.contains(&self.leaf, target) {
            "active"
        } else {
            "historical"
        }
    }
}

// session-display.ts uses charCodeAt, Math.imul, and a 31-bit base36 value.
fn message_id(session: &str, order: usize) -> String {
    let hash = |seed: u32| {
        session.encode_utf16().fold(seed, |h, unit| {
            (h ^ u32::from(unit)).wrapping_mul(16_777_619)
        })
    };
    let multiplier = (hash(2_166_136_261) & 0x3fff_fffe) | 0x4000_0001;
    let offset = hash(2_246_822_519) & 0x7fff_ffff;
    let mut value = multiplier.wrapping_mul(order as u32).wrapping_add(offset) & 0x7fff_ffff;
    let mut id = *b"m000000";
    for digit in id[1..].iter_mut().rev() {
        *digit = b"0123456789abcdefghijklmnopqrstuvwxyz"[(value % 36) as usize];
        value /= 36;
    }
    String::from_utf8(id.to_vec()).unwrap()
}

#[derive(PartialEq, Eq, Serialize, Deserialize)]
struct Stamp {
    service: Option<cache::FileStamp>,
    len: u64,
    modified: SystemTime,
    created: Option<SystemTime>,
    #[cfg(unix)]
    identity: (u64, u64, i64, i64),
}

fn stamp(meta: Metadata) -> io::Result<Stamp> {
    #[cfg(unix)]
    use std::os::unix::fs::MetadataExt;

    if !meta.is_file() {
        return Err(InvalidData.into());
    }
    Ok(Stamp {
        service: None,
        len: meta.len(),
        modified: meta.modified()?,
        created: meta.created().ok(),
        #[cfg(unix)]
        identity: (meta.dev(), meta.ino(), meta.ctime(), meta.ctime_nsec()),
    })
}

fn path_stamp(path: &Path) -> io::Result<Stamp> {
    stamp(fs::metadata(path)?)
}

impl Stamp {
    fn check(&self, mut current: Stamp) -> io::Result<()> {
        // The service verifies these extra fields around the whole operation.
        current.service = self.service;
        if *self == current {
            Ok(())
        } else {
            Err(InvalidData.into())
        }
    }
}

fn read_file(path: &Path, before: &Stamp) -> io::Result<Index> {
    let mut file = File::open(path)?;
    before.check(stamp(file.metadata()?)?)?;
    let index = if let Some(slot) = cache::Slot::open(before) {
        slot.read(&mut file, path, before)?
    } else {
        let mut bounded = (&file).take(before.len);
        let index = Index::read(BufReader::new(&mut bounded))?;
        if bounded.limit() != 0 {
            return Err(InvalidData.into());
        }
        index
    };
    before.check(stamp(file.metadata()?)?)?;
    before.check(path_stamp(path)?)?;
    Ok(index)
}

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields, rename_all_fields = "camelCase")]
enum Request {
    Clear {
        clear: bool,
    },
    Index {
        op: String,
        file_stamp: Option<String>,
        path: String,
        session_id: String,
    },
    Query {
        file_stamp: Option<String>,
        path: String,
        session_id: String,
        entry_id: String,
        message_id: String,
        leaf_entry_id: String,
    },
}

struct Cached {
    path: String,
    stamp: Stamp,
    index: Index,
}

fn respond(
    line: &[u8],
    cache: &mut Option<Cached>,
    mut stat: impl FnMut(&Path) -> io::Result<Stamp>,
    load: impl FnOnce(&Path, &Stamp) -> io::Result<Index>,
) -> io::Result<Vec<u8>> {
    // Serde also accepts positional arrays for structs. Require an object.
    if !line.trim_ascii_start().starts_with(b"{") {
        return Err(InvalidData.into());
    }
    let (path, session, status_query, file_stamp) = match serde_json::from_slice(line)? {
        Request::Clear { clear: true } => {
            *cache = None;
            return Ok(br#"{"status":"cleared"}"#.to_vec());
        }
        Request::Index {
            op,
            path,
            session_id,
            file_stamp,
        } if op == "index" => (path, session_id, None, file_stamp),
        Request::Query {
            file_stamp,
            path,
            session_id,
            entry_id,
            message_id,
            leaf_entry_id,
        } => (
            path,
            session_id,
            Some((entry_id, message_id, leaf_entry_id)),
            file_stamp,
        ),
        _ => return Err(InvalidData.into()),
    };

    // Restore the cached index only after both checks succeed. An I/O error
    // or a change during the walk also invalidates an otherwise matching hit.
    let previous = cache.take();
    let mut before = stat(Path::new(&path))?;
    if let Some(raw) = file_stamp {
        before.service = Some(cache::FileStamp::parse(&raw, &before)?);
    }
    let (current, hit) = match previous {
        Some(cached) if cached.path == path && cached.stamp == before => (cached, true),
        stale => {
            drop(stale);
            let index = load(Path::new(&path), &before)?;
            (
                Cached {
                    path,
                    stamp: before,
                    index,
                },
                false,
            )
        }
    };
    let cache_state = if hit {
        "hit"
    } else {
        current.index.reuse.label()
    };
    let response = match status_query {
        Some((entry, message, leaf)) => {
            let status = current.index.status(&session, &entry, &message, &leaf);
            Ok(serde_json::to_vec(
                &json!({"status": status, "cache": cache_state}),
            )?)
        }
        None => current.index.index_reply(&session, cache_state),
    };
    current.stamp.check(stat(Path::new(&current.path))?)?;
    if hit || current.index.can_retain() {
        *cache = Some(current);
    }
    response
}

fn worker(mut input: impl BufRead, mut output: impl Write) -> io::Result<()> {
    let mut cache = None;
    let mut line = Vec::with_capacity(MAX_REQUEST_BYTES + 2);
    loop {
        line.clear();
        let mut capped = input.by_ref().take((MAX_REQUEST_BYTES + 2) as u64);
        if capped.read_until(b'\n', &mut line)? == 0 {
            return Ok(());
        }
        if line.last() == Some(&b'\n') {
            line.pop();
            if line.last() == Some(&b'\r') {
                line.pop();
            }
        } else if line.len() > MAX_REQUEST_BYTES {
            // Drain the rest without allocating or treating fragments as requests.
            input.skip_until(b'\n')?;
        }
        let response = if line.len() > MAX_REQUEST_BYTES {
            Err(InvalidData.into())
        } else {
            respond(&line, &mut cache, path_stamp, read_file)
        };
        output.write_all(response.as_deref().unwrap_or(br#"{"status":"fallback"}"#))?;
        output.write_all(b"\n")?;
        output.flush()?;
    }
}

fn run() -> io::Result<()> {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if matches!(args.as_slice(), [mode] if mode == "--worker") {
        return worker(io::stdin().lock(), io::stdout().lock());
    }
    let [file, session, entry, message, leaf] = args.as_slice() else {
        return Err(InvalidData.into());
    };
    let path = Path::new(file);
    let status = read_file(path, &path_stamp(path)?)?.status(
        session.to_str().ok_or(InvalidData)?,
        entry.to_str().ok_or(InvalidData)?,
        message.to_str().ok_or(InvalidData)?,
        leaf.to_str().ok_or(InvalidData)?,
    );
    writeln!(io::stdout().lock(), "{status}")
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(_) => ExitCode::FAILURE,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    const HEADER: &str = r#"{"type":"session","version":3,"id":"s"}"#;
    const MESSAGE: &str =
        r#"{"type":"message","id":"a","parentId":null,"message":{"role":"user","content":"text"}}"#;

    const QUERY: &str = r#"{"path":"fixture","sessionId":"s","entryId":"a","messageId":"mnwv4gc","leafEntryId":"a"}"#;
    const CLEAR: &str = r#"{"clear":true}"#;

    fn fixture_stamp(data: &str) -> Stamp {
        Stamp {
            service: None,
            len: data.len() as u64,
            modified: SystemTime::UNIX_EPOCH,
            created: None,
            #[cfg(unix)]
            identity: (0, 1, 0, 0),
        }
    }

    fn decoded(response: io::Result<Vec<u8>>) -> Value {
        serde_json::from_slice(&response.unwrap()).unwrap()
    }

    fn query(cache: &mut Option<Cached>, line: &str, data: &str) -> Value {
        decoded(request(cache, line, data))
    }

    const INDEX: &str = r#"{"op":"index","path":"fixture","sessionId":"s"}"#;
    const V3: &str = r#"{"type":"session","version":3,"id":"s","timestamp":"t"}"#;
    const USER: &str = r#"{"type":"message","id":"a","parentId":null,"timestamp":"t","message":{"role":"user","content":"text"}}"#;

    fn request(cache: &mut Option<Cached>, line: &str, data: &str) -> io::Result<Vec<u8>> {
        respond(
            line.as_bytes(),
            cache,
            |_| Ok(fixture_stamp(data)),
            |_, _| Index::read(data.as_bytes()),
        )
    }

    #[test]
    fn status_and_index_reuse_the_same_cache_in_both_directions() {
        let data = format!("{V3}\n{USER}");
        let mut cache = None;
        let rows = json!([["a", null, 56, 102, 1]]);
        assert_eq!(query(&mut cache, QUERY, &data)["cache"], "miss");
        let hit = respond(
            INDEX.as_bytes(),
            &mut cache,
            |_| Ok(fixture_stamp(&data)),
            |_, _| panic!("status hit must include ranges"),
        );
        assert_eq!(decoded(hit), json!({"cache":"hit","rows":rows}));
        assert!(request(&mut cache, &INDEX.replace("\"s\"", "\"other\""), &data).is_err());
        query(&mut cache, CLEAR, &data);
        assert_eq!(
            query(&mut cache, INDEX, &data),
            json!({"cache":"miss","rows":rows})
        );
        assert_eq!(
            query(&mut cache, QUERY, &data),
            json!({"cache":"hit","status":"active"})
        );
    }

    #[test]
    fn projects_ordered_byte_ranges_across_branches_and_skipped_lines() {
        let mut data = format!("\u{feff}{V3}\r\n \r\ninvalid\n");
        let mut expected = vec![];
        for (id, parent, role, content, visible) in [
            ("a", None, "user", r#""私密🚀""#, 1),
            (
                "旧",
                Some("a"),
                "assistant",
                r#"[{"text":"\uD83D\uDE80"}]"#,
                1,
            ),
            ("🚀", Some("a"), "system", r#""\\udc00""#, 0),
            ("last", Some("🚀"), "toolResult", "[]", 1),
        ] {
            data.push_str("{\"id\":123,\r\n");
            let mut row = json!({"id":id,"parentId":parent,"type":"message","timestamp":"",
                "message":{"role":role,"content":null}})
            .to_string();
            row = row.replace("\"content\":null", &format!("\"content\":{content}"));
            expected.push(json!([id, parent, data.len(), row.len(), visible]));
            data.push_str(&row);
            data.push_str("\r\n");
        }
        let mut cache = None;
        data.pop(); // Last line ends in CR.
        let result = decoded(respond(
            INDEX.as_bytes(),
            &mut cache,
            |_| Ok(fixture_stamp(&data)),
            |_, _| Index::read(BufReader::with_capacity(3, data.as_bytes())),
        ));
        assert_eq!(result, json!({"cache":"miss","rows":expected}));
        let old = QUERY.replace(r#""leafEntryId":"a""#, r#""leafEntryId":"旧""#);
        assert_eq!(
            query(&mut cache, &old, &data),
            json!({"cache":"hit","status":"historical"})
        );
    }

    #[test]
    fn unsupported_projections_preserve_legacy_status() {
        for data in [
            format!("{HEADER}\n{USER}"),
            format!("{V3}\n{MESSAGE}"),
            format!("{V3}\n{USER}\n{{\"type\":\"session_info\",\"id\":\"b\",\"parentId\":\"a\",\"timestamp\":\"t\",\"name\":null}}"),
            format!("{V3}\n{}", USER.replace("\"timestamp\":\"t\"", "\"timestamp\":null")),
            format!("{}\n{USER}", V3.replace("\"timestamp\":\"t\"", "\"timestamp\":null")),
            format!("{V3}\n{USER}").replace("\"user\"", "\"custom\""),
            format!("{V3}\n{USER}").replace("\"user\"", r#"{"user":null}"#),
            format!("{V3}\n{USER}").replace(r#"{"role":"user","content":"text"}"#, r#"["user",[]]"#),
            format!("{V3}\n{USER}").replace("\"text\"", "null"),
            format!("{V3}\n{USER}").replace("\"text\"", "{}"),
            format!("{V3}\n{USER}").replace("\"text\"", r#""text","content":false"#),
            format!("{V3}\n{USER}").replace("\"text\"", r#"[{"text":"\uD800"}]"#),
            format!("{V3}\n{USER}").replace("\"text\"", r#""\udc00""#),
        ] {
            let mut cache = None;
            assert!(request(&mut cache, INDEX, &data).is_err(), "{data}");
            assert_eq!(query(&mut cache, QUERY, &data), json!({"status":"active","cache":"hit"}));
            assert!(request(&mut cache, INDEX, &data).is_err());
        }
    }

    #[test]
    fn index_rejects_duplicates_cycles_invalid_utf8_and_extra_request_fields() {
        let data = format!("{V3}\n{USER}");
        assert!(request(&mut None, INDEX, &format!("{data}\n{USER}")).is_err());
        let cycle = USER.replace("null", "\"a\"");
        assert!(request(&mut None, INDEX, &format!("{V3}\n{cycle}")).is_err());
        let mut bad = data.into_bytes();
        bad.push(0xff);
        assert!(Index::read(bad.as_slice()).is_err());
        for line in [
            INDEX.replace("index", "other"),
            INDEX.replace("}", ",\"extra\":true}"),
            INDEX.replace("\"index\"", r#"{"index":null}"#),
            INDEX.replace("\"s\"", "null"),
            INDEX.replace("\"s\"", r#""s","sessionId":"s""#),
        ] {
            assert!(respond(
                line.as_bytes(),
                &mut None,
                |_| unreachable!(),
                |_, _| unreachable!()
            )
            .is_err());
        }
    }

    #[test]
    fn index_checks_stamps_on_reload_and_after_serialization() {
        let mut cache = None;
        let data = format!("{V3}\n{USER}");
        assert_eq!(
            query(&mut cache, INDEX, V3),
            json!({"cache":"miss","rows":[]})
        );
        assert_eq!(query(&mut cache, INDEX, &data)["cache"], "miss");
        let mut stamps = [fixture_stamp(&data), fixture_stamp(V3)].into_iter();
        let result = respond(
            INDEX.as_bytes(),
            &mut cache,
            |_| Ok(stamps.next().unwrap()),
            |_, _| unreachable!(),
        );
        assert!(result.is_err());
        assert!(cache.is_none());
        assert_eq!(query(&mut cache, INDEX, V3)["rows"], json!([]));
    }

    #[test]
    fn index_limits_rows_independently_of_status() {
        let mut data = format!("{V3}\n{USER}");
        for id in 1..=MAX_CACHED_ENTRIES {
            if id == MAX_CACHED_ENTRIES {
                let response = query(&mut None, INDEX, &data);
                assert_eq!(
                    response["rows"].as_array().unwrap().len(),
                    MAX_CACHED_ENTRIES
                );
            }
            data.push('\n');
            data.push_str(&USER.replace("\"a\"", &format!("\"{id}\"")));
        }
        let index = Index::read(data.as_bytes()).unwrap();
        assert!(index.index_reply("s", "miss").is_err());
        assert_eq!(index.status("s", "a", "mnwv4gc", "a"), "historical");
    }

    #[test]
    fn index_bounds_the_escaped_wire_reply_excluding_lf() {
        let mut id = r"\u0000".repeat(170_000);
        let reply = |id: &str| {
            let data = format!("{V3}\n{}", USER.replace("\"a\"", &format!("\"{id}\"")));
            Index::read(data.as_bytes())
                .unwrap()
                .index_reply("s", "miss")
        };
        let size = reply(&id).unwrap().len();
        id.push_str(&"x".repeat(projection::MAX_REPLY_BYTES - size));
        assert_eq!(reply(&id).unwrap().len(), projection::MAX_REPLY_BYTES);
        id.push('x');
        assert!(reply(&id).is_err());
    }

    #[test]
    fn index_accepts_a_full_record_excluding_crlf() {
        let row = USER.replace(
            "text",
            &"x".repeat(MAX_RECORD_BYTES - USER.len() + "text".len()),
        );
        let data = format!("{V3}\r\n{row}\r\n");
        assert_eq!(
            query(&mut None, INDEX, &data)["rows"][0][3],
            MAX_RECORD_BYTES
        );
        let oversized = format!("{V3}\n{row} ");
        assert!(Index::read(oversized.as_bytes()).is_err());
    }

    #[test]
    fn reuses_only_the_last_path_until_clear() {
        let mut cache = None;
        let data = format!("{HEADER}\n{MESSAGE}");
        let miss = json!({"status":"active","cache":"miss"});
        assert_eq!(query(&mut cache, QUERY, &data), miss);
        for (line, status) in [
            (QUERY.to_owned(), "active"),
            (QUERY.replace("mnwv4gc", "other"), "missing"),
        ] {
            let result = respond(
                line.as_bytes(),
                &mut cache,
                |_| Ok(fixture_stamp(&data)),
                |_, _| panic!("hit attempted to read the file"),
            );
            assert_eq!(decoded(result), json!({"status":status,"cache":"hit"}));
        }
        assert_eq!(
            query(&mut cache, &QUERY.replace("fixture", "other"), &data),
            miss
        );
        assert_eq!(query(&mut cache, QUERY, &data), miss);
        assert_eq!(query(&mut cache, CLEAR, &data), json!({"status":"cleared"}));
        assert!(cache.is_none());
        assert_eq!(query(&mut cache, QUERY, &data), miss);
    }

    fn check_retention_boundary(exact: &str, over: &str, status: &str) {
        let mut cache = None;
        let miss = json!({"status":status,"cache":"miss"});
        assert_eq!(query(&mut cache, QUERY, exact), miss);
        assert_eq!(
            query(&mut cache, QUERY, exact),
            json!({"status":status,"cache":"hit"})
        );
        for _ in 0..2 {
            assert_eq!(query(&mut cache, QUERY, over), miss);
            assert!(cache.is_none());
        }
    }

    fn append_custom(data: &mut String, id: usize, parent: &str) {
        use std::fmt::Write;
        write!(
            data,
            "\n{{\"type\":\"custom\",\"id\":\"{id}\",\"parentId\":\"{parent}\"}}"
        )
        .unwrap();
    }

    #[test]
    fn retains_at_most_the_entry_limit_including_non_messages() {
        let mut data = format!("{HEADER}\n{MESSAGE}");
        for id in 1..MAX_CACHED_ENTRIES {
            append_custom(&mut data, id, "a");
        }
        let boundary = data.len();
        append_custom(&mut data, MAX_CACHED_ENTRIES, "a");
        check_retention_boundary(&data[..boundary], &data, "active");
    }

    #[test]
    fn retains_at_most_the_utf16_limit_including_parent_session_and_leaf() {
        // Session s, keys a and 1, and leaf 1 use four units. Each 🚀 uses two.
        let mut parent = "🚀".repeat((MAX_CACHED_UNITS - 4) / 2);
        let mut data = format!("{HEADER}\n{MESSAGE}");
        let mut over = data.clone();
        append_custom(&mut data, 1, &parent);
        parent.push('x');
        append_custom(&mut over, 1, &parent);
        check_retention_boundary(&data, &over, "historical");
    }

    #[test]
    fn falls_back_when_identifiers_exhaust_the_read_limit() {
        let mut data = HEADER.to_owned();
        let parent = "x".repeat(MAX_RECORD_BYTES / 2);
        for id in 0..MAX_INDEX_METADATA_BYTES / parent.len() {
            append_custom(&mut data, id, &parent);
        }
        assert!(Index::read(data.as_bytes()).is_err());
    }

    #[test]
    fn reloads_after_append_truncation_and_replacement() {
        let mut cache = None;
        let data = format!("{HEADER}\n{MESSAGE}");
        let appended = format!("{data}\n{{\"type\":\"message\",\"id\":\"b\",\"parentId\":null}}");
        let miss = json!({"status":"active","cache":"miss"});
        assert_eq!(query(&mut cache, QUERY, &data), miss);
        assert_eq!(
            query(&mut cache, QUERY, &appended),
            json!({"status":"historical","cache":"miss"})
        );
        assert_eq!(
            query(&mut cache, QUERY, HEADER),
            json!({"status":"missing","cache":"miss"})
        );
        assert_eq!(query(&mut cache, QUERY, &data), miss);

        let replacement = data.replace("\"a\"", "\"b\"");
        assert_eq!(data.len(), replacement.len());
        let result = respond(
            QUERY.as_bytes(),
            &mut cache,
            |_| {
                Ok(Stamp {
                    created: Some(SystemTime::UNIX_EPOCH),
                    ..fixture_stamp(&replacement)
                })
            },
            |_, _| Index::read(replacement.as_bytes()),
        );
        assert_eq!(decoded(result), json!({"status":"missing","cache":"miss"}));
    }

    #[test]
    fn drops_the_index_when_the_path_changes_during_a_miss_or_hit() {
        let mut cache = None;
        let data = format!("{HEADER}\n{MESSAGE}");
        for hit in [false, true] {
            if hit {
                query(&mut cache, QUERY, &data);
            }
            let mut stamps = [fixture_stamp(&data), fixture_stamp(HEADER)].into_iter();
            let result = respond(
                QUERY.as_bytes(),
                &mut cache,
                |_| Ok(stamps.next().unwrap()),
                |_, _| Index::read(data.as_bytes()),
            );
            assert!(result.is_err());
            assert!(cache.is_none());
        }
    }

    #[test]
    fn worker_recovers_after_malformed_and_oversized_requests() {
        let mut input = Vec::new();
        let mut expected = String::new();
        for bad in [
            b"\xff".as_slice(),
            b"",
            b"{",
            b"{\"path\":\"private\"}",
            b"{\"clear\":false}",
            b"{\"clear\":true,\"unexpected\":0}",
            b"[true]",
            &[b'x'; MAX_REQUEST_BYTES * 2],
        ] {
            input.extend_from_slice(bad);
            input.push(b'\n');
            expected.push_str("{\"status\":\"fallback\"}\n");
        }
        input.resize(input.len() + MAX_REQUEST_BYTES + 1 - CLEAR.len(), b' ');
        writeln!(input, "{CLEAR}\r").unwrap();
        expected.push_str("{\"status\":\"fallback\"}\n");
        input.resize(input.len() + MAX_REQUEST_BYTES - CLEAR.len(), b' ');
        writeln!(input, "{CLEAR}\r").unwrap();
        expected.push_str("{\"status\":\"cleared\"}\n");
        input.extend_from_slice(CLEAR.as_bytes());
        expected.push_str("{\"status\":\"cleared\"}\n");
        let mut output = Vec::new();
        worker(BufReader::with_capacity(7, input.as_slice()), &mut output).unwrap();
        assert_eq!(output, expected.as_bytes());
    }

    #[test]
    fn matches_utf16_and_wrapping_js_ids() {
        assert_eq!(message_id("s", 0), "mnwv4gc");
        assert_eq!(message_id("会话🚀", 1), "mvwvyts");
        assert_eq!(message_id("会话🚀", MAX_ENTRIES - 1), "mwf6k4m");
    }

    #[test]
    fn counts_all_entries_and_tests_the_requested_leaf_on_the_active_path() {
        let data = format!(
            r#"{HEADER}
{{"type":"custom","id":"meta","parentId":null}}
{{"type":"message","id":"a","parentId":"meta"}}
{{"type":"label","id":"old","parentId":"a"}}
{{"type":"message","id":"b","parentId":"a"}}
{{"type":"session_info","id":"last","parentId":"b"}}"#
        );
        let index = Index::read(data.as_bytes()).unwrap();
        assert_eq!(index.status("s", "a", "ml5gf67", "old"), "historical");
        assert_eq!(index.status("s", "a", "ml5gf67", "a"), "active");
        assert_eq!(index.status("s", "a", "ml5gf67", "b"), "active");
        assert_eq!(index.status("s", "b", "mfmn0lx", "last"), "active");
        assert_eq!(index.status("s", "b", "mfmn0lx", "old"), "missing");
        assert_eq!(index.status("s", "a", "ml5gf67", "absent"), "missing");
        assert_eq!(index.status("s", "absent", "ml5gf67", "last"), "missing");
        assert_eq!(index.status("s", "a", "mnwv4gc", "last"), "missing");
        assert_eq!(index.status("s", "meta", "mnwv4gc", "last"), "missing");
        assert_eq!(index.status("f", "a", "mjhit0c", "last"), "missing");
    }

    #[test]
    fn skips_broken_and_blank_lines_across_small_buffers() {
        let data = format!("\u{feff}{HEADER}\r\n \t\ninvalid\r\n{{\"id\":123,\n{MESSAGE}");
        let index = Index::read(BufReader::with_capacity(3, data.as_bytes())).unwrap();
        assert_eq!(index.status("s", "a", "mnwv4gc", "a"), "active");
        assert_eq!(
            Index::read(HEADER.as_bytes())
                .unwrap()
                .status("s", "a", "mnwv4gc", "a"),
            "missing"
        );
    }

    #[test]
    fn accepts_orphans_and_resolves_forward_references() {
        let data = format!(
            r#"{HEADER}
{{"type":"custom","id":"x","parentId":"a"}}
{{"type":"message","id":"a","parentId":"absent"}}"#
        );
        let index = Index::read(data.as_bytes()).unwrap();
        assert_eq!(index.status("s", "a", "ml5gf67", "x"), "historical");
    }

    #[test]
    fn falls_back_for_unusable_metadata() {
        for data in [
            "",
            MESSAGE,
            "{}",
            r#"{"type":"session","version":2,"id":"s"}"#,
        ] {
            assert!(Index::read(data.as_bytes()).is_err());
        }
        for row in [
            HEADER,
            MESSAGE,
            "null",
            "[]",
            r#"{"type":"message","id":"x"}"#,
            r#"{"type":"message","id":"x","parentId":5}"#,
            r#"{"type":"message","id":"x","id":"y","parentId":null}"#,
            r#"{"type":"message","id":"","parentId":null}"#,
            r#"{"type":"custom","id":"x","parentId":"x"}"#,
        ] {
            assert!(Index::read(format!("{HEADER}\n{MESSAGE}\n{row}").as_bytes()).is_err());
        }
    }

    #[test]
    fn detects_cycles_outside_the_active_branch() {
        let data = format!(
            r#"{HEADER}
{{"type":"custom","id":"x","parentId":"y"}}
{{"type":"custom","id":"y","parentId":"x"}}
{MESSAGE}"#
        );
        assert!(Index::read(data.as_bytes()).is_err());
    }

    #[test]
    fn limits_even_unterminated_or_malformed_records() {
        let exact = format!("{HEADER}\n{}\r\n", " ".repeat(MAX_RECORD_BYTES));
        assert!(Index::read(exact.as_bytes()).is_ok());
        let mut bytes = io::repeat(b'x').take((MAX_RECORD_BYTES * 2) as u64);
        assert!(Index::read(BufReader::with_capacity(32, &mut bytes)).is_err());
        assert!(bytes.limit() > 0);
    }
}
