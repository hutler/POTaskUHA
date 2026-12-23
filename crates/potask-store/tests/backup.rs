use potask_store::{Store, backup};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::fs;
use tempfile::TempDir;
use uuid::Uuid;

struct Site {
    store: Store,
    root: TempDir,
    token: String,
    project: Value,
    task: Value,
}
fn key() -> String {
    Uuid::new_v4().to_string()
}
fn activate(store: &Store, username: &str, code: &str) -> String {
    store
        .call(
            "auth.activate",
            "",
            json!({"username":username,"code":code,"password":"temporary-password"}),
        )
        .unwrap()["token"]
        .as_str()
        .unwrap()
        .to_string()
}
impl Site {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        Store::init(root.path(), "test-code").unwrap();
        let db = Store::open(root.path()).unwrap();
        let token = activate(&db, "lead", "test-code");
        let project = db
            .call(
                "project.create",
                &token,
                json!({"name":"Tide","key":"TIDE","idempotency_key":key()}),
            )
            .unwrap()["id"]
            .clone();
        let mut s = Self {
            store: db,
            root,
            token,
            project,
            task: Value::Null,
        };
        s.task = s.ok("task.create", json!({"title":"Лодка"}))["id"].clone();
        s
    }
    fn ok(&self, op: &str, mut body: Value) -> Value {
        body["project_id"] = self.project.clone();
        body["idempotency_key"] = json!(key());
        self.store.call(op, &self.token, body).unwrap()
    }
    fn upload(&self, n: usize) -> Value {
        self.ok("attachment.add",json!({"task_id":self.task,"name":format!("build-{n}.txt"),"content_base64":"aGVsbG8="}))
    }
}

#[test]
fn restores_data_without_credentials_and_requires_new_owner() {
    let s = Site::new();
    let dir = s.root.path();
    let data = tempfile::tempdir().unwrap();
    let snap = data.path().join("snapshot");
    let target = data.path().join("restored");
    let member = s.ok(
        "member.add",
        json!({"username":"developer","role":"member"}),
    );
    s.ok("member.add", json!({"username":"deputy","role":"owner"}));
    let agent = s.ok(
        "agent.create",
        json!({"name":"assistant","scopes":["task.get"]}),
    );
    let second = s.ok("task.create", json!({"title":"Пристань"}));
    s.ok(
        "link.add",
        json!({"task_id":s.task,"target_id":second["id"],"kind":"blocks"}),
    );
    s.ok(
        "comment.add",
        json!({"task_id":s.task,"body":"Проверить вечером"}),
    );
    let file = s.upload(1);
    fs::write(dir.join("key.pem"), "host-secret").unwrap();
    let conn = Connection::open(dir.join("potask.db")).unwrap();
    conn.execute("UPDATE page_secret SET secret='private-cursor-key'", [])
        .unwrap();
    conn.execute("INSERT INTO refresh_requests SELECT project,user_id FROM members WHERE role='owner' LIMIT 1",[]).unwrap();
    let report = backup::create(dir, &snap).unwrap();
    assert_eq!(report["status"], "created");
    assert_eq!(report["counts"]["tasks"], 2);
    for counter in ["comments", "links", "attachments", "refresh_requests"] {
        assert_eq!(report["counts"][counter], 1);
    }
    let bytes = fs::read(snap.join("potask.db")).unwrap();
    for secret in [
        "host-secret",
        "private-cursor-key",
        "$argon2",
        member["code"].as_str().unwrap(),
        agent["token"].as_str().unwrap(),
    ] {
        assert!(!bytes.windows(secret.len()).any(|w| w == secret.as_bytes()));
    }
    assert!(!snap.join("key.pem").exists());
    let check = backup::verify(&snap).unwrap();
    assert_eq!(report["checksum"], check["checksum"]);
    assert_eq!(
        backup::restore_approved(&snap, &target, "new-code", "wrong")
            .unwrap_err()
            .code,
        "plan_changed"
    );
    assert!(!target.exists());
    let recovered = backup::restore_approved(
        &snap,
        &target,
        "new-code",
        check["checksum"].as_str().unwrap(),
    )
    .unwrap();
    assert_eq!(recovered["counts"], report["counts"]);
    assert_eq!(recovered["owner"], "lead");
    assert!(backup::paused(&target).unwrap());
    assert_eq!(
        backup::resume(&target).unwrap_err().code,
        "recovery_pending"
    );
    assert_eq!(
        backup::renew_owner(&target, "developer", "renew")
            .unwrap_err()
            .code,
        "forbidden"
    );
    let store = Store::open(&target).unwrap();
    for token in [&s.token, agent["token"].as_str().unwrap()] {
        assert!(
            store
                .call(
                    "task.get",
                    token,
                    json!({"task_id":s.task,"project_id":s.project})
                )
                .is_err()
        );
    }
    assert!(
        store
            .call(
                "auth.login",
                "",
                json!({"username":"lead","password":"temporary-password"})
            )
            .is_err()
    );
    let owner = activate(&store, "lead", "new-code");
    assert_eq!(
        backup::renew_owner(&target, "lead", "renew")
            .unwrap_err()
            .code,
        "forbidden"
    );
    let v = store
        .call(
            "attachment.get",
            &owner,
            json!({"project_id":s.project,"task_id":s.task,"attachment_id":file["id"]}),
        )
        .unwrap();
    assert_eq!(v["content_base64"], "aGVsbG8=");
    backup::renew_owner(&target, "deputy", "renew").unwrap();
    activate(&store, "deputy", "renew");
    backup::resume(&target).unwrap();
    assert!(!backup::paused(&target).unwrap());
    assert!(backup::renew_owner(&target, "deputy", "new").is_err());
    assert!(backup::verify(&snap).is_ok());
    assert!(s.ok("task.get", json!({"task_id":s.task}))["title"].is_string());
}

#[test]
fn damaged_or_occupied_targets_are_never_published() {
    let s = Site::new();
    let root = tempfile::tempdir().unwrap();
    let snap = root.path().join("snap");
    let dest = root.path().join("new");
    let file = s.upload(1);
    backup::create(s.root.path(), &snap).unwrap();
    let manifest = fs::read(snap.join("manifest.json")).unwrap();
    assert!(backup::restore(&snap, &snap.join("nested"), "code").is_err());
    assert!(backup::verify(&snap).is_ok());
    assert_eq!(
        backup::create(s.root.path(), &snap).unwrap_err().code,
        "target_not_empty"
    );
    assert_eq!(fs::read(snap.join("manifest.json")).unwrap(), manifest);
    fs::create_dir(&dest).unwrap();
    fs::write(dest.join("keep"), "existing").unwrap();
    assert_eq!(
        backup::restore(&snap, &dest, "code").unwrap_err().code,
        "target_not_empty"
    );
    assert_eq!(fs::read_to_string(dest.join("keep")).unwrap(), "existing");
    let target = root.path().join("never-created");
    for path in [
        snap.join("attachments").join(file["id"].as_str().unwrap()),
        snap.join("potask.db"),
        snap.join("manifest.json"),
    ] {
        let bytes = fs::read(&path).unwrap();
        fs::write(&path, "bogus").unwrap();
        assert_eq!(
            backup::restore(&snap, &target, "code").unwrap_err().code,
            "backup_invalid"
        );
        assert!(!target.join("potask.db").exists());
        fs::write(path, bytes).unwrap();
    }
    fs::write(snap.join("stray"), "extra").unwrap();
    assert_eq!(backup::verify(&snap).unwrap_err().code, "backup_invalid");
}

#[test]
fn preview_and_schema_are_verified_before_restore() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use std::io::Cursor;
    let s = Site::new();
    let out = tempfile::tempdir().unwrap();
    let first = out.path().join("first");
    let mut image = Cursor::new(Vec::new());
    image::DynamicImage::new_rgb8(4, 4)
        .write_to(&mut image, image::ImageFormat::Png)
        .unwrap();
    let uploaded=s.ok("attachment.add",json!({"task_id":s.task,"name":"image.png","content_base64":STANDARD.encode(image.into_inner())}));
    let report = backup::create(s.root.path(), &first).unwrap();
    assert_eq!(report["file_count"], 2);
    assert_eq!(report["counts"]["attachments"], 1);
    let preview = first
        .join("attachments")
        .join(format!("{}.png", uploaded["id"].as_str().unwrap()));
    fs::write(preview, "bad preview").unwrap();
    assert_eq!(backup::verify(&first).unwrap_err().code, "backup_invalid");
    let db = Connection::open(s.root.path().join("potask.db")).unwrap();
    db.execute_batch("CREATE TRIGGER unwanted AFTER INSERT ON comments BEGIN SELECT 1; END;")
        .unwrap();
    assert_eq!(
        backup::create(s.root.path(), &out.path().join("unexpected"))
            .unwrap_err()
            .code,
        "backup_invalid"
    );
    db.pragma_update(None, "user_version", 999).unwrap();
    assert_eq!(
        backup::create(s.root.path(), &out.path().join("future"))
            .unwrap_err()
            .code,
        "unsupported_version"
    );
}

#[test]
fn qa_history_and_queued_work_survive_without_active_leases() {
    let s = Site::new();
    let out = tempfile::tempdir().unwrap();
    let snap = out.path().join("snap");
    let restored = out.path().join("fresh");
    let invite = s.ok("member.add", json!({"username":"inspector","role":"qa"}));
    let qa = activate(&s.store, "inspector", invite["code"].as_str().unwrap());
    let item = s.ok(
        "task.create",
        json!({"type":"bug","title":"Маяк","qa_required":true}),
    );
    let build = s.ok(
        "package.create",
        json!({"name":"WinBuild","platform":"Win64","sha256":"a".repeat(64),"size":42}),
    );
    let view = s.ok(
        "qa.select",
        json!({"task_id":item["id"],"candidate_id":build["id"],"expected_revision":1}),
    );
    s.store
        .call(
            "qa.verdict",
            &qa,
            json!({"task_id":item["id"],"candidate_id":build["id"],"project_id":s.project,
        "cycle_id":view["cycle_id"],"result":"passed","scenario":"Пройти мост",
        "expected_revision":view["revision"],"idempotency_key":key()}),
        )
        .unwrap();
    let before = s.ok("qa.get", json!({"task_id":item["id"]}));
    let agent = s.ok(
        "agent.create",
        json!({"name":"runner","scopes":["task.get"]}),
    );
    let conn = Connection::open(s.root.path().join("potask.db")).unwrap();
    conn.execute(
        "INSERT INTO assignments(id,project,task,created_by,agent,goal,created_at,deadline,generation,lease_until,status)
         SELECT 'test',?1,?2,id,?3,'follow-up','2026-01-02T03:04:05Z',unixepoch()+600,7,unixepoch()+300,'running' FROM users WHERE admin=1",
        rusqlite::params![s.project.as_str(),s.task.as_str(),agent["agent_id"].as_str()]).unwrap();
    backup::create(s.root.path(), &snap).unwrap();
    let result = backup::restore(&snap, &restored, "new-code").unwrap();
    assert_eq!(result["counts"]["qa_cycles"], 1);
    assert_eq!(result["counts"]["qa_checks"], 1);
    assert_eq!(result["counts"]["verdicts"], 1);
    assert_eq!(result["counts"]["assignments"], 1);
    let fresh = Connection::open(restored.join("potask.db")).unwrap();
    assert!(fresh.prepare("SELECT 1 FROM assignments WHERE status='queued' AND generation=8 AND lease_until IS NULL AND agent IS NULL").unwrap().exists([]).unwrap());
    let store = Store::open(&restored).unwrap();
    let token = activate(&store, "lead", "new-code");
    let after = store
        .call(
            "qa.get",
            &token,
            json!({"task_id":item["id"],"project_id":s.project}),
        )
        .unwrap();
    assert_eq!(before, after);
    let blocked = store
        .call(
            "task.create",
            &token,
            json!({"title":"After restore","project_id":s.project,"idempotency_key":key()}),
        )
        .unwrap_err();
    assert_eq!(blocked.code, "recovery_pending");
    backup::resume(&restored).unwrap();
    store
        .call(
            "task.create",
            &token,
            json!({"title":"After restore","project_id":s.project,"idempotency_key":key()}),
        )
        .unwrap();
}

#[test]
fn committed_attachments_only_during_uploads() {
    let s = Site::new();
    s.upload(1);
    let out = tempfile::tempdir().unwrap();
    let folder = s.root.path().join("attachments");
    fs::write(folder.join(format!("{}.part", key())), b"orphan").unwrap();
    std::thread::scope(|scope| {
        let writer = scope.spawn(|| {
            for n in 2..=40 {
                s.upload(n);
            }
        });
        for n in 1..=3 {
            let path = out.path().join(n.to_string());
            let m = backup::create(s.root.path(), &path).unwrap();
            assert_eq!(m["file_count"], m["counts"]["attachments"]);
            assert_eq!(m["checksum"], backup::verify(&path).unwrap()["checksum"]);
        }
        writer.join().unwrap();
    });
    let last = backup::create(s.root.path(), &out.path().join("final")).unwrap();
    assert_eq!(last["file_count"], 40);
}
