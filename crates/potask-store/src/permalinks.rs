//! Render only already-authorized QA snapshots. Templates live on the
//! connection, never in the immutable snapshot or a write receipt.
use super::*;
use std::collections::{HashMap, HashSet};
use std::fmt::Write;

fn render(template: &str, item: &Value) -> Option<String> {
    let mut url = String::new();
    for (index, segment) in template.split('/').enumerate() {
        if index > 0 {
            url.push('/');
        }
        let Some(key) = segment.strip_prefix('{').and_then(|s| s.strip_suffix('}')) else {
            url.push_str(segment);
            continue;
        };
        let value = match key {
            "package_id" => &item["external_id"],
            "sha256" => &item["package"]["sha256"],
            "project" if item["kind"] == "lode" => &item["depot"],
            name => &item[name],
        };
        if let Some(n) = value.as_u64() {
            write!(url, "{n}").ok()?;
            continue;
        }
        let s = value.as_str()?;
        if matches!(s, "" | "." | "..") {
            return None;
        }
        for byte in s.bytes() {
            if byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-' | b'~') {
                url.push(byte as char);
            } else {
                write!(url, "%{byte:02X}").ok()?;
            }
        }
    }
    Some(url)
}

pub(super) fn for_qa(ctx: &Request, qa: &Value) -> Result<Vec<Value>> {
    let links = ctx
        .db
        .prepare(
            "SELECT instance,kind,permalink FROM connections
        WHERE project=? AND active AND permalink IS NOT NULL
        AND EXISTS(SELECT 1 FROM json_each(roles) WHERE value=?)",
        )?
        .query_map(params![ctx.project, ctx.actor.role], |r| {
            Ok((
                r.get::<_, String>(0)?,
                (r.get::<_, String>(1)?, r.get::<_, String>(2)?),
            ))
        })?
        .collect::<rusqlite::Result<HashMap<_, _>>>()?;
    let mut out = vec![];
    let mut add = |item: &Value, kind: &str, label: String, mut record: Value| {
        if let Some((source, link)) = item["instance"].as_str().and_then(|i| links.get(i))
            && source == kind
            && let Some(url) = render(link, item)
        {
            record["kind"] = json!(kind);
            record["label"] = json!(label);
            record["url"] = json!(url);
            out.push(record);
        }
    };
    for group in qa["incidents"].as_array().into_iter().flatten() {
        add(
            group,
            "shnir",
            format!("Shnir · {}", text(group, "issue_id")?),
            json!({"incident_id":group["id"]}),
        );
    }
    let mut seen = HashSet::new();
    for row in std::iter::once(qa).chain(qa["verdicts"].as_array().into_iter().flatten()) {
        let b = &row["candidate"];
        if b["origin"] != "smelter" || !seen.insert(text(b, "id")?) {
            continue;
        }
        let record = json!({"candidate_id":b["id"]});
        add(
            b,
            "smelter",
            format!(
                "Smelter · {}",
                b["package"]["name"].as_str().unwrap_or("Пакет")
            ),
            record.clone(),
        );
        for s in b["sources"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|s| s["kind"] == "lode")
        {
            add(
                s,
                "lode",
                format!("Lode · r{}", s["revision"]),
                record.clone(),
            );
        }
    }
    Ok(out)
}

#[test]
fn values_never_change_link_structure() {
    let t = "https://ci.example/{attempt_id}/{package_id}";
    assert_eq!(
        render(t, &json!({"attempt_id":"a/b?#%","external_id":"id"})).unwrap(),
        "https://ci.example/a%2Fb%3F%23%25/id"
    );
    assert_eq!(
        render(t, &json!({"attempt_id":"..","external_id":"id"})),
        None
    );
}
