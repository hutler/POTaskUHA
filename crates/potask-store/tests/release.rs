use potask_store::{Result, Store};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use tempfile::TempDir;
use uuid::Uuid;

struct Site {
    db: Store,
    project: Value,
    owner: String,
    qa: String,
    root: TempDir,
}

fn key() -> String {
    Uuid::new_v4().to_string()
}

impl Site {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        Store::init(root.path(), "setup").unwrap();
        let db = Store::open(root.path()).unwrap();
        let login = |name, code| {
            db.call(
                "auth.activate",
                "",
                json!({
                    "username":name,"code":code,"password":"temporary-password"
                }),
            )
            .unwrap()["token"]
                .as_str()
                .unwrap()
                .to_owned()
        };
        let owner = login("lead", json!("setup"));
        let project = db
            .call(
                "project.create",
                &owner,
                json!({
                    "key":"TIDE","name":"Tide","idempotency_key":key()
                }),
            )
            .unwrap()["id"]
            .clone();
        let invite = db
            .call(
                "member.add",
                &owner,
                json!({
                    "project_id":project,"username":"tester","role":"qa","idempotency_key":key()
                }),
            )
            .unwrap();
        let qa = login("tester", invite["code"].clone());
        Self {
            db,
            project,
            owner,
            qa,
            root,
        }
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

    fn overview(&self) -> Value {
        self.ok("release.overview", json!({}))
    }

    fn manual(&self, name: &str) -> Value {
        self.ok(
            "package.create",
            json!({
                "platform":"Win64","name":name,"sha256":"a".repeat(64),"size":42
            }),
        )["id"]
            .clone()
    }

    fn check(&self, task: &Value, id: &Value, kind: &str) -> Value {
        let selected = self.ok(
            "qa.select",
            json!({
                "task_id":task["id"],"candidate_id":id,"expected_revision":task["revision"]
            }),
        );
        self.call(
            &self.qa,
            "qa.verdict",
            json!({
                "task_id":task["id"],"candidate_id":id,"cycle_id":selected["cycle_id"],
                "result":"passed","scenario":"Запустить игру","check_kind":kind,
                "expected_revision":selected["revision"]
            }),
        )
        .unwrap()
    }
}

fn request(view: &Value) -> Value {
    let g = &view["platforms"][0];
    json!({"expected_revision":view["revision"],"version":g["version"],"platform":g["platform"],
        "candidate_id":g["candidate"]["id"],"idempotency_key":key()})
}

#[test]
fn approval_is_separate_atomic_scoped_and_invalidated_on_reopen() {
    let s = Site::new();
    assert_eq!(s.overview()["platforms"], json!([]));
    let t = s.ok(
        "task.create",
        json!({"type":"bug","title":"Маяк","qa_required":true}),
    );
    let package = s.manual("ship.zip");
    s.check(&t, &package, "manual");
    let passed = s.ok("qa.get", json!({"task_id":t["id"]}));
    let first = s.overview();
    assert_eq!(first["platforms"][0]["ready"], true);
    assert!(first["platforms"][0]["approval"].is_null());
    let mut approve = request(&first);
    assert_eq!(
        s.call(&s.qa, "release.approve", approve.clone())
            .unwrap_err()
            .code,
        "forbidden"
    );
    approve["candidate_id"] = s.manual("other.zip");
    assert_eq!(
        s.call(&s.owner, "release.approve", approve)
            .unwrap_err()
            .code,
        "release_conflict"
    );

    let common = s.ok("task.create", json!({"title":"Общее","type":"task"}));
    assert_eq!(
        s.call(&s.owner, "release.approve", request(&first))
            .unwrap_err()
            .code,
        "revision_conflict"
    );
    let blocked = s.overview();
    assert_eq!(blocked["platforms"][0]["blockers"][0]["id"], common["id"]);
    assert_eq!(
        s.call(&s.owner, "release.approve", request(&blocked))
            .unwrap_err()
            .code,
        "release_conflict"
    );
    s.ok(
        "task.transition",
        json!({"task_id":common["id"],"expected_revision":1,"status":"done"}),
    );

    let approve = request(&s.overview());
    let decision = s.ok("release.approve", approve.clone());
    assert_eq!(s.ok("release.approve", approve.clone()), decision);
    assert_eq!(
        s.call(&s.owner, "release.approve", request(&s.overview()))
            .unwrap_err()
            .code,
        "release_conflict"
    );
    s.ok(
        "task.create",
        json!({"title":"Другой релиз","type":"task","version":"2.0"}),
    );
    let after = s.overview();
    assert_eq!(after["platforms"][0]["approval"]["id"], decision["id"]);
    assert_eq!(after["platforms"][0]["approval"]["approver"], "lead");
    assert_eq!(after["platforms"][1]["ready"], false);
    assert_eq!(s.ok("qa.get", json!({"task_id":t["id"]})), passed);
    s.ok(
        "task.transition",
        json!({"task_id":t["id"],"expected_revision":passed["revision"],
        "status":"in_progress","reason":"Проверить заново"}),
    );
    let after = s.overview();
    assert!(after["platforms"][0]["approval"].is_null());
    assert_eq!(after["platforms"][0]["ready"], false);
    assert_eq!(
        s.call(&s.owner, "release.approve", approve)
            .unwrap_err()
            .code,
        "not_found"
    );
    let db = Connection::open(s.root.path().join("potask.db")).unwrap();
    for sql in [
        "SELECT count(*) FROM release_approvals",
        "SELECT count(*) FROM audit WHERE action='release.approve'",
    ] {
        assert_eq!(db.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap(), 1);
    }
}

#[test]
fn platforms_show_the_latest_verified_package_and_unfinished_checks() {
    let s = Site::new();
    let owner = s.ok("whoami", json!({}));
    let bug = |platform| {
        s.ok(
            "task.create",
            json!({
                "type":"bug","title":"Вода","platform":platform,"qa_required":true,
                "assignee_id":owner["user_id"]
            }),
        )
    };
    let a = bug("Win64");
    let b = bug("win64");
    let old = s.manual("first.zip");
    let new = s.manual("second.zip");
    s.check(&a, &old, "manual");
    s.check(&b, &new, "manual");
    let linux = s.ok(
        "task.create",
        json!({
            "type":"bug","title":"Проверить камеру","qa_required":true,"qa_profile":"camera",
            "platform":"Linux"
        }),
    );
    let pkg = s.ok(
        "package.create",
        json!({
            "platform":"Linux","name":"linux.zip","sha256":"c".repeat(64),"size":99
        }),
    );
    s.check(&linux, &pkg["id"], "manual");
    let groups = s.overview()["platforms"].clone();
    assert_eq!(groups.as_array().unwrap().len(), 2);
    assert_eq!(groups[0]["platform"], "Linux");
    assert_eq!(groups[0]["blockers"][0]["missing_checks"], json!(["gpu"]));
    assert_eq!(groups[1]["candidate"]["id"], new);
    assert_eq!(groups[1]["blockers"][0]["id"], a["id"]);
    assert_eq!(groups[1]["blockers"][0]["assignee"], "lead");
    assert_eq!(
        groups[1]["blockers"][0]["missing_checks"],
        json!(["manual"])
    );
    assert_eq!(groups[1]["ready"], false);
}

#[test]
fn legacy_qa_and_shared_tasks_still_block_beyond_the_display_limit() {
    let s = Site::new();
    let bug = s.ok(
        "task.create",
        json!({"type":"bug","title":"Маяк","qa_required":true}),
    );
    s.check(&bug, &s.manual("rc1.zip"), "manual");
    let db = Connection::open(s.root.path().join("potask.db")).unwrap();
    db.execute("DELETE FROM qa_checks", []).unwrap();
    let previous = s.overview();
    assert_eq!(
        previous["platforms"][0]["candidate"]["package"]["name"],
        "rc1.zip"
    );
    assert_eq!(previous["platforms"][0]["ready"], false);
    db.execute(
        r#"WITH RECURSIVE n(i) AS (SELECT 2 UNION ALL SELECT i+1 FROM n WHERE i<102)
           INSERT INTO tasks(id,project,key,number,kind,status,revision,archived,fields)
           SELECT 't'||i,?,'TIDE-'||i,i,'task','todo',1,0,'{"title":"Общее"}' FROM n"#,
        [s.project.as_str()],
    )
    .unwrap();
    let all = s.overview();
    let group = &all["platforms"][0];
    assert_eq!(group["blocker_count"], 102);
    assert_eq!(group["blockers"].as_array().unwrap().len(), 100);
    assert_eq!(group["blockers"][0]["id"], bug["id"]);
    assert_eq!(
        s.call(&s.owner, "release.approve", request(&all))
            .unwrap_err()
            .code,
        "release_conflict"
    );
}

#[test]
fn package_composition_and_permissions_are_rechecked_before_approval_and_replay() {
    let s = Site::new();
    let t = s.ok(
        "task.create",
        json!({"type":"bug","title":"Шейдер","qa_required":true}),
    );
    let source = json!({"kind":"git","instance":"code","repository":"client","oid":"a".repeat(40)});
    let package = json!({"origin":"smelter","instance":"build","project":"tide","run_id":"job",
        "platform":"win64","attempt_id":"1","lineage":"main","sequence":2,"sources":[source],
        "package":{"sha256":"b".repeat(64),"size":64,"name":"private.zip"},"quality":"confirmed"});
    let db = Connection::open(s.root.path().join("potask.db")).unwrap();
    for (instance, kind) in [("build", "smelter"), ("code", "git")] {
        db.execute(r#"INSERT INTO connections(project,instance,kind,roles) VALUES (?,?,?,'["owner","qa"]')"#,
            params![s.project.as_str(),instance,kind]).unwrap();
    }
    db.execute(
        "INSERT INTO changesets(id,project,instance,source) VALUES ('fix',?,'code',?)",
        params![s.project.as_str(), source.to_string()],
    )
    .unwrap();
    db.execute(
        "INSERT INTO packages(id,project,instance,data) VALUES ('pkg',?,'build',?)",
        params![s.project.as_str(), package.to_string()],
    )
    .unwrap();
    s.ok(
        "evidence.link",
        json!({"task_id":t["id"],"change_id":"fix","role":"fix","expected_revision":1}),
    );
    let t = s.ok("task.get", json!({"task_id":t["id"]}));
    let passed = s.check(&t, &json!("pkg"), "manual");
    let approval = request(&s.overview());
    db.execute(
        "UPDATE packages SET data=json_set(data,'$.attempt_id','2')",
        [],
    )
    .unwrap();
    assert_eq!(
        s.call(&s.owner, "release.approve", approval.clone())
            .unwrap_err()
            .code,
        "release_conflict"
    );
    db.execute("UPDATE packages SET data=?", [package.to_string()])
        .unwrap();
    db.execute(
        "INSERT INTO incident_groups(id,project,instance,source_project,issue_id,title,task)
         VALUES ('hidden',?,'shnir','client','incident','Private incident',?)",
        params![s.project.as_str(), t["id"].as_str()],
    )
    .unwrap();
    db.execute(
        "INSERT INTO incident_events(project,instance,source_project,event_id,incident,fingerprint,occurred_at,cycle,classification)
         VALUES (?,'shnir','client','event','hidden','test','2026-03-01',?,'reopen')",
        params![s.project.as_str(),passed["cycle_id"].as_str()],
    ).unwrap();
    let alert = s.overview();
    assert_eq!(alert["platforms"][0]["ready"], false);
    assert_eq!(alert["platforms"][0]["blockers"][0]["status"], "done");
    assert!(!alert.to_string().contains("Private incident"));
    assert_eq!(
        s.call(&s.owner, "release.approve", approval.clone())
            .unwrap_err()
            .code,
        "release_conflict"
    );
    db.execute("UPDATE incident_events SET classification='late'", [])
        .unwrap();
    s.ok("release.approve", approval.clone());
    db.execute("UPDATE incident_events SET classification='reopen'", [])
        .unwrap();
    assert!(s.overview()["platforms"][0]["approval"].is_null());
    db.execute("UPDATE incident_events SET cycle=NULL", [])
        .unwrap();
    assert!(s.overview()["platforms"][0]["approval"]["id"].is_string());
    db.execute(
        "UPDATE connections SET roles='[]' WHERE instance='code'",
        [],
    )
    .unwrap();
    let hidden = s.overview();
    assert!(hidden["platforms"][0]["candidate"].is_null());
    assert!(hidden["platforms"][0]["approval"].is_null());
    assert!(!hidden.to_string().contains("private.zip"));
    assert_eq!(
        s.call(&s.owner, "release.approve", approval)
            .unwrap_err()
            .code,
        "not_found"
    );
}
