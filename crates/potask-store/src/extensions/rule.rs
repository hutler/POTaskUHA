//! Pure rule interpreter: finite comparisons and a single pass over a literal
//! template. Neither a template nor values substituted into it can run code.
use super::*;
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Package {
    manifest: Manifest,
    template: String,
    tests: Vec<Case>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Case {
    event: Event,
    expected: Value,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    api: u64,
    id: String,
    version: String,
    mode: String,
    on: String,
    requires: Vec<String>,
    when: Conditions,
    propose: Action,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Action {
    kind: String,
    template: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Conditions {
    platform: String,
    provenance: String,
    task_type: String,
    priority: Option<String>,
}
#[derive(Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
struct Event {
    schema_version: u64,
    event_id: String,
    project_id: String,
    sequence: u64,
    kind: String,
    task_id: String,
    revision: u64,
    occurred_at: String,
    candidate_id: String,
    task_key: String,
    task_type: String,
    platform: String,
    provenance: String,
    sha256: Option<String>,
    attempt_id: Option<String>,
    priority: Option<String>,
}
fn invalid(path: &str) -> Error {
    Error::new("invalid_package", &format!("Неверное поле пакета {path}."))
}
fn budget() -> Error {
    Error::new(
        "budget_exceeded",
        "Превышен лимит пакета, условий, тестов или текста.",
    )
}
fn slug(s: &str) -> bool {
    s.starts_with(|c: char| c.is_ascii_lowercase())
        && s.bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
}
fn valid_string(s: &str) -> bool {
    !s.trim().is_empty() && s.len() <= 256 && !s.chars().any(char::is_control)
}
fn platform(s: &str) -> &str {
    if s.eq_ignore_ascii_case("windows-x64") || s.eq_ignore_ascii_case("win64") {
        "win64"
    } else {
        s
    }
}
fn render(template: &str, event: &Value) -> Result<String> {
    let mut output = String::new();
    let mut rest = template;
    while let Some((literal, placeholder)) = rest.split_once("{{") {
        if literal.contains(['{', '}']) {
            return Err(invalid("template"));
        }
        let (key, tail) = placeholder
            .split_once("}}")
            .ok_or_else(|| invalid("template"))?;
        if !matches!(
            key,
            "task_key" | "platform" | "sha256" | "candidate_id" | "attempt_id"
        ) {
            return Err(invalid("template"));
        }
        let s = event[key].as_str().unwrap_or_default();
        output.push_str(literal);
        output.push_str(if key == "platform" { platform(s) } else { s });
        if output.len() > 16384 {
            return Err(budget());
        }
        rest = tail;
    }
    if rest.contains(['{', '}']) {
        return Err(invalid("template"));
    }
    output.push_str(rest);
    if output.len() > 16384 {
        return Err(budget());
    }
    Ok(output)
}
pub(super) fn evaluate(package: &Value, project: &str, event: &Value) -> Result<Option<String>> {
    let w = &package["manifest"]["when"];
    if event["project_id"] != project
        || event["kind"] != "build.linked"
        || event["schema_version"] != 1
        || event["provenance"] != "confirmed"
        || event["task_type"] != w["task_type"]
        || platform(event["platform"].as_str().unwrap_or_default())
            != platform(w["platform"].as_str().unwrap_or_default())
        || (!w["priority"].is_null() && event["priority"] != w["priority"])
        || event["attempt_id"]
            .as_str()
            .is_none_or(|s| !valid_string(s))
        || event["sha256"].as_str().is_none_or(|s| !valid_sha(s))
    {
        return Ok(None);
    }
    render(
        package["template"]
            .as_str()
            .ok_or_else(|| invalid("template"))?,
        event,
    )
    .map(Some)
}
fn valid_sha(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

pub(super) fn validate(raw: &str) -> Result<(Value, Vec<Option<String>>)> {
    if raw.len() > 65536 {
        return Err(budget());
    }
    let data: Value = serde_json::from_str(raw).map_err(|_| invalid("JSON"))?;
    if data["manifest"]["when"]
        .as_object()
        .is_some_and(|o| o.len() > 32)
    {
        return Err(budget());
    }
    // Struct decoding also rejects duplicate keys, including nested fields.
    let package: Package =
        serde_json::from_str(raw).map_err(|_| invalid("manifest / template / tests"))?;
    let m = package.manifest;
    if m.api != 1 {
        return Err(Error::new(
            "incompatible_api",
            "Поддерживается API расширений 1.",
        ));
    }
    if m.id.len() > 64 || !m.id.contains('.') || !m.id.split('.').all(slug) {
        return Err(invalid("manifest.id"));
    }
    if m.version.split('.').count() != 3
        || !m.version.split('.').all(|part| {
            (1..=6).contains(&part.len())
                && part.bytes().all(|b| b.is_ascii_digit())
                && (part == "0" || !part.starts_with('0'))
        })
    {
        return Err(invalid("manifest.version"));
    }
    if !matches!(m.mode.as_str(), "rule" | "external") || m.on != "build.linked" {
        return Err(invalid("manifest.mode / on"));
    }
    if m.propose.kind != "comment.add" {
        return Err(Error::new(
            "invalid_action",
            "Разрешено только предложение комментария.",
        ));
    }
    if !slug(&m.propose.template) || m.propose.template.len() > 64 {
        return Err(invalid("manifest.propose.template"));
    }
    let when = &m.when;
    if !valid_string(&when.platform)
        || !valid_string(&when.task_type)
        || when.provenance != "confirmed"
        || when.priority.as_deref().is_some_and(|p| !valid_string(p))
        || data["manifest"]["when"].get("priority") == Some(&Value::Null)
    {
        return Err(invalid("manifest.when"));
    }
    let mut required = vec!["task.read", "build.summary", "proposal.create"];
    if when.priority.is_some() {
        required.push("task.priority")
    }
    if m.requires.len() != required.len()
        || required.iter().any(|k| !m.requires.iter().any(|s| s == k))
    {
        return Err(Error::new(
            "permission_denied",
            "Список прав не соответствует условию.",
        ));
    }
    if package.template.len() > 16384 || package.tests.len() > 32 {
        return Err(budget());
    }
    if package.template.trim().is_empty() || package.template.contains('\0') {
        return Err(invalid("template"));
    }
    render(&package.template, &Value::Null)?;
    let mut results = vec![];
    for (i, case) in package.tests.into_iter().enumerate() {
        let e = case.event;
        let v = serde_json::to_value(&e)?;
        if e.schema_version != 1
            || e.kind != "build.linked"
            || [e.sequence, e.revision]
                .into_iter()
                .any(|n| !(1..=9007199254740991).contains(&n))
            || v.as_object()
                .unwrap()
                .values()
                .filter_map(Value::as_str)
                .any(|s| !valid_string(s))
            || e.sha256.as_deref().is_some_and(|s| !valid_sha(s))
            || data["tests"][i]["event"].get("priority") == Some(&Value::Null)
            || (e.priority.is_some() && when.priority.is_none())
        {
            return Err(invalid(&format!("tests[{i}].event")));
        }
        let result = evaluate(&data, "tide", &v)?;
        if case.expected != json!(result) {
            return Err(Error::new(
                "test_failed",
                &format!("Не совпадает tests[{i}].expected."),
            ));
        }
        results.push(result)
    }
    if !results.iter().any(Option::is_some) {
        return Err(Error::new("test_failed", "Нужен успешный пример в tests."));
    }
    Ok((data, results))
}
