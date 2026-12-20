//! Read-only connectors. Only the local operator can select a root or a
//! repository. Event fields are never interpreted as addresses or commands.
mod exports;
mod git;
mod profile;
pub use profile::{Binding, Connection, bindings, validate_suite};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::Read,
    path::{Component, Path, PathBuf},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fault {
    Offline,
    Invalid,
    Denied,
    Integrity,
}
pub type Result<T> = std::result::Result<T, Fault>;

pub struct Page {
    pub items: Vec<Value>,
    pub rejects: Vec<String>,
    pub cursor: String,
    pub more: bool,
}
impl Binding {
    pub fn fetch(&self, cursor: &str) -> Result<Page> {
        let path = local(&self.root, &self.source.path)?;
        if self.source.kind == "git" {
            git::fetch(&self.source, &path, cursor)
        } else {
            exports::fetch(self, &path, cursor)
        }
    }
}

fn hash(s: &str) -> String {
    format!("{:x}", Sha256::digest(s.as_bytes()))
}
fn relative(p: &Path) -> bool {
    !p.as_os_str().is_empty()
        && p.components().all(|c| matches!(c, Component::Normal(_)))
        && p.to_str()
            .is_some_and(|s| !s.contains(':') && !s.starts_with(['/', '\\']))
}
fn local(root: &Path, p: &Path) -> Result<PathBuf> {
    if !relative(p) {
        return Err(Fault::Denied);
    }
    let base = root.canonicalize().map_err(|_| Fault::Offline)?;
    let path = base.join(p).canonicalize().map_err(|_| Fault::Offline)?;
    if !path.starts_with(&base) {
        return Err(Fault::Denied);
    }
    Ok(path)
}
fn read(path: &Path) -> Result<Vec<u8>> {
    const MAX: u64 = 16 * 1024 * 1024;
    let f = File::open(path).map_err(|_| Fault::Offline)?;
    if !f.metadata().is_ok_and(|m| m.is_file() && m.len() <= MAX) {
        return Err(Fault::Invalid);
    }
    let mut bytes = Vec::new();
    f.take(MAX + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| Fault::Offline)?;
    if bytes.len() as u64 > MAX {
        return Err(Fault::Invalid);
    }
    Ok(bytes)
}
fn field<'a>(v: &'a Value, k: &str) -> Result<&'a str> {
    v[k].as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= 512 && !s.chars().any(char::is_control))
        .ok_or(Fault::Invalid)
}
pub fn keys(message: &str) -> Vec<String> {
    let mut keys = std::collections::BTreeSet::new();
    for (i, _) in message.match_indices('-') {
        let left = message[..i]
            .rsplit(|c: char| !c.is_alphanumeric() && c != '_')
            .next()
            .unwrap_or_default();
        let right = message[i + 1..]
            .split(|c: char| !c.is_alphanumeric() && c != '_')
            .next()
            .unwrap_or_default();
        if (2..=10).contains(&left.len())
            && left.as_bytes()[0].is_ascii_uppercase()
            && left
                .bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
            && !right.starts_with('0')
            && right.bytes().all(|b| b.is_ascii_digit())
            && right.parse::<i64>().is_ok()
        {
            keys.insert(format!("{left}-{right}"));
        }
    }
    keys.into_iter().collect()
}
fn oid(v: &str) -> bool {
    matches!(v.len(), 40 | 64)
        && v.bytes().all(|b| b.is_ascii_hexdigit())
        && v.bytes().any(|b| b != b'0')
}
fn git_source(instance: &str, repo: &str, id: &str) -> Result<Value> {
    if !oid(id) {
        return Err(Fault::Invalid);
    }
    Ok(
        json!({"kind":"git","instance":instance,"repository":repo,"oid":id.to_ascii_lowercase(),"format":if id.len()==40{"sha1"}else{"sha256"}}),
    )
}
