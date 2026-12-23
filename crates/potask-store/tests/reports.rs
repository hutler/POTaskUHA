use potask_store::{Result, Store};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use tempfile::TempDir;
use uuid::Uuid;

struct Site {
    root: TempDir,
    db: Store,
    owner: String,
    project: Value,
    task: Value,
}

fn key() -> String {
    Uuid::new_v4().to_string()
}

impl Site {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        Store::init(root.path(), "test-code").unwrap();
        let db = Store::open(root.path()).unwrap();
        let owner = Self::login(&db, "lead", "test-code");
        let project = db
            .call(
                "project.create",
                &owner,
                json!({"name":"Tide","key":"TIDE","idempotency_key":key()}),
            )
            .unwrap()["id"]
            .clone();
        let mut s = Self {
            root,
            db,
            owner,
            project,
            task: Value::Null,
        };
        s.task = s.ok(
            "task.create",
            json!({"title":"Animation","type":"bug","qa_required":true,"qa_profile":"animation"}),
        )["id"]
            .clone();
        s
    }
    fn login(db: &Store, name: &str, code: &str) -> String {
        db.call(
            "auth.activate",
            "",
            json!({"code":code,"username":name,"password":"temporary-password"}),
        )
        .unwrap()["token"]
            .as_str()
            .unwrap()
            .into()
    }
    fn call(&self, user: &str, op: &str, mut input: Value) -> Result<Value> {
        input["project_id"] = self.project.clone();
        if input["idempotency_key"].is_null() {
            input["idempotency_key"] = json!(key());
        }
        self.db.call(op, user, input)
    }
    fn ok(&self, op: &str, input: Value) -> Value {
        self.call(&self.owner, op, input).unwrap()
    }
    fn choose(&self, candidate: &Value) -> Value {
        let state = self.ok("task.get", json!({"task_id":self.task}));
        self.ok("qa.select",json!({"candidate_id":candidate,"task_id":self.task,"expected_revision":state["revision"]}))
    }
    fn start(&self) -> Value {
        let manual = self.ok(
            "package.create",
            json!({"name":"Tide.zip","platform":"Win64","sha256":"a".repeat(64),"size":42}),
        );
        self.choose(&manual["id"]);
        self.ok("qa.get", json!({"task_id": self.task}))
    }
    fn agent(&self, scopes: Value) -> String {
        self.ok("agent.create", json!({"name":"Build","scopes":scopes}))["token"]
            .as_str()
            .unwrap()
            .into()
    }
}
fn report(q: &Value) -> Value {
    json!({"task_id":q["task_id"],"candidate_id":q["candidate_id"],"cycle_id":q["cycle_id"],
        "sha256":"A".repeat(64),"expected_revision":q["revision"],
        "ci_run":"smoke.8","suite":"NullRHI","result":"passed","passed":20,"failed":0})
}
const IMPORT: &str = "qa.import_report";

#[test]
fn import_is_bound_to_a_snapshot_and_never_completes_checks() {
    let s = Site::new();
    let qa = s.start();
    let task = json!({"task_id":s.task});
    for (field, bad, code) in [
        ("sha256", json!("b".repeat(64)), "qa_conflict"),
        ("candidate_id", json!(key()), "qa_conflict"),
        ("cycle_id", json!(key()), "qa_conflict"),
        ("expected_revision", json!(1), "revision_conflict"),
        ("failed", json!(1), "invalid_input"),
        ("result", json!("failed"), "invalid_input"),
        ("skipped", json!(-1), "invalid_input"),
        ("passed", json!(0), "invalid_input"),
        ("passed", json!(1.5), "invalid_input"),
        ("ci_run", json!(" "), "invalid_input"),
        ("suite", json!("foo\nbar"), "invalid_input"),
    ] {
        let mut item = report(&qa);
        item[field] = bad;
        assert_eq!(
            s.call(&s.owner, IMPORT, item).unwrap_err().code,
            code,
            "{field}"
        );
    }
    let mut payload = report(&qa);
    payload["idempotency_key"] = json!(key());
    let imported = s.ok(IMPORT, payload.clone());
    assert_eq!(imported, s.ok(IMPORT, payload));
    assert_eq!(imported["duplicate"], false);
    assert_eq!(imported["missing_checks"], json!(["automation", "gpu"]));
    assert!(imported["suggestions"].to_string().contains("GPU"));
    let duplicate = s.ok(IMPORT, report(&qa));
    assert_eq!(duplicate["duplicate"], true);
    assert_eq!(duplicate["report_count"], 1);
    let mut failure = report(&qa);
    failure["failed"] = json!(2);
    failure["result"] = json!("failed");
    assert_eq!(
        s.call(&s.owner, IMPORT, failure.clone()).unwrap_err().code,
        "qa_conflict"
    );
    failure["ci_run"] = json!("smoke.9");
    let failed = s.ok(IMPORT, failure);
    assert_eq!(failed["failed_reports"], 1);
    assert_eq!(failed["reports"][0]["failed"], 2);
    assert_eq!(s.ok("qa.get", task.clone()), qa);
    let replacement = s.choose(&qa["candidate_id"]);
    assert_ne!(replacement["cycle_id"], qa["cycle_id"]);
    assert_eq!(s.ok("qa.assist", task)["reports"], json!([]));
    let archive = s.ok(
        "qa.assist",
        json!({"task_id":s.task,"cycle_id":qa["cycle_id"]}),
    );
    assert_eq!(archive["reports"], failed["reports"]);
    assert_eq!(archive["suggestions"], json!([]));
    let other = s.ok("task.create", json!({"title":"Other"}));
    assert_eq!(
        s.call(
            &s.owner,
            "qa.assist",
            json!({"task_id":other["id"],"cycle_id":qa["cycle_id"]})
        )
        .unwrap_err()
        .code,
        "not_found"
    );
}

#[test]
fn agent_can_cite_ci_but_cannot_accept_or_inherit_another_scope() {
    let s = Site::new();
    let qa = s.start();
    let task = json!({"task_id":s.task});
    let ci = s.agent(json!(["qa.import_report", "qa.get", "task.evidence"]));
    let ai = s.agent(json!([
        "qa.assist",
        "qa.get",
        "task.evidence",
        "task.context",
        "proposal.create",
        "assignment.list",
        "assignment.claim",
        "assignment.renew",
        "assignment.submit"
    ]));
    let limited = s.agent(json!(["qa.assist", "qa.get"]));
    let receipt = s.call(&ci, IMPORT, report(&qa)).unwrap();
    assert_eq!(receipt["duplicate"], false);
    assert_eq!(receipt["reports"], json!([]));
    for token in [&ci, &limited] {
        assert_eq!(
            s.call(token, "qa.assist", task.clone()).unwrap_err().code,
            "forbidden"
        );
    }
    for op in [IMPORT, "qa.verdict", "release.approve"] {
        assert_eq!(s.call(&ai, op, report(&qa)).unwrap_err().code, "forbidden");
    }
    let assist = s.call(&ai, "qa.assist", task.clone()).unwrap();
    assert_eq!(assist["report_count"], 1);
    let ctx = s.call(&ai, "task.context", task.clone()).unwrap();
    let fact = ctx["facts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["kind"] == "ci_report")
        .unwrap();
    assert_eq!(fact["source"], assist["reports"][0]);
    assert_eq!(fact["user_text"], true);
    let job = s.ok(
        "assignment.create",
        json!({"task_id":s.task,"goal":"Review animation"}),
    );
    let lease = s
        .call(&ai, "assignment.claim", json!({"assignment_id":job["id"]}))
        .unwrap();
    s.call(
        &ai,
        "assignment.submit",
        json!({"assignment_id":job["id"],"generation":lease["generation"],"result":"ok"}),
    )
    .unwrap();
    let proposal=s.call(&ai,"proposal.create",json!({"task_id":s.task,"assignment_id":job["id"],"expected_revision":qa["revision"],
        "hypothesis":"Нужна проверка","evidence_ids":[fact["id"]],"missing":["GPU"],"action":{"kind":"comment.add","text":"Проверить на GPU"}})).unwrap();
    assert_eq!(proposal["status"], "pending");
    assert_eq!(s.ok("qa.get", task), qa);
    s.choose(&qa["candidate_id"]);
    assert_eq!(
        s.call(
            &s.owner,
            "proposal.decide",
            json!({"proposal_id":proposal["id"],"decision":"accept"})
        )
        .unwrap_err()
        .code,
        "revision_conflict"
    );
    assert!(
        !s.call(&ai, "task.context", json!({"task_id":s.task}))
            .unwrap()
            .to_string()
            .contains("smoke.8")
    );
}

#[test]
fn only_human_checks_change_the_assistant_checklist() {
    let s = Site::new();
    let invitation = s.ok("member.add", json!({"username":"tester","role":"qa"}));
    let qa = Site::login(&s.db, "tester", invitation["code"].as_str().unwrap());
    let cycle = s.start();
    let task = json!({"task_id":s.task});
    s.ok(IMPORT, report(&cycle));
    let mut verdict = json!({"task_id":s.task,"candidate_id":cycle["candidate_id"],"cycle_id":cycle["cycle_id"],
        "result":"passed","scenario":"NullRHI","check_kind":"automation","expected_revision":cycle["revision"]});
    let partial = s.call(&qa, "qa.verdict", verdict.clone()).unwrap();
    let advice = s.ok("qa.assist", task.clone());
    assert_eq!(advice["missing_checks"], json!(["gpu"]));
    assert_eq!(advice["report_count"], 1);
    verdict["expected_revision"] = partial["revision"].clone();
    verdict["check_kind"] = json!("gpu");
    verdict["scenario"] = json!("Check movement");
    verdict["device"] = json!("Test GPU");
    verdict["graphics_api"] = json!("Vulkan");
    let done = s.call(&qa, "qa.verdict", verdict).unwrap();
    let after = s.ok("qa.assist", task);
    assert_eq!(after["suggestions"], json!([]));
    assert_eq!(after["reports"], advice["reports"]);
    assert_eq!(
        s.call(&qa, IMPORT, report(&done)).unwrap_err().code,
        "invalid_input"
    );
}

#[test]
fn revoking_source_access_hides_reports_and_cached_receipts() {
    let s = Site::new();
    let invitation = s.ok("member.add", json!({"username":"tester","role":"qa"}));
    let qa = Site::login(&s.db, "tester", invitation["code"].as_str().unwrap());
    let db = Connection::open(s.root.path().join("potask.db")).unwrap();
    for (instance, kind) in [("build", "smelter"), ("code", "git")] {
        db.execute("INSERT INTO connections(project,instance,kind,roles) VALUES (?,?,?,'[\"owner\",\"qa\"]')",params![s.project.as_str(),instance,kind]).unwrap();
    }
    let source = json!({"kind":"git","instance":"code","repository":"client","oid":"a".repeat(40)});
    let package = json!({"origin":"smelter","instance":"build","project":"tide","run_id":"job",
        "platform":"win64","attempt_id":"1","lineage":"main","sequence":2,"sources":[source],
        "package":{"sha256":"a".repeat(64),"size":64,"name":"tide.zip"},"quality":"confirmed"});
    db.execute(
        "INSERT INTO changesets(id,project,instance,source) VALUES ('fix',?,'code',?)",
        params![s.project.as_str(), source.to_string()],
    )
    .unwrap();
    db.execute(
        "INSERT INTO packages(id,project,instance,data) VALUES ('B1',?,'build',?)",
        params![s.project.as_str(), package.to_string()],
    )
    .unwrap();
    s.ok(
        "evidence.link",
        json!({"task_id":s.task,"change_id":"fix","role":"fix","expected_revision":1}),
    );
    let view = s.choose(&json!("B1"));
    let mut item = report(&view);
    item["idempotency_key"] = json!(key());
    s.call(&qa, IMPORT, item.clone()).unwrap();
    db.execute(
        "UPDATE connections SET roles='[\"owner\"]' WHERE instance='code'",
        [],
    )
    .unwrap();
    assert_eq!(s.call(&qa, IMPORT, item).unwrap_err().code, "not_found");
    let query = json!({"task_id":s.task,"cycle_id":view["cycle_id"]});
    assert_eq!(
        s.call(&qa, "qa.assist", query.clone()).unwrap_err().code,
        "not_found"
    );
    let task = json!({"task_id":s.task});
    for op in ["qa.assist", "task.history", "task.context"] {
        assert!(
            !s.call(&qa, op, task.clone())
                .unwrap()
                .to_string()
                .contains("smoke.8")
        );
    }
    assert_eq!(s.ok("qa.assist", query)["report_count"], 1);
}
