use potask_ops::{operation, read_envelope, route};
use serde_json::{Value, json};

fn examples() -> Value {
    serde_json::from_str(include_str!("../../../schemas/v1/examples.json")).unwrap()
}
#[test]
fn cli_http_mcp_contract() {
    let ex = examples();
    for (cli, path, mcp) in [
        ("whoami", "/api/v1/whoami", "whoami"),
        ("task get", "/api/v1/projects/p1/tasks/TIDE-142", "task_get"),
    ] {
        let descriptor = operation(&cli.replace(' ', ".")).unwrap();
        let (http, fields) = route("GET", path).unwrap();
        let tool = operation(&mcp.replace('_', ".")).unwrap();
        assert!(tool.mcp);
        let sample = &ex[&descriptor.name];
        assert_eq!(sample["input"], Value::Object(fields));
        for op in [descriptor, http, tool] {
            assert_eq!(op.name, descriptor.name);
            assert_eq!(op.schema(), descriptor.schema());
            op.validate(&sample["input"]).unwrap();
        }
        let mut response = sample["response"].clone();
        let data = read_envelope(response.clone()).unwrap();
        if cli == "whoami" {
            assert_eq!(data["kind"], "agent")
        } else {
            assert_eq!(data["revision"], 8)
        }
        response.as_object_mut().unwrap().remove("schema_version");
        assert!(read_envelope(response.clone()).is_err());
        response["schema_version"] = json!(2);
        assert_eq!(
            read_envelope(response).unwrap_err().code,
            "unsupported_version"
        );
    }
    assert_eq!(
        read_envelope(ex["denied"].clone()).unwrap_err().status(),
        403
    );
    let mut invalid = ex["task.get"]["input"].clone();
    invalid["task_id"] = json!(142);
    assert!(operation("task.get").unwrap().validate(&invalid).is_err());
}
#[test]
fn task_preview_is_a_read_only_http_and_cli_projection() {
    let contract: Value =
        serde_json::from_str(include_str!("../../../schemas/v1/sharilla.json")).unwrap();
    let op = operation("task.preview").unwrap();
    let expected = &contract["task.preview"];
    assert_eq!(expected["method"], op.method);
    assert_eq!(expected["path"], op.path);
    assert!(!op.mcp && !op.writes());
    let path = "/api/v1/projects/p1/tasks/TIDE-142/preview";
    let (http, fields) = route("GET", path).unwrap();
    assert_eq!(http.name, op.name);
    assert_eq!(Value::Object(fields), examples()["task.get"]["input"]);
    assert_eq!(op.schema(), operation("task.get").unwrap().schema());
    assert!(route("POST", path).is_none());
}

// Independent fixture comparison for A0, not a live attestation of an external package.
fn matches_tide(fixture: &Value, candidate: &Value) -> bool {
    let key = candidate["task_key"].as_str().unwrap_or_default();
    let project = candidate["project"].as_str().unwrap_or_default();
    key.starts_with(&format!("{project}-"))
        && fixture["tasks"].as_array().unwrap().iter().any(|t| {
            t["key"] == key
                && t["verify_in"] == candidate["run"]
                && fixture["packages"].as_array().unwrap().iter().any(|p| {
                    ["run", "attempt", "platform", "sha256"]
                        .iter()
                        .all(|k| p[k].is_string() && p[k] == candidate[k])
                })
        })
}
#[test]
fn cross_project_or_wrong_attempt_is_not_a_match() {
    let fixture: Value = serde_json::from_str(include_str!("../../../tests/tide.json")).unwrap();
    let candidate = &examples()["candidate"];
    assert!(matches_tide(&fixture, candidate));
    for (k, v) in [
        ("project", "OTHER"),
        ("attempt", "1"),
        ("sha256", "bad"),
        ("run", "836"),
    ] {
        let mut copy = candidate.clone();
        copy[k] = json!(v);
        assert!(!matches_tide(&fixture, &copy));
    }
}
