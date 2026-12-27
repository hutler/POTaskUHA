use potask_store::Store;
use rusqlite::{Connection, params};
use serde_json::json;
use sha2::{Digest, Sha256};
use tempfile::TempDir;
use uuid::Uuid;

fn hash(s: &str) -> String {
    format!("{:x}", Sha256::digest(s.as_bytes()))
}

fn legacy() -> (TempDir, Connection) {
    let dir = tempfile::tempdir().unwrap();
    let db = Connection::open(dir.path().join("potask.db")).unwrap();
    db.execute_batch(include_str!("../src/v1.sql")).unwrap();
    db.execute_batch("INSERT INTO users (id,username,lookup,admin,password_hash) VALUES ('alice','Alice','alice',1,'fixture');
        INSERT INTO projects(id,key,name,next_num) VALUES ('p','SEA','Sea',2);
        INSERT INTO members(project,user_id,role) VALUES('p','alice','owner');
        INSERT INTO tasks(id,project,key,number,kind,status,revision,archived,fields)
          VALUES ('t','p','SEA-1',1,'task','todo',1,0,json_object('title','Туман','version','Tide'));
        INSERT INTO comments(id,project,task,author,body,created_at,revision)
          VALUES('c','p','t','alice','Оставить при переносе','2026-01-01',1);").unwrap();
    db.execute(
        "INSERT INTO sessions(digest,user_id,expires) VALUES(?,'alice',unixepoch()+3600)",
        [hash("legacy")],
    )
    .unwrap();
    (dir, db)
}

#[test]
fn upgrade_preserves_data_and_idempotency() {
    let (dir, db) = legacy();
    let key = Uuid::new_v4().to_string();
    let input = json!({"project_id":"p","title":"Туман","version":"Tide","idempotency_key":key});
    let prior = json!({"id":"t","key":"SEA-1","revision":1,"title":"Туман","version":"Tide","type":"task","status":"todo","archived":false,"blocked":false});
    db.execute("INSERT INTO receipts VALUES('alice','p','task.create','[null,null,null,null,null]',?,?,?,unixepoch())",
        params![key,hash(&input.to_string()),prior.to_string()]).unwrap();
    for _ in 0..2 {
        let store = Store::open(dir.path()).unwrap();
        assert_eq!(
            store.call("task.create", "legacy", input.clone()).unwrap(),
            prior
        );
        let board = store
            .call(
                "task.search",
                "legacy",
                json!({"project_id":"p","q":"ТУМАН","sprint":"backlog"}),
            )
            .unwrap();
        assert_eq!(board["total"], 1);
        assert_eq!(board["items"][0]["id"], "t");
        let detail = store
            .call(
                "task.get",
                "legacy",
                json!({"project_id":"p","task_id":"SEA-1"}),
            )
            .unwrap();
        assert_eq!(detail["comments"][0]["body"], "Оставить при переносе");
        let versions = store
            .call("version.list", "legacy", json!({"project_id":"p"}))
            .unwrap();
        assert_eq!(versions["items"], json!([{"name":"Tide"}]));
    }
    assert_eq!(
        db.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        potask_store::SCHEMA_VERSION
    );
}

#[test]
fn legacy_deadlines_survive_upgrade_and_accept_a_start_without_rewriting_other_tasks() {
    let (dir, db) = legacy();
    db.execute_batch(
        "UPDATE tasks SET fields=json_set(fields,'$.due_date','2028-03-01') WHERE id='t';
         INSERT INTO tasks(id,project,key,number,kind,status,revision,archived,fields) VALUES
         ('visible','p','SEA-2',2,'task','done',1,0,json_object('title','Ready')),
         ('hidden','p','SEA-3',3,'task','done',1,1,json_object('title','Archived'));
         INSERT INTO links(id,project,source,target,kind) VALUES
         ('first','p','visible','t','blocks'),('second','p','hidden','t','blocks');
         UPDATE projects SET next_num=4 WHERE id='p';",
    )
    .unwrap();
    let store = Store::open(dir.path()).unwrap();
    let task = json!({"project_id":"p","task_id":"t"});
    let initial = store.call("task.get", "legacy", task.clone()).unwrap();
    assert_eq!(initial["due_date"], "2028-03-01");
    assert!(initial.get("start_date").is_none());
    assert_eq!(initial["revision"], 1);
    for op in ["board.get", "task.search"] {
        let board = store.call(op, "legacy", json!({"project_id":"p"})).unwrap();
        assert_eq!(board["total"], 2);
        assert_eq!(board["items"][0]["blocked_by_ids"], json!(["visible"]));
        assert_eq!(board["items"][0]["due_date"], "2028-03-01");
        assert!(board["items"][1]["start_date"].is_null());
        assert!(board["items"][1]["due_date"].is_null());
    }
    let mut patch = task.clone();
    patch["expected_revision"] = json!(1);
    patch["idempotency_key"] = json!(Uuid::new_v4().to_string());
    patch["start_date"] = json!("2028-03-02");
    assert_eq!(
        store
            .call("task.update", "legacy", patch.clone())
            .unwrap_err()
            .code,
        "invalid_input"
    );
    patch["start_date"] = json!("2028-02-29");
    store.call("task.update", "legacy", patch).unwrap();
    let reopened = Store::open(dir.path()).unwrap();
    let updated = reopened.call("task.get", "legacy", task.clone()).unwrap();
    assert_eq!(updated["start_date"], "2028-02-29");
    assert_eq!(updated["due_date"], "2028-03-01");
    assert_eq!(updated["revision"], 2);
    let history = reopened.call("task.history", "legacy", task).unwrap();
    assert_eq!(history["items"].as_array().unwrap().len(), 1);
    assert_eq!(
        history["items"][0]["details"]["changes"],
        json!({"start_date":{"before":null,"after":"2028-02-29"}})
    );
}

#[test]
fn failed_backfill_rolls_back_schema() {
    let (dir, db) = legacy();
    db.execute("UPDATE tasks SET fields='{}'", []).unwrap();
    assert!(Store::open(dir.path()).is_err());
    assert_eq!(
        db.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        1
    );
    assert_eq!(db.query_row("SELECT count(*) FROM sqlite_master WHERE name IN ('task_plan','assignments','notifications')",[],|r|r.get::<_,i64>(0)).unwrap(),0);
    db.execute("UPDATE tasks SET fields=json_object('title','Туман')", [])
        .unwrap();
    Store::open(dir.path()).unwrap();
}

#[test]
fn expired_replay_requires_resync_and_retains_last_window() {
    let (dir, db) = legacy();
    let store = Store::open(dir.path()).unwrap();
    db.execute_batch(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<512)
        INSERT INTO project_events SELECT 'p',i,'task.create','t' FROM n;",
    )
    .unwrap();
    store.call("comment.add","legacy",json!({"project_id":"p","task_id":"t","body":"hello","idempotency_key":Uuid::new_v4().to_string()})).unwrap();
    let read = |since: i64| {
        store
            .call(
                "event.read",
                "legacy",
                json!({"project_id":"p","since":since}),
            )
            .unwrap()
    };
    assert_eq!(
        read(0),
        json!({"sequence":513,"resync_required":true,"items":[]})
    );
    assert_eq!(read(1)["items"].as_array().unwrap().len(), 512);
    assert_eq!(
        read(512)["items"],
        json!([{"sequence":513,"task_id":"t","kind":"comment.add"}])
    );
    assert_eq!(read(513)["items"], json!([]));
    assert_eq!(
        db.query_row("SELECT count(*) FROM project_events", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        512
    );
}

#[test]
fn v2_and_interrupted_reconciliation_keep_their_checkpoints() {
    let (dir, db) = legacy();
    for sql in [
        include_str!("../src/planning.sql"),
        include_str!("../src/delegation.sql"),
        include_str!("../src/feed.sql"),
    ] {
        db.execute_batch(sql).unwrap();
    }
    db.execute_batch("PRAGMA user_version=2;INSERT INTO project_versions VALUES('p','Tide');")
        .unwrap();
    let config = json!({"schema_version":1,"projects":[{"project_id":"p","root":dir.path(),"connections":[
        {"instance":"source","kind":"lode","project":"game","branch":"main","path":"history.json","roles":["owner"]}]}]});
    let save = |name: &str, data: serde_json::Value| {
        std::fs::write(dir.path().join(name), data.to_string()).unwrap()
    };
    save("integrations.json", config);
    save(
        "history.json",
        json!({"schema_version":1,"instance":"source","project":"game","items":
        (1..=101).map(|revision|json!({"branch":"main","revision":revision,"message":"SEA-1 SEA-1"})).collect::<Vec<_>>()}),
    );
    let store = Store::open(dir.path()).unwrap();
    assert!(store.reconcile(true).unwrap());
    let count = || {
        db.query_row("SELECT count(*) FROM change_links", [], |r| {
            r.get::<_, usize>(0)
        })
        .unwrap()
    };
    assert_eq!(count(), 100);
    db.execute("UPDATE connections SET lease_until=unixepoch()+60", [])
        .unwrap();
    let store = Store::open(dir.path()).unwrap();
    assert!(!store.reconcile(true).unwrap());
    db.execute("UPDATE connections SET lease_until=unixepoch()-1", [])
        .unwrap();
    assert!(store.reconcile(false).unwrap());
    assert_eq!(count(), 101);
    assert!(!store.reconcile(false).unwrap());
    assert!(store.reconcile(true).unwrap());
    assert!(store.reconcile(false).unwrap());
    assert_eq!(count(), 101);
    assert_eq!(
        store
            .call("version.list", "legacy", json!({"project_id":"p"}))
            .unwrap()["items"],
        json!([{"name":"Tide"}])
    );
    save("integrations.json", json!({"schema_version":2}));
    assert!(!store.reconcile(true).unwrap());
    assert_eq!(
        store
            .call("connection.list", "legacy", json!({"project_id":"p"}))
            .unwrap()["items"],
        json!([])
    );
}

#[test]
fn upgrade_v3_twice_preserves_project_and_grants_no_extensions() {
    let (dir, db) = legacy();
    for sql in [
        include_str!("../src/planning.sql"),
        include_str!("../src/delegation.sql"),
        include_str!("../src/feed.sql"),
        include_str!("../src/evidence.sql"),
        include_str!("../src/quality.sql"),
    ] {
        db.execute_batch(sql).unwrap();
    }
    db.pragma_update(None, "user_version", 3).unwrap();
    for _ in 0..2 {
        let store = Store::open(dir.path()).unwrap();
        assert_eq!(
            db.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
                .unwrap(),
            potask_store::SCHEMA_VERSION
        );
        let empty = store
            .call("extension.list", "legacy", json!({"project_id":"p"}))
            .unwrap();
        assert_eq!(empty["items"], json!([]));
        assert_eq!(
            db.query_row("SELECT key FROM tasks WHERE id='t'", [], |r| r
                .get::<_, String>(0))
                .unwrap(),
            "SEA-1"
        );
    }
}
