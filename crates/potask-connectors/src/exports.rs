use super::*;
use profile::{valid_branch, valid_id};

fn id<'a>(v: &'a Value, k: &str) -> Result<&'a str> {
    let s = field(v, k)?;
    if valid_id(s) {
        Ok(s)
    } else {
        Err(Fault::Invalid)
    }
}
fn number(v: &Value, k: &str) -> Result<i64> {
    v[k].as_i64().filter(|n| *n > 0).ok_or(Fault::Invalid)
}
fn lode(instance: &str, depot: &str, v: &Value) -> Result<Value> {
    if v.get("shelf_id").is_some() {
        if v.get("revision").is_some() {
            return Err(Fault::Invalid);
        }
        return Ok(
            json!({"kind":"lode","instance":instance,"depot":depot,"shelf_id":id(v,"shelf_id")?,"version":number(v,"version")?}),
        );
    }
    let branch = field(v, "branch")?;
    if !valid_branch(branch) {
        return Err(Fault::Invalid);
    }
    Ok(
        json!({"kind":"lode","instance":instance,"depot":depot,"branch":branch,"revision":number(v,"revision")?}),
    )
}
fn digest_file(path: &Path, size: u64, sha: &str) -> Result<()> {
    let mut f = File::open(path).map_err(|_| Fault::Offline)?;
    if !f.metadata().is_ok_and(|m| m.is_file() && m.len() == size) {
        return Err(Fault::Integrity);
    }
    let mut digest = Sha256::new();
    let count = std::io::copy(&mut f, &mut digest).map_err(|_| Fault::Offline)?;
    if size != count || format!("{:x}", digest.finalize()) != sha {
        return Err(Fault::Integrity);
    }
    Ok(())
}
fn package(b: &Binding, v: &Value) -> Result<Value> {
    let src = &b.source;
    let pkg = &v["package"];
    let name = field(pkg, "name")?;
    if name.contains(['/', '\\', ':']) {
        return Err(Fault::Invalid);
    }
    let size = pkg["size"].as_u64().ok_or(Fault::Invalid)?;
    let sha = field(pkg, "sha256")?.to_ascii_lowercase();
    let file = local(&b.root, Path::new(field(pkg, "file")?))?;
    digest_file(&file, size, &sha)?;
    let mut sources = vec![];
    let mut complete = true;
    for s in v["sources"].as_array().into_iter().flatten() {
        let parsed = match s["kind"].as_str() {
            Some("git") => {
                (|| git_source(id(s, "instance")?, id(s, "repository")?, field(s, "oid")?))()
            }
            Some("lode") if s.get("shelf_id").is_none() => {
                (|| lode(id(s, "instance")?, id(s, "depot")?, s))()
            }
            _ => Err(Fault::Invalid),
        };
        match parsed {
            Ok(item)
                if !sources
                    .iter()
                    .any(|a: &Value| a["instance"] == item["instance"]) =>
            {
                sources.push(item)
            }
            _ => complete = false,
        }
    }
    let mut item = json!({"origin":"smelter","instance":src.instance,"project":src.project,
        "external_id":id(v,"id")?,"run_id":id(v,"run_id")?,"platform":field(v,"platform")?,
        "package":{"name":name,"size":size,"sha256":sha},"sources":sources});
    for k in [
        "attempt_id",
        "pipeline_id",
        "channel_at_selection",
        "lineage",
    ] {
        if v.get(k).is_some_and(|s| !s.is_null()) {
            let s = field(v, k)?;
            if s.len() > 128 {
                return Err(Fault::Invalid);
            }
            item[k] = json!(s);
        }
    }
    if v.get("sequence").is_some() {
        item["sequence"] = json!(number(v, "sequence")?)
    }
    item["quality"] = json!(
        if complete && !sources.is_empty() && item["attempt_id"].is_string() {
            "confirmed"
        } else {
            "missing"
        }
    );
    Ok(item)
}
fn event(src: &Connection, v: &Value) -> Result<Value> {
    let stamp = field(v, "occurred_at")?;
    chrono::DateTime::parse_from_rfc3339(stamp).map_err(|_| Fault::Invalid)?;
    let mut item = json!({"instance":src.instance,"project":src.project,
        "issue_id":id(v,"issue_id")?,"event_id":id(v,"event_id")?,"occurred_at":stamp,
        "summary":field(v,"summary")?});
    for k in [
        "build_id",
        "snapshot_id",
        "package_id",
        "package_instance",
        "package_sha256",
    ] {
        if v.get(k).is_some_and(|s| !s.is_null()) {
            item[k] = json!(id(v, k)?)
        }
    }
    Ok(item)
}
fn normalize(b: &Binding, v: &Value) -> Result<Value> {
    let src = &b.source;
    if v.get("instance").is_some_and(|s| s != &src.instance)
        || v.get("project").is_some_and(|s| s != &src.project)
    {
        return Err(Fault::Denied);
    }
    match src.kind.as_str() {
        "lode" => {
            if v.get("depot").is_some_and(|s| s != &src.project)
                || v.get("branch")
                    .is_some_and(|s| s.as_str() != src.branch.as_deref())
            {
                return Err(Fault::Denied);
            }
            let source = lode(&src.instance, &src.project, v)?;
            Ok(json!({"source":source,"keys":keys(v["message"].as_str().unwrap_or_default())}))
        }
        "smelter" => package(b, v),
        "shnir" => event(src, v),
        _ => Err(Fault::Invalid),
    }
}
pub(super) fn fetch(b: &Binding, path: &Path, cursor: &str) -> Result<Page> {
    let bytes = read(path)?;
    let data: Value = serde_json::from_slice(&bytes).map_err(|_| Fault::Invalid)?;
    let src = &b.source;
    if data["schema_version"] != 1
        || data["instance"] != src.instance
        || data["project"] != src.project
    {
        return Err(Fault::Denied);
    }
    let rows = data["items"].as_array().ok_or(Fault::Invalid)?;
    let fingerprint = format!("{:x}", Sha256::digest(&bytes));
    let offset = cursor
        .split_once(':')
        .and_then(|(key, n)| {
            if key == fingerprint {
                n.parse::<usize>().ok()
            } else {
                None
            }
        })
        .unwrap_or(0);
    let mut items = Vec::new();
    let mut rejects = Vec::new();
    for row in rows.iter().skip(offset).take(100) {
        match normalize(b, row) {
            Ok(item) => items.push(item),
            Err(Fault::Offline) => return Err(Fault::Offline),
            Err(_) => rejects.push(hash(&row.to_string())),
        }
    }
    let end = offset + items.len() + rejects.len();
    let more = end < rows.len();
    // Completed snapshots are revalidated on the next reconciliation, including
    // package bytes. An interrupted page resumes only against the same export.
    Ok(Page {
        items,
        rejects,
        cursor: if more {
            format!("{fingerprint}:{end}")
        } else {
            fingerprint
        },
        more,
    })
}
