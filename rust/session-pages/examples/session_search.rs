//! Opt-in Session search prefilter. A worker serves one search, one JSON line per batch.
//! Reply: [sequence, [null | [isSubagent, [[ordinal, byteOffset, byteLength], ...]], ...]].
//! null requests the SDK path for that file. Never serialize message data back to Node.
#![forbid(unsafe_code)]

use serde_json::Value;
use std::collections::HashMap;
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Write};

const MAX_REQUEST: u64 = 64 * 1024;
const MAX_FILE: u64 = 8 * 1024 * 1024;
const MAX_ENTRIES: usize = 65_536;
const MAX_ROWS: usize = 8192;

type Row = (usize, usize, usize);
type ResultRows = (bool, Vec<Row>);

struct Query<'a> {
    word: &'a str,
    user: bool,
    assistant: bool,
    tools: bool,
    subagent: bool,
}

impl<'a> Query<'a> {
    fn parse(request: &'a Value) -> Option<Self> {
        let filters = &request["filters"];
        // Node already trimmed and lowercased the query. Block separators and collapsed
        // whitespace always contain a space, so one non-space word must occur intact.
        let word = request["query"]
            .as_str()?
            .split(' ')
            .max_by_key(|s| s.len())?;
        if word.is_empty() {
            return None;
        }
        Some(Self {
            word,
            user: filters["includeUser"].as_bool()?,
            assistant: filters["includeAssistant"].as_bool()?,
            tools: filters["includeToolCalls"].as_bool()?,
            subagent: filters["includeSubagent"].as_bool()?,
        })
    }

    fn possible(&self, text: &str) -> bool {
        // Only prune strings whose JS lowercase operation is known exactly. This
        // admits e.g. dotted I, final sigma, and characters from newer ICU tables.
        if !text.is_ascii()
            && text
                .chars()
                .any(|c| !c.is_ascii() && !('\u{3400}'..='\u{9fff}').contains(&c))
        {
            return true;
        }
        text.to_ascii_lowercase().contains(self.word)
    }

    // The subagent origin can occur later, even outside the selected branch.
    // Keep independent possibilities for an ordinary and a subagent session.
    fn candidates(&self, entry: &Value) -> Option<(bool, bool)> {
        let skip = Some((false, false));
        let summary = |text: &str| {
            // Empty summary messages can fall back to their content in TypeScript.
            let possible = text.is_empty() || self.possible(text);
            Some((self.tools && possible, self.subagent && possible))
        };
        match entry["type"].as_str()? {
            "message" => {
                let message = &entry["message"];
                let role = message["role"].as_str()?;
                let (regular, subagent) = match role {
                    "user" => (self.user, self.subagent),
                    "assistant" => (self.assistant, self.subagent),
                    "toolResult" => (self.tools && message["toolName"] != "subagent", false),
                    "compactionSummary" | "branchSummary" => {
                        return summary(message["summary"].as_str()?);
                    }
                    "system" | "custom" if has_content(message) => return skip,
                    "bashExecution"
                        if message["command"].is_string() && message["output"].is_string() =>
                    {
                        return skip
                    }
                    _ => return None,
                };
                let mut possible = false;
                let mut tool = false;
                match &message["content"] {
                    Value::String(s) => possible = (regular || subagent) && self.possible(s),
                    Value::Array(blocks) => {
                        for block in blocks {
                            match block["type"].as_str()? {
                                "text" => {
                                    let text = block["text"].as_str()?;
                                    if !possible && (regular || subagent) {
                                        possible = self.possible(text);
                                    }
                                }
                                "toolCall" if role == "assistant" => {
                                    // JS Object.values ordering and Number.toString are authoritative.
                                    let name = block["name"].as_str()?;
                                    block.get("arguments")?;
                                    tool |= self.tools && name != "subagent";
                                }
                                "thinking" if role == "assistant" => {
                                    block["thinking"].as_str()?;
                                }
                                _ => {}
                            }
                        }
                    }
                    _ => return None,
                }
                Some((tool || (regular && possible), subagent && possible))
            }
            "compaction" => {
                if let Some(system) = entry.get("systemMessage") {
                    if system["role"] != "system" || !has_content(system) {
                        return None;
                    }
                }
                summary(entry["summary"].as_str()?)
            }
            "branch_summary" => summary(entry["summary"].as_str()?),
            "custom_message" if has_content(entry) => skip,
            "context_edit"
                if entry
                    .get("replacement")
                    .is_some_and(|v| v.is_null() || has_content(v)) =>
            {
                skip
            }
            "custom"
            | "session_info"
            | "label"
            | "model_change"
            | "thinking_level_change"
            | "usage" => skip,
            _ => None,
        }
    }
}

fn has_content(value: &Value) -> bool {
    value["content"].is_string()
        || value["content"]
            .as_array()
            .is_some_and(|blocks| blocks.iter().all(Value::is_object))
}

struct Entry {
    parent: Option<usize>,
    offset: usize,
    length: usize,
    candidates: (bool, bool),
}

fn scan(reader: impl BufRead, size: u64, session_id: &str, query: &Query) -> Option<ResultRows> {
    let mut ids = HashMap::new();
    let mut entries = Vec::new();
    let mut is_subagent = false;
    let mut header = false;
    let mut offset = 0;
    let mut bytes = Vec::new();
    let mut reader = reader.take(size + 1);
    loop {
        bytes.clear();
        let length = reader.read_until(b'\n', &mut bytes).ok()?;
        if length == 0 {
            break;
        }
        let start = offset;
        offset += length;
        // The SDK repairs unterminated files and migrates older versions on open.
        if bytes.pop() != Some(b'\n') {
            return None;
        }
        if bytes.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        // Avoid expanding a dense, multi-megabyte JSON array into millions of Values.
        if bytes.len() > 128 * 1024 && bytes.iter().filter(|&&b| b == b',').count() > 65_536 {
            return None;
        }
        let entry: Value = serde_json::from_slice(&bytes).ok()?;
        let id = entry["id"].as_str()?;
        if id.is_empty() || !entry["timestamp"].is_string() {
            return None;
        }
        if !header {
            if entry["type"] != "session" || entry["version"] != 3 || id != session_id {
                return None;
            }
            header = true;
            continue;
        }
        let parent = match entry.get("parentId")? {
            Value::Null => None,
            Value::String(parent) => Some(*ids.get(parent)?),
            _ => return None,
        };
        if entries.len() >= MAX_ENTRIES || ids.insert(id.to_owned(), entries.len()).is_some() {
            return None;
        }
        is_subagent |= entry["type"] == "custom" && entry["customType"] == "pi-ark.subagent-origin";
        entries.push(Entry {
            parent,
            offset: start,
            length: bytes.len(),
            candidates: query.candidates(&entry)?,
        });
    }
    if !header || offset as u64 != size {
        return None;
    }
    let mut rows = Vec::new();
    let mut leaf = entries.len().checked_sub(1);
    while let Some(ordinal) = leaf {
        let entry = &entries[ordinal];
        let (ordinary, subagent) = entry.candidates;
        let possible = if is_subagent { subagent } else { ordinary };
        if possible {
            if rows.len() >= MAX_ROWS {
                return None;
            }
            rows.push((ordinal, entry.offset, entry.length));
        }
        leaf = entry.parent;
    }
    rows.reverse();
    Some((is_subagent, rows))
}

fn scan_file(file: &Value, query: &Query) -> Option<ResultRows> {
    let size = file["size"].as_u64()?;
    let input = File::open(file["path"].as_str()?).ok()?;
    let metadata = input.metadata().ok()?;
    if !metadata.is_file() || size > MAX_FILE || size != metadata.len() {
        return None;
    }
    scan(
        BufReader::with_capacity(64 * 1024, input),
        size,
        file["id"].as_str()?,
        query,
    )
}

// Match the service's batch width. Keep small batches serial to avoid thread
// startup overhead; collect in request order regardless of scan completion order.
fn scan_batch(files: &[Value], query: &Query) -> Vec<Option<ResultRows>> {
    if files.len() < 2
        || !files
            .iter()
            .any(|file| file["size"].as_u64().unwrap_or(0) >= 256 * 1024)
    {
        return files.iter().map(|file| scan_file(file, query)).collect();
    }
    std::thread::scope(|scope| {
        let pending: Vec<_> = files[1..]
            .iter()
            .map(|file| scope.spawn(|| scan_file(file, query)))
            .collect();
        let mut results = vec![scan_file(&files[0], query)];
        results.extend(pending.into_iter().map(|task| task.join().ok().flatten()));
        results
    })
}

fn main() -> io::Result<()> {
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    loop {
        let mut bytes = Vec::new();
        input
            .by_ref()
            .take(MAX_REQUEST)
            .read_until(b'\n', &mut bytes)?;
        if bytes.last() != Some(&b'\n') {
            return Ok(());
        }
        let request: Value = serde_json::from_slice(&bytes)?;
        let (Some(seq), Some(query), Some(files)) = (
            request["seq"].as_u64(),
            Query::parse(&request),
            request["files"].as_array(),
        ) else {
            return Ok(());
        };
        if files.len() > 4 {
            return Ok(());
        }
        let results = scan_batch(files, &query);
        serde_json::to_writer(&mut output, &(seq, results))?;
        output.write_all(b"\n")?;
        output.flush()?;
    }
}
