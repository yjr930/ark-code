//! Optional, bounded metadata snapshots in a trusted service-private directory.
//! Each file identity maps to one of 16 slots. A collision merely evicts a slot.
//! The slot contains no paths, titles, content, tool arguments or summaries.

use super::{
    path_stamp, projection::Kind, stamp, Index, Stamp, MAX_CACHED_ENTRIES, MAX_RECORD_BYTES,
};
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{self, BufReader, ErrorKind::InvalidData, Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

const MAX_BYTES: usize = 2 * 1024 * 1024;
const SLOTS: u64 = 16;

#[derive(Default)]
pub(super) enum Reuse {
    #[default]
    Miss,
    Hit,
    Append,
}

impl Reuse {
    pub fn label(&self) -> &'static str {
        match self {
            Self::Miss => "miss",
            Self::Hit => "hit",
            Self::Append => "append",
        }
    }
}

// The service obtains these values with stat({bigint:true}) and checks them
// again after the reply. Never infer identity from file length or mtime.
#[derive(Serialize, Deserialize, PartialEq, Eq, Clone, Copy)]
pub(super) struct FileStamp {
    dev: u64,
    ino: u64,
    size: u64,
    ctime: i64,
    mtime: i64,
    birthtime: i64,
}

impl FileStamp {
    pub fn parse(raw: &str, native: &Stamp) -> io::Result<Self> {
        let parts: Vec<_> = raw.split(':').collect();
        let [dev, ino, size, ctime, mtime, birthtime] = parts.as_slice() else {
            return Err(InvalidData.into());
        };
        let value = Self {
            dev: dev.parse().map_err(|_| InvalidData)?,
            ino: ino.parse().map_err(|_| InvalidData)?,
            size: size.parse().map_err(|_| InvalidData)?,
            ctime: ctime.parse().map_err(|_| InvalidData)?,
            mtime: mtime.parse().map_err(|_| InvalidData)?,
            birthtime: birthtime.parse().map_err(|_| InvalidData)?,
        };
        let modified = native
            .modified
            .duration_since(SystemTime::UNIX_EPOCH)
            .map_err(|_| InvalidData)?;
        if value.ino == 0 || value.size != native.len || modified.as_nanos() != value.mtime as u128
        {
            return Err(InvalidData.into());
        }
        #[cfg(unix)]
        if value.dev != native.identity.0 || value.ino != native.identity.1 {
            return Err(InvalidData.into());
        }
        Ok(value)
    }

    fn identity(self) -> (u64, u64, i64) {
        (self.dev, self.ino, self.birthtime)
    }
}

// Standard-library fingerprints are cache invalidation hints within this
// private directory. Changes to DefaultHasher across Rust versions cause misses.
fn fingerprint(data: impl Hash) -> u64 {
    let mut state = DefaultHasher::new();
    data.hash(&mut state);
    state.finish()
}

#[derive(Default)]
struct Prefix {
    state: DefaultHasher,
    last: Option<u8>,
}

impl Write for Prefix {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if let Some(last) = buf.last() {
            self.state.write(buf);
            self.last = Some(*last);
        }
        Ok(buf.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

struct Tee<'a, R>(R, &'a mut Prefix);
impl<R: Read> Read for Tee<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.0.read(buf)?;
        self.1.write_all(&buf[..n])?;
        Ok(n)
    }
}

// A bounded binary envelope covers the exact serialized metadata, including
// the complete stamp and prefix fingerprint. A torn or mixed write is a miss.
#[derive(Serialize)]
struct Snapshot<'a> {
    stamp: &'a Stamp,
    prefix: u64,
    index: &'a Index,
}

#[derive(Deserialize)]
struct Saved {
    stamp: Stamp,
    prefix: u64,
    index: Index,
}

impl Saved {
    fn valid(&self, current: FileStamp) -> bool {
        let Some(stored) = self.stamp.service else {
            return false;
        };
        let index = &self.index;
        let Some(ranges) = &index.ranges else {
            return false;
        };
        if stored.identity() != current.identity()
            || stored.size != self.stamp.len
            || stored.size > current.size
            || index.session.is_empty()
            || ranges.is_empty()
            || index.header_end > MAX_RECORD_BYTES as u64 + 2
            || ranges[0].offset != index.header_end
            || ranges.len() > MAX_CACHED_ENTRIES
            || ranges.len() != index.entries.len()
            || !index.can_retain()
        {
            return false;
        }
        // Check bounds and ordinal uniqueness before indexing or walking a
        // parent chain. Only contiguous files can produce saved projections.
        let mut end = 0;
        for r in ranges {
            if r.offset <= end
                || (end != 0 && r.offset - end > 2)
                || r.length == 0
                || r.length as usize > MAX_RECORD_BYTES
                || r.offset > stored.size
                || u64::from(r.length) > stored.size - r.offset
                || r.visible > 1
                || matches!(r.kind, Kind::Metadata | Kind::SessionInfo) && r.visible != 0
                || r.kind == Kind::Compaction && r.visible != 1
            {
                return false;
            }
            end = r.offset + u64::from(r.length);
        }
        if stored.size - end > 2 {
            return false;
        }
        let mut seen = vec![false; ranges.len()];
        for (id, entry) in &index.entries {
            if id.is_empty()
                || entry.parent.as_deref() == Some("")
                || entry.order >= seen.len()
                || seen[entry.order]
                || entry.is_message != (ranges[entry.order].kind == Kind::Message)
                || (entry.order + 1 == ranges.len() && id != &index.leaf)
            {
                return false;
            }
            seen[entry.order] = true;
        }
        index.check_cycles().is_ok()
    }
}

pub(super) struct Slot(PathBuf);

impl Slot {
    pub fn open(before: &Stamp) -> Option<Self> {
        let service = before.service?;
        let directory = PathBuf::from(std::env::var_os("ARKCODE_RUST_INDEX_DIR")?);
        if !directory.is_absolute() {
            return None;
        }
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.recursive(true).create(&directory).ok()?;
        let meta = directory.symlink_metadata().ok()?;
        if !meta.is_dir() {
            return None;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if meta.permissions().mode() & 0o077 != 0 {
                return None;
            }
        }
        let slot = fingerprint(service.identity()) % SLOTS;
        Some(Self(
            directory.join(format!("session-index-v1-{slot:02}.bin")),
        ))
    }

    fn load(&self, service: FileStamp) -> Option<Saved> {
        let meta = self.0.symlink_metadata().ok()?;
        if !meta.is_file() || meta.len() > MAX_BYTES as u64 {
            return None;
        }
        let mut bytes = Vec::new();
        File::open(&self.0)
            .ok()?
            .take(MAX_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
            .ok()?;
        if bytes.len() > MAX_BYTES {
            return None;
        }
        let (tag, payload) = bytes.split_at_checked(8)?;
        if fingerprint(payload).to_le_bytes() != tag {
            return None;
        }
        let saved: Saved = serde_json::from_slice(payload).ok()?;
        saved.valid(service).then_some(saved)
    }

    fn store(&self, snapshot: Snapshot<'_>) -> io::Result<()> {
        let payload = serde_json::to_vec(&snapshot)?;
        if payload.len() + 8 > MAX_BYTES {
            return Ok(());
        }
        // Reserve one staging path per slot; concurrent writers can safely
        // decline publication. Never truncate a path provided by another process.
        let staging = self.0.with_extension("pending");
        let mut options = File::options();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        // A worker may have been killed while publishing. Move at most one
        // abandoned staging file aside per slot, keeping live writers intact.
        if staging.symlink_metadata().is_ok_and(|m| m.is_file()) {
            let old = File::open(&staging)?;
            old.try_lock().map_err(io::Error::from)?;
            fs::rename(&staging, self.0.with_extension("interrupted"))?;
        }
        let mut file = options.open(&staging)?;
        file.try_lock().map_err(io::Error::from)?;
        file.write_all(&fingerprint(payload.as_slice()).to_le_bytes())?;
        file.write_all(&payload)?;
        file.flush()?;
        fs::rename(staging, &self.0)
    }

    pub fn read(&self, file: &mut File, path: &Path, before: &Stamp) -> io::Result<Index> {
        let mut digest = Prefix::default();
        let mut start = 0;
        let mut index = Index::empty();
        if let Some(mut saved) = before.service.and_then(|stamp| self.load(stamp)) {
            if &saved.stamp == before {
                saved.index.reuse = Reuse::Hit;
                return Ok(saved.index);
            }
            let len = saved.stamp.len;
            // Re-read every byte of a growing prefix, not just the head and
            // tail. Parse only new records. A partial final line needs a full
            // scan unless the next byte completes its line delimiter.
            if len < before.len
                && io::copy(&mut file.take(len), &mut digest)? == len
                && digest.state.finish() == saved.prefix
            {
                if digest.last == Some(b'\n') {
                    start = len;
                } else {
                    let mut next = [0];
                    file.read_exact(&mut next)?;
                    if next == [b'\n'] {
                        digest.write_all(&next)?;
                        start = len + 1;
                    }
                }
            }
            if start > 0 {
                index = saved.index;
                index.reuse = Reuse::Append;
            } else {
                file.rewind()?;
                digest = Prefix::default();
            }
        }
        let mut bounded = file.take(before.len - start);
        let result = index.extend(BufReader::new(Tee(&mut bounded, &mut digest)), start)?;
        if bounded.limit() != 0 || result.skipped {
            return Err(InvalidData.into());
        }
        before.check(stamp(file.metadata()?)?)?;
        before.check(path_stamp(path)?)?;
        if result.ranges.is_some() && !result.entries.is_empty() && result.can_retain() {
            let _ = self.store(Snapshot {
                stamp: before,
                prefix: digest.state.finish(),
                index: &result,
            });
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> (Saved, FileStamp) {
        let raw = concat!(
            "{\"type\":\"session\",\"version\":3,\"id\":\"s\",\"timestamp\":\"t\"}\n",
            "{\"type\":\"session_info\",\"id\":\"a\",\"parentId\":null,\"timestamp\":\"t\"}\n",
            "{\"type\":\"custom\",\"customType\":\"x\",\"id\":\"b\",\"parentId\":\"a\",\"timestamp\":\"t\"}\n"
        );
        let service = FileStamp {
            dev: 1,
            ino: 2,
            size: raw.len() as u64,
            ctime: 1,
            mtime: 1,
            birthtime: 1,
        };
        let stamp = Stamp {
            service: Some(service),
            len: service.size,
            modified: SystemTime::UNIX_EPOCH,
            created: None,
            #[cfg(unix)]
            identity: (1, 2, 0, 1),
        };
        let index = Index::read(raw.as_bytes()).unwrap();
        (
            Saved {
                stamp,
                prefix: 0,
                index,
            },
            service,
        )
    }

    #[test]
    fn rejects_invalid_offsets_and_ordinals_before_following_parent_links() {
        let (saved, service) = fixture();
        assert!(saved.valid(service));
        assert!(!saved.valid(FileStamp { ino: 3, ..service }));
        let corruptions: &[fn(&mut Index)] = &[
            |i| i.ranges.as_mut().unwrap()[0].offset = 1,
            |i| i.ranges.as_mut().unwrap()[1].offset = u64::MAX,
            |i| i.ranges.as_mut().unwrap()[1].length = 0,
            |i| i.ranges.as_mut().unwrap()[0].visible = 1,
            |i| i.entries.get_mut("a").unwrap().order = 1,
            |i| i.entries.get_mut("a").unwrap().order = usize::MAX,
            |i| i.entries.get_mut("a").unwrap().parent = Some("b".to_owned()),
            |i| i.leaf = "a".to_owned(),
        ];
        for corrupt in corruptions {
            let (mut bad, _) = fixture();
            corrupt(&mut bad.index);
            assert!(!bad.valid(service));
        }
    }
}
