use super::*;
use serde::Deserialize;

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Connection {
    pub kind: String,
    pub instance: String,
    pub project: String,
    pub path: PathBuf,
    #[serde(default)]
    pub branch: Option<String>,
    pub roles: Vec<String>,
    pub permalink: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    schema_version: u32,
    projects: Vec<Project>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Project {
    project_id: String,
    root: PathBuf,
    suite: Option<PathBuf>,
    connections: Vec<Connection>,
}

#[derive(Clone, Debug)]
pub struct Binding {
    pub project_id: String,
    pub root: PathBuf,
    pub source: Connection,
    pub identity: String,
}

pub(crate) fn valid_id(s: &str) -> bool {
    (1..=128).contains(&s.len())
        && s.as_bytes()[0].is_ascii_alphanumeric()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
}

pub(crate) fn valid_branch(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && !s.starts_with(['-', '/', '.'])
        && !s.contains("..")
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_' | b'/'))
}

fn origin(s: &str) -> bool {
    let Some(host) = s.strip_prefix("https://") else {
        return false;
    };
    let host = host.strip_suffix('/').unwrap_or(host);
    let name = if let Some((name, port)) = host.split_once(':') {
        if port.len() > 5
            || !port.bytes().all(|b| b.is_ascii_digit())
            || !port.parse::<u16>().is_ok_and(|p| p != 0)
        {
            return false;
        }
        name
    } else {
        host
    };
    !name.is_empty()
        && s.len() <= 260
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
}

// The operator owns the origin and route. An event can only supply a
// single encoded segment, never credentials, host, channel or query.
fn valid_link(kind: &str, template: &str, suite_origin: Option<&str>) -> bool {
    let Some((host, path)) = template
        .strip_prefix("https://")
        .and_then(|s| s.split_once('/'))
    else {
        return false;
    };
    let address = format!("https://{host}");
    if !origin(&address)
        || template.len() > 1024
        || suite_origin.is_some_and(|s| s.trim_end_matches('/') != address)
    {
        return false;
    }
    let mut exact = false;
    for segment in path.strip_prefix("#/").unwrap_or(path).split('/') {
        match (kind, segment) {
            (_, "{project}") | ("lode", "{branch}") | ("smelter", "{run_id}" | "{attempt_id}") => {}
            ("lode", "{revision}")
            | ("shnir", "{issue_id}")
            | ("smelter", "{package_id}" | "{sha256}") => exact = true,
            _ if valid_id(segment) => (),
            _ => return false,
        }
    }
    exact
}

#[test]
fn permalink_is_an_exact_route_on_a_trusted_origin() {
    let valid = |link| valid_link("smelter", link, Some("https://ci.test/"));
    assert!(valid("https://ci.test/{project}/packages/{package_id}"));
    for bad in [
        "https://ci.test/latest",
        "https://ci.test/{run_id}/qa",
        "https://ci.test/{package_id}?token=private",
        "https://wrong.test/{package_id}",
        "https://ci.test/{package_id}/..",
        "https://ci.test@wrong.test/{package_id}",
        "http://ci.test/{package_id}",
    ] {
        assert!(!valid(bad));
    }
}

pub fn validate_suite(s: &Value) -> Result<()> {
    let m = s.as_object().ok_or(Fault::Invalid)?;
    if s["schema_version"] != 1 || !valid_id(field(s, "project")?) || !m.contains_key("shnir") {
        return Err(Fault::Invalid);
    }
    for (kind, v) in m {
        let project = match kind.as_str() {
            "project" | "schema_version" => continue,
            "shnir" => "project_id",
            "smelter" => "project",
            "lode" => "depot",
            _ => return Err(Fault::Invalid),
        };
        if !valid_id(field(v, "instance")?)
            || !valid_id(field(v, project)?)
            || !origin(field(v, "origin")?)
            || v.as_object()
                .is_none_or(|o| o.len() != if kind == "lode" { 4 } else { 3 })
            || (kind == "lode" && !valid_branch(field(v, "branch")?))
        {
            return Err(Fault::Invalid);
        }
    }
    Ok(())
}

pub fn bindings(dir: &Path) -> Result<Vec<Binding>> {
    let path = dir.join("integrations.json");
    if !path.try_exists().map_err(|_| Fault::Offline)? {
        return Ok(Vec::new());
    }
    let cfg: Config = serde_json::from_slice(&read(&path)?).map_err(|_| Fault::Invalid)?;
    if cfg.schema_version != 1 {
        return Err(Fault::Invalid);
    }
    let mut keys = std::collections::HashSet::new();
    let mut out = vec![];
    for p in cfg.projects {
        if !valid_id(&p.project_id) || !p.root.is_absolute() {
            return Err(Fault::Invalid);
        }
        let suite = if let Some(path) = p.suite {
            let s: Value = serde_json::from_slice(&read(&local(&p.root, &path)?)?)
                .map_err(|_| Fault::Invalid)?;
            validate_suite(&s)?;
            Some(s)
        } else {
            None
        };
        for src in p.connections {
            if !keys.insert((p.project_id.clone(), src.instance.clone()))
                || !matches!(src.kind.as_str(), "git" | "lode" | "smelter" | "shnir")
                || !valid_id(&src.instance)
                || src.instance == "manual"
                || !valid_id(&src.project)
                || !relative(&src.path)
                || !src
                    .roles
                    .iter()
                    .all(|r| matches!(r.as_str(), "owner" | "member" | "qa" | "planner" | "viewer"))
                || (matches!(src.kind.as_str(), "git" | "lode")
                    && !src.branch.as_deref().is_some_and(valid_branch))
            {
                return Err(Fault::Invalid);
            }
            let mut addr = Value::Null;
            if let Some(s) = &suite
                && src.kind != "git"
            {
                let v = &s[&src.kind];
                let key = match src.kind.as_str() {
                    "shnir" => "project_id",
                    "lode" => "depot",
                    _ => "project",
                };
                if v["instance"] != src.instance
                    || v[key] != src.project
                    || (src.kind == "lode" && v["branch"] != json!(src.branch))
                {
                    return Err(Fault::Invalid);
                }
                addr = v["origin"].clone();
            }
            if src
                .permalink
                .as_deref()
                .is_some_and(|link| !valid_link(&src.kind, link, addr.as_str()))
            {
                return Err(Fault::Invalid);
            }
            let identity = hash(
                &json!([src.kind, src.project, src.branch, addr, p.root, src.path]).to_string(),
            );
            out.push(Binding {
                project_id: p.project_id.clone(),
                root: p.root.clone(),
                source: src,
                identity,
            });
        }
    }
    Ok(out)
}
