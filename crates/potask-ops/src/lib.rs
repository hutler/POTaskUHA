//! The same descriptor drives routing, CLI validation and MCP tool schemas.
pub mod bridge;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::sync::LazyLock;

pub const VERSION: u64 = 1;
#[derive(Debug, Deserialize, Serialize)]
pub struct Operation {
    pub name: String,
    pub method: String,
    pub path: String,
    pub mcp: bool,
    pub output: String,
    fields: Vec<String>,
}
pub static CATALOG: LazyLock<Vec<Operation>> = LazyLock::new(|| {
    [
        include_str!("../../../schemas/v1/operations.json"),
        include_str!("../../../schemas/v1/knowledge.json"),
        include_str!("../../../schemas/v1/planning.json"),
        include_str!("../../../schemas/v1/feed.json"),
        include_str!("../../../schemas/v1/evidence.json"),
        include_str!("../../../schemas/v1/quality.json"),
        include_str!("../../../schemas/v1/delegation.json"),
        include_str!("../../../schemas/v1/admin.json"),
    ]
    .into_iter()
    .flat_map(|data| {
        serde_json::from_str::<Vec<Operation>>(data).expect("compiled operation catalog")
    })
    .collect()
});
pub fn operation(name: &str) -> Option<&'static Operation> {
    CATALOG.iter().find(|o| o.name == name)
}

pub fn route(method: &str, path: &str) -> Option<(&'static Operation, Map<String, Value>)> {
    let path = path.strip_prefix("/api/v1")?;
    let parts: Vec<_> = path.split('/').collect();
    for op in CATALOG.iter().filter(|o| o.method == method) {
        if op.path.split('/').count() != parts.len() {
            continue;
        }
        let mut args = Map::new();
        if op.path.split('/').zip(&parts).all(|(field, value)| {
            if field.starts_with('{') && valid_id(value) {
                args.insert(field.trim_matches(['{', '}']).into(), json!(value));
                true
            } else {
                field == *value && !field.starts_with('{')
            }
        }) {
            return Some((op, args));
        }
    }
    None
}
fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}
fn nullable(op: &str, k: &str) -> bool {
    if matches!(k, "start_date" | "qa_profile") {
        return matches!(op, "task.create" | "task.update");
    }
    matches!(
        k,
        "assignee_id"
            | "parent_id"
            | "team_id"
            | "discipline"
            | "due_date"
            | "estimate"
            | "version"
            | "block_reason"
            | "platform"
            | "steps"
            | "expected"
            | "actual"
            | "description"
    )
}
pub fn kind(k: &str) -> &'static str {
    match k {
        "archived" | "preview" | "qa_required" | "shared" | "blocked" | "demo" => "boolean",
        "estimate" | "ttl_seconds" | "expected_revision" | "limit" | "since" | "generation"
        | "budget" | "task_revision" | "size" | "passed" | "failed" | "skipped" => "integer",
        "revision" | "link_revision" => "integer",
        "mapping" | "action" | "query" => "object",
        "grants" | "scopes" | "labels" | "missing" | "evidence_ids" => "array",
        _ => "string",
    }
}
impl Operation {
    pub fn writes(&self) -> bool {
        self.method != "GET"
    }
    pub fn needs_key(&self) -> bool {
        self.writes() && !self.name.starts_with("auth.")
    }
    pub fn parameters(&self) -> BTreeMap<&str, bool> {
        let mut fields: BTreeMap<_, _> = self
            .fields
            .iter()
            .map(|f| (f.trim_end_matches('?'), !f.ends_with('?')))
            .collect();
        for part in self.path.split('/').filter(|p| p.starts_with('{')) {
            fields.insert(part.trim_matches(['{', '}']), true);
        }
        if self.needs_key() {
            fields.insert("idempotency_key", true);
        }
        fields
    }
    pub fn schema(&self) -> Value {
        let mut props = Map::new();
        let mut required = vec![];
        for (field, mandatory) in self.parameters() {
            let ty = kind(field);
            let mut prop = if nullable(&self.name, field) {
                json!({"type":[ty,"null"]})
            } else {
                json!({"type":ty})
            };
            if ty == "array" {
                prop["items"] = json!({"type":"string"})
            }
            if matches!(field, "start_date" | "due_date") && self.name.starts_with("task.") {
                prop["format"] = json!("date");
            }
            if field == "action" {
                prop = json!({"type":"object","required":["kind","text"],"properties":{"kind":{"const":"comment.add"},"text":{"type":"string"}},"additionalProperties":false});
            }
            if mandatory {
                required.push(field)
            }
            props.insert(field.to_owned(), prop);
        }
        json!({"type":"object","properties":props,"required":required,"additionalProperties":false})
    }
    pub fn validate(&self, input: &Value) -> Result<(), Fault> {
        let obj = input
            .as_object()
            .ok_or_else(|| Fault::input("Ожидается объект JSON"))?;
        let params = self.parameters();
        for (name, required) in &params {
            if *required && !obj.contains_key(*name) {
                if *name == "expected_revision" {
                    return Err(Fault::new("precondition_required", "Укажите If-Match"));
                }
                return Err(Fault::input(&format!("Требуется поле {name}")));
            }
        }
        for (k, v) in obj {
            if !params.contains_key(k.as_str()) {
                return Err(Fault::input("Неизвестное поле команды"));
            }
            if nullable(&self.name, k) && v.is_null() {
                continue;
            }
            let ok = match kind(k) {
                "boolean" => v.is_boolean(),
                "object" => v.is_object(),
                "integer" => v.as_i64().is_some_and(|n| {
                    n >= if matches!(
                        k.as_str(),
                        "estimate" | "since" | "passed" | "failed" | "skipped"
                    ) {
                        0
                    } else {
                        1
                    }
                }),
                "array" => v.as_array().is_some_and(|a| a.iter().all(Value::is_string)),
                _ => v.as_str().is_some_and(|s| {
                    if k.ends_with("_id") {
                        return valid_id(s);
                    }
                    if k == "idempotency_key" {
                        return (1..=128).contains(&s.len())
                            && s.bytes().all(|b| b.is_ascii_graphic());
                    }
                    !s.contains('\0')
                }),
            };
            if !ok {
                return Err(Fault::input(&format!("Проверьте поле {k}")));
            }
        }
        Ok(())
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Fault {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_revision: Option<i64>,
}
impl Fault {
    pub fn new(code: &str, message: &str) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            current_revision: None,
        }
    }
    pub fn input(s: &str) -> Self {
        Self::new("invalid_input", s)
    }
    pub fn status(&self) -> u16 {
        match self.code.as_str() {
            "invalid_package"
            | "incompatible_api"
            | "invalid_action"
            | "budget_exceeded"
            | "test_failed"
            | "invalid_input"
            | "unsupported_version" => 400,
            "unauthenticated" => 401,
            "permission_denied" | "forbidden" => 403,
            "not_found" => 404,
            "cursor_expired" => 410,
            "revision_conflict" => 412,
            "precondition_required" => 428,
            "payload_too_large" | "quota_exceeded" => 413,
            "busy" | "source_unavailable" => 503,
            "internal" => 500,
            _ => 409,
        }
    }
    pub fn exit(&self) -> i32 {
        match self.status() {
            400 | 413 => 2,
            401 | 403 => 3,
            404 => 4,
            409 | 410 | 412 | 428 => 5,
            503 => 6,
            _ => 1,
        }
    }
}
pub fn envelope(id: &str, result: Result<Value, Fault>) -> Value {
    match result {
        Ok(data) => json!({"schema_version":VERSION,"request_id":id,"data":data}),
        Err(error) => json!({"schema_version":VERSION,"request_id":id,"error":error}),
    }
}
pub fn read_envelope(v: Value) -> Result<Value, Fault> {
    if v["schema_version"] != VERSION {
        return Err(Fault::new("unsupported_version", "Ожидается API v1"));
    }
    if !v["request_id"].is_string() || v.get("data").is_some() == v.get("error").is_some() {
        return Err(Fault::input("Некорректный ответ API"));
    }
    if let Some(e) = v.get("error") {
        return Err(
            serde_json::from_value(e.clone()).unwrap_or_else(|_| Fault::input("Неизвестный ответ"))
        );
    }
    Ok(v["data"].clone())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn routing_and_schema_agree() {
        let mut names = std::collections::HashSet::new();
        for op in CATALOG.iter() {
            assert!(names.insert(&op.name));
            let mut path = op.path.clone();
            for k in op.parameters().keys() {
                path = path.replace(&format!("{{{k}}}"), "id1");
            }
            let (found, ids) = route(&op.method, &format!("/api/v1{path}")).unwrap();
            assert_eq!(found.name, op.name);
            for k in ids.keys() {
                assert!(op.schema()["properties"].get(k).is_some());
            }
        }
    }
    #[test]
    fn validate_commands() {
        let op = operation("task.update").unwrap();
        let mut input = json!({"project_id":"p","task_id":"TIDE-1","expected_revision":7,"idempotency_key":"x","assignee_id":null});
        op.validate(&input).unwrap();
        input["status"] = json!("done");
        assert!(op.validate(&input).is_err());
        assert!(route("GET", "/api/v1/projects/../tasks").is_none());
    }

    #[test]
    fn task_date_schemas_allow_clearing_without_changing_sprint_rules() {
        for name in ["task.create", "task.update"] {
            let schema = operation(name).unwrap().schema();
            for key in ["start_date", "due_date"] {
                let field = &schema["properties"][key];
                assert_eq!(field["type"], json!(["string", "null"]));
                assert_eq!(field["format"], "date");
            }
        }
        assert_eq!(
            operation("sprint.create").unwrap().schema()["properties"]["start_date"]["type"],
            "string"
        );
    }
}
