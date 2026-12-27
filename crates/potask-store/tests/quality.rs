use potask_store::{Result, Store};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use tempfile::TempDir;
use uuid::Uuid;

struct Site {
    root: TempDir,
    db: Store,
    owner: String,
    project: String,
}
fn key() -> String {
    Uuid::new_v4().to_string()
}
impl Site {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        Store::init(root.path(), "test-code").unwrap();
        let db = Store::open(root.path()).unwrap();
        let owner = Self::login(&db, "test-code", "lead");
        let p = db
            .call(
                "project.create",
                &owner,
                json!({"name":"Tide","key":"TIDE","idempotency_key":key()}),
            )
            .unwrap();
        Self {
            root,
            db,
            owner,
            project: p["id"].as_str().unwrap().to_string(),
        }
    }
    fn login(db: &Store, code: &str, name: &str) -> String {
        db.call(
            "auth.activate",
            "",
            json!({"code":code,"username":name,"password":"temporary-password"}),
        )
        .unwrap()["token"]
            .as_str()
            .unwrap()
            .to_string()
    }
    fn call(&self, user: &str, op: &str, mut input: Value) -> Result<Value> {
        input["project_id"] = json!(self.project);
        if input["idempotency_key"].is_null() {
            input["idempotency_key"] = json!(key())
        }
        self.db.call(op, user, input)
    }
    fn ok(&self, op: &str, input: Value) -> Value {
        self.call(&self.owner, op, input).unwrap()
    }
    fn invite(&self, name: &str, role: &str) -> String {
        let invitation = self.ok("member.add", json!({"username":name,"role":role}));
        Self::login(&self.db, invitation["code"].as_str().unwrap(), name)
    }
    fn task(&self) -> Value {
        self.ok(
            "task.create",
            json!({"type":"bug","title":"Маяк","qa_required":true}),
        )
    }
    fn manual(&self, name: &str) -> Value {
        self.ok(
            "package.create",
            json!({"name":name,"platform":"Win64","sha256":"a".repeat(64),"size":42}),
        )["id"]
            .clone()
    }
    fn state(&self, task: &Value) -> Value {
        self.ok("task.get", json!({"task_id":task}))
    }
    fn choose(&self, task: &Value, id: &Value) -> Value {
        self.ok("qa.select",json!({"task_id":task,"candidate_id":id,"expected_revision":self.state(task)["revision"]}))
    }
    fn verdict(view: &Value, result: &str) -> Value {
        json!({"task_id":view["task_id"],"candidate_id":view["candidate_id"],"cycle_id":view["cycle_id"],
            "result":result,"scenario":"Загрузить сохранение три раза","expected_revision":view["revision"]})
    }
    fn connection(&self) -> Connection {
        Connection::open(self.root.path().join("potask.db")).unwrap()
    }
}

#[test]
fn qa_role_current_revision_candidate_and_cycle_are_all_required() {
    let s = Site::new();
    let qa = s.invite("tester", "qa");
    let id = s.task()["id"].clone();
    let first = s.manual("Tide-A");
    let second = s.manual("Tide-B");
    let start = s.choose(&id, &first);
    assert_eq!(start["candidate"]["origin"], "manual");
    assert_eq!(start["revision"], 2);
    assert_eq!(s.state(&id)["status"], "in_review");
    let close = json!({"task_id":id,"status":"done","expected_revision":2});
    for user in [&s.owner, &qa] {
        assert_eq!(
            s.call(user, "task.transition", close.clone())
                .unwrap_err()
                .code,
            "qa_required"
        );
    }
    let board = s.ok("board.get", json!({}));
    let drag = json!({"task_id":id,"task_revision":2,"status":"done","expected_revision":board["revision"]});
    assert_eq!(
        s.call(&qa, "task.move", drag).unwrap_err().code,
        "qa_required"
    );
    let old = Site::verdict(&start, "passed");
    assert_eq!(
        s.call(&s.owner, "qa.verdict", old.clone())
            .unwrap_err()
            .code,
        "forbidden"
    );
    let latest = s.choose(&id, &second);
    assert_ne!(latest["cycle_id"], start["cycle_id"]);
    assert_eq!(latest["revision"], 3);
    assert_eq!(
        s.call(&qa, "qa.verdict", old).unwrap_err().code,
        "revision_conflict"
    );
    for k in ["candidate_id", "cycle_id"] {
        let mut tampered = Site::verdict(&latest, "passed");
        tampered[k] = start[k].clone();
        assert_eq!(
            s.call(&qa, "qa.verdict", tampered).unwrap_err().code,
            "qa_conflict"
        );
    }
    let mut fail = Site::verdict(&latest, "failed");
    assert_eq!(
        s.call(&qa, "qa.verdict", fail.clone()).unwrap_err().code,
        "invalid_input"
    );
    fail["comment"] = json!("Вторая загрузка завершилась ошибкой");
    assert_eq!(
        s.call(&qa, "qa.verdict", fail.clone()).unwrap_err().code,
        "invalid_input"
    );
    fail["expected"] = json!("Открылась сцена");
    fail["actual"] = json!("Клиент закрылся");
    let failed = s.call(&qa, "qa.verdict", fail).unwrap();
    assert!(failed["cycle_id"].is_null());
    assert_eq!(s.state(&id)["status"], "in_progress");
    let retry = s.choose(&id, &second);
    assert_ne!(retry["cycle_id"], latest["cycle_id"]);
    let mut pass = Site::verdict(&retry, "passed");
    pass["idempotency_key"] = json!(key());
    let done = s.call(&qa, "qa.verdict", pass.clone()).unwrap();
    assert_eq!(done, s.call(&qa, "qa.verdict", pass).unwrap());
    assert_eq!(s.state(&id)["status"], "done");
    let history = done["verdicts"].as_array().unwrap();
    assert_eq!(history.len(), 2);
    assert_eq!(history[0]["result"], "passed");
    assert_eq!(history[0]["candidate"], retry["candidate"]);
    assert_eq!(history[1]["result"], "failed");
    assert_eq!(history[1]["reviewer"], "tester");
    let update = json!({"task_id":id,"expected_revision":done["revision"],"platform":"Linux"});
    assert_eq!(
        s.call(&s.owner, "task.update", update).unwrap_err().code,
        "qa_conflict"
    );
    let reopen=s.ok("task.transition",json!({"task_id":id,"status":"in_progress","reason":"Новое падение","expected_revision":done["revision"]}));
    let view = s.ok("qa.get", json!({"task_id":id}));
    assert!(view["cycle_id"].is_null());
    assert_eq!(view["verdicts"], done["verdicts"]);
    assert_eq!(
        s.call(
            &qa,
            "task.transition",
            json!({"task_id":id,"status":"done","expected_revision":reopen["revision"]})
        )
        .unwrap_err()
        .code,
        "qa_required"
    );
}

#[test]
fn qa_profile_checks_are_atomic_scoped_and_do_not_follow_a_replacement() {
    let s = Site::new();
    let qa = s.invite("animator QA", "qa");
    let member = s.invite("artist", "member");
    let task = s.ok(
        "task.create",
        json!({"type":"bug","title":"Camera jitter","qa_required":true,"qa_profile":"animation"}),
    );
    let id = &task["id"];
    let a = s.manual("A");
    let b = s.manual("B");
    let q = s.choose(id, &a);
    assert_eq!(q["required_checks"], json!(["automation", "gpu"]));
    let submit = |view: &Value, kind: &str| {
        let mut v = Site::verdict(view, "passed");
        v["check_kind"] = json!(kind);
        v
    };
    for bad in [
        Site::verdict(&q, "passed"),
        submit(&q, "manual"),
        submit(&q, "gpu"),
    ] {
        assert_eq!(
            s.call(&qa, "qa.verdict", bad).unwrap_err().code,
            "invalid_input"
        );
    }
    let mut automated = submit(&q, "automation");
    automated["scenario"] = json!("NullRHI");
    automated["idempotency_key"] = json!(key());
    let partial = s.call(&qa, "qa.verdict", automated.clone()).unwrap();
    assert_eq!(partial, s.call(&qa, "qa.verdict", automated).unwrap());
    assert_eq!(partial["checks"].as_array().unwrap().len(), 1);
    assert_eq!(partial["verdicts"], json!([]));
    assert_eq!(s.state(id)["status"], "in_review");
    let rev = &partial["revision"];
    assert_eq!(
        s.call(
            &member,
            "task.update",
            json!({"task_id":id,"qa_profile":"logic","expected_revision":rev})
        )
        .unwrap_err()
        .code,
        "forbidden"
    );
    assert_eq!(
        s.call(
            &qa,
            "task.transition",
            json!({"task_id":id,"status":"done","expected_revision":rev})
        )
        .unwrap_err()
        .code,
        "qa_required"
    );
    assert_eq!(
        s.call(&qa, "qa.verdict", submit(&partial, "automation"))
            .unwrap_err()
            .code,
        "qa_conflict"
    );
    let fresh = s.choose(id, &b);
    assert_eq!(fresh["checks"], json!([]));
    let mut gpu = submit(&fresh, "gpu");
    gpu["device"] = json!("RTX 4070");
    gpu["graphics_api"] = json!("NullRHI");
    assert_eq!(
        s.call(&qa, "qa.verdict", gpu.clone()).unwrap_err().code,
        "invalid_input"
    );
    gpu["graphics_api"] = json!("Vulkan");
    let first = s.call(&qa, "qa.verdict", gpu).unwrap();
    assert_eq!(s.state(id)["status"], "in_review");
    let done = s
        .call(&qa, "qa.verdict", submit(&first, "automation"))
        .unwrap();
    assert_eq!(s.state(id)["status"], "done");
    assert_eq!(done["verdicts"][0]["checks"], done["checks"]);
    assert_eq!(done["checks"][0]["device"], "RTX 4070");
    assert_eq!(done["candidate_id"], b);
    assert_eq!(
        s.call(
            &s.owner,
            "task.update",
            json!({"task_id":id,"qa_profile":"logic","expected_revision":done["revision"]})
        )
        .unwrap_err()
        .code,
        "invalid_input"
    );
}

#[test]
fn changing_profile_retires_selection_and_v4_verdict_keeps_unknown_method() {
    let s = Site::new();
    let qa = s.invite("tester", "qa");
    let id = s.task()["id"].clone();
    let pkg = s.manual("legacy");
    let active = s.choose(&id, &pkg);
    s.ok(
        "task.update",
        json!({"task_id":id,"qa_profile":"camera","expected_revision":active["revision"]}),
    );
    let view = s.ok("qa.get", json!({"task_id":id}));
    assert!(view["cycle_id"].is_null());
    assert_eq!(view["required_checks"], json!(["manual", "gpu"]));
    let old = s.task()["id"].clone();
    let original = s.choose(&old, &pkg);
    let passed = s
        .call(&qa, "qa.verdict", Site::verdict(&original, "passed"))
        .unwrap();
    let db = s.connection();
    let drop_v6 = "DROP VIEW psina_owners; DROP VIEW psina_policy;
                   DROP TRIGGER psina_rotate_assignment;
                   DROP TRIGGER psina_release_assignment;
                   DROP TRIGGER psina_agent_active;
                   DROP TABLE psina_leases; DROP TABLE psina_lease_grants;
                   DROP TABLE psina_pilot; DROP TABLE psina_logins;
                   DROP TABLE psina_links; DROP TABLE psina_state;
                   ALTER TABLE users DROP COLUMN active;
                   ALTER TABLE connections DROP COLUMN permalink;
                   DROP TABLE qa_reports; DROP TABLE release_approvals;";
    db.execute_batch(&format!("{drop_v6} PRAGMA user_version=5;"))
        .unwrap();
    drop(db);
    let migrated = Store::open(s.root.path()).unwrap();
    let preserved = migrated
        .call(
            "qa.get",
            &s.owner,
            json!({"task_id":old,"project_id":s.project}),
        )
        .unwrap();
    assert_eq!(preserved["verdicts"], passed["verdicts"]);
    assert_eq!(preserved["checks"][0]["kind"], "manual");
    drop(migrated);
    let db = s.connection();
    db.execute_batch(&format!(
        "{drop_v6} DROP TABLE qa_checks; PRAGMA user_version=4;"
    ))
    .unwrap();
    for _ in 0..2 {
        let reopened = Store::open(s.root.path()).unwrap();
        let q = reopened
            .call(
                "qa.get",
                &s.owner,
                json!({"task_id":old,"project_id":s.project}),
            )
            .unwrap();
        assert_eq!(q["verdicts"][0]["id"], passed["verdicts"][0]["id"]);
        assert_eq!(q["verdicts"][0]["candidate"], original["candidate"]);
        assert_eq!(q["verdicts"][0]["checks"], json!([]));
        assert_eq!(q["checks"], json!([]));
    }
}

#[test]
fn blocked_transition_rolls_back_the_verdict() {
    let s = Site::new();
    let qa = s.invite("tester", "qa");
    let id = s.task()["id"].clone();
    let active = s.choose(&id, &s.manual("QA"));
    let blocker = s.task();
    s.ok(
        "link.add",
        json!({"task_id":blocker["id"],"target_id":id,"kind":"blocks"}),
    );
    assert_eq!(
        s.call(&qa, "qa.verdict", Site::verdict(&active, "passed"))
            .unwrap_err()
            .code,
        "task_blocked"
    );
    assert_eq!(s.ok("qa.get", json!({"task_id":id})), active);
    assert_eq!(s.state(&id)["status"], "in_review");
}

#[test]
fn competing_triage_creates_one_bug_and_preserves_history_and_acl() {
    let s = Site::new();
    let member = s.invite("developer", "member");
    let db = s.connection();
    db.execute("INSERT INTO connections(project,instance,kind,roles) VALUES (?,'crash','shnir','[\"owner\",\"member\"]')",[&s.project]).unwrap();
    for id in ["incident-a", "incident-b"] {
        db.execute(
            "INSERT INTO incident_groups(id,project,instance,source_project,issue_id,title)
            VALUES (?1,?2,'crash','tide',?1,'private-title')",
            params![id, s.project],
        )
        .unwrap();
        db.execute("INSERT INTO incident_events(project,instance,source_project,event_id,incident,fingerprint,occurred_at,classification)
            VALUES (?1,'crash','tide',?2,?2,'fingerprint','2026-03-08T11:00:00Z','observed')",params![s.project,id]).unwrap();
    }
    let request = json!({"incident_id":"incident-a","expected_revision":1});
    let (a, b) = std::thread::scope(|scope| {
        let first = scope.spawn(|| s.call(&s.owner, "incident.resolve", request.clone()));
        let other = scope.spawn(|| s.call(&member, "incident.resolve", request.clone()));
        (first.join().unwrap(), other.join().unwrap())
    });
    let group = match (a, b) {
        (Ok(v), Err(e)) | (Err(e), Ok(v)) => {
            assert_eq!(e.code, "revision_conflict");
            v
        }
        _ => panic!("only one triage operation should succeed"),
    };
    let task = &group["task_id"];
    assert_eq!(
        s.ok("task.list", json!({}))["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let issue = s.state(task);
    assert_eq!(issue["qa_required"], true);
    assert_eq!(issue["type"], "bug");
    assert!(!issue.to_string().contains("private-title"));
    let bad = json!({"task_id":task,"qa_required":false,"expected_revision":issue["revision"]});
    assert_eq!(
        s.call(&s.owner, "task.update", bad).unwrap_err().code,
        "qa_required"
    );
    let bad = json!({"task_id":task,"candidate_id":s.manual("Local"),"expected_revision":issue["revision"]});
    assert_eq!(
        s.call(&s.owner, "qa.select", bad).unwrap_err().code,
        "candidate_unverified"
    );
    let link = json!({"task_id":task,"incident_id":"incident-b","expected_revision":1,"idempotency_key":key()});
    let linked = s.call(&member, "incident.resolve", link.clone()).unwrap();
    assert_eq!(
        s.ok("incident.list", json!({"task_id":task}))["items"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let other = s.task();
    let moved = s.ok(
        "incident.resolve",
        json!({"task_id":other["id"],"incident_id":"incident-b",
        "expected_revision":linked["revision"],"reason":"Другая причина"}),
    );
    assert_eq!(moved["history"][0]["task_id"], *task);
    assert_eq!(moved["history"][1]["task_id"], other["id"]);
    db.execute(
        "UPDATE connections SET roles='[\"owner\"]' WHERE project=?",
        [&s.project],
    )
    .unwrap();
    assert_eq!(
        s.call(&member, "incident.list", json!({})).unwrap()["items"],
        json!([])
    );
    assert_eq!(
        s.call(&member, "incident.resolve", link).unwrap_err().code,
        "not_found"
    );
    assert!(
        !s.call(&member, "qa.get", json!({"task_id":task}))
            .unwrap()
            .to_string()
            .contains("private-title")
    );
    assert!(
        !s.call(&member, "task.history", json!({"task_id":task}))
            .unwrap()
            .to_string()
            .contains("private-title")
    );
}

#[test]
fn smelter_snapshot_rechecks_sources_and_hides_revoked_packages() {
    let s = Site::new();
    let qa = s.invite("tester", "qa");
    let id = s.task()["id"].clone();
    let source = json!({"kind":"git","instance":"code","repository":"client","oid":"a".repeat(40)});
    let original = json!({"origin":"smelter","instance":"build","project":"tide","run_id":"job",
        "platform":"win64","attempt_id":"1","lineage":"main","sequence":2,"sources":[source],
        "package":{"sha256":"b".repeat(64),"size":64,"name":"tide.zip"},
        "channel_at_selection":"QA","quality":"confirmed"});
    let db = s.connection();
    for (instance, kind) in [("build", "smelter"), ("code", "git")] {
        db.execute("INSERT INTO connections(project,instance,kind,roles) VALUES (?,?,?,'[\"owner\",\"qa\"]')",params![s.project,instance,kind]).unwrap();
    }
    db.execute(
        "INSERT INTO changesets(id,project,instance,source) VALUES ('fix',?,'code',?)",
        params![s.project, source.to_string()],
    )
    .unwrap();
    db.execute(
        "INSERT INTO packages(id,project,instance,data) VALUES ('B1',?,'build',?)",
        params![s.project, original.to_string()],
    )
    .unwrap();
    let request = json!({"task_id":id,"candidate_id":"B1","expected_revision":1});
    assert_eq!(
        s.call(&s.owner, "qa.select", request).unwrap_err().code,
        "candidate_unverified"
    );
    s.ok(
        "evidence.link",
        json!({"task_id":id,"change_id":"fix","role":"fix","expected_revision":1}),
    );
    let chosen = s.choose(&id, &json!("B1"));
    assert_eq!(chosen["manual_allowed"], false);
    assert_eq!(chosen["candidate"]["package"]["name"], "tide.zip");
    let mut approve = Site::verdict(&chosen, "passed");
    approve["idempotency_key"] = json!(key());
    let update = |data: &Value| {
        db.execute(
            "UPDATE packages SET data=? WHERE id='B1'",
            [data.to_string()],
        )
        .unwrap();
    };
    for field in ["attempt_id", "platform"] {
        let mut tampered = original.clone();
        tampered[field] = json!("changed");
        update(&tampered);
        assert_eq!(
            s.call(&qa, "qa.verdict", approve.clone()).unwrap_err().code,
            "qa_conflict"
        );
    }
    let mut moved = original.clone();
    moved["channel_at_selection"] = json!("Stable");
    update(&moved);
    let view = s.call(&qa, "qa.verdict", approve.clone()).unwrap();
    assert_eq!(view["verdicts"][0]["candidate"], chosen["candidate"]);
    db.execute(
        "UPDATE connections SET roles='[\"owner\"]' WHERE instance='code'",
        [],
    )
    .unwrap();
    let hidden = s.call(&qa, "qa.get", json!({"task_id":id})).unwrap();
    assert!(hidden["candidate_id"].is_null());
    assert!(hidden["cycle_id"].is_null());
    assert_eq!(hidden["verdicts"], json!([]));
    assert_eq!(
        s.call(&qa, "qa.verdict", approve).unwrap_err().code,
        "not_found"
    );
    assert_eq!(s.ok("qa.get", json!({"task_id":id})), view);
}
