use potask_store::{KnowledgeTrust, Result, Store, backup};
use rusqlite::Connection;
use serde_json::{Value, json};
use tempfile::TempDir;
use uuid::Uuid;

#[path = "knowledge/attempts.rs"]
mod attempts;

const PASSWORD: &str = "a test user's password";

fn key() -> String {
    Uuid::new_v4().to_string()
}

fn login(db: &Store, username: &str, activation: Option<&str>) -> Value {
    let mut args = json!({"username":username,"password":PASSWORD});
    let op = if let Some(code) = activation {
        args["code"] = json!(code);
        "auth.activate"
    } else {
        "auth.login"
    };
    db.call(op, "", args).unwrap()
}

struct Fixture {
    dir: TempDir,
    store: Store,
    owner: String,
    trust: KnowledgeTrust,
    task: Value,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        Store::init(dir.path(), "start").unwrap();
        let db = Store::open(dir.path()).unwrap();
        db.knowledge_enable().unwrap();
        db.knowledge_enable().unwrap();
        let owner = login(&db, "lead", Some("start"))["token"]
            .as_str()
            .unwrap()
            .to_string();
        let project = db
            .call(
                "project.create",
                &owner,
                json!({"name":"Tide","key":"TIDE","idempotency_key":key()}),
            )
            .unwrap();
        let trust = KnowledgeTrust {
            installation_id: "tracker".into(),
            peer_id: "knowledge".into(),
            epoch: "v1".into(),
            project_id: project["id"].as_str().unwrap().into(),
            space_id: "design".into(),
        };
        let task=db.call("task.create",&owner,json!({
            "project_id":trust.project_id,"title":"Review","description":"Private","idempotency_key":key()
        })).unwrap();
        Self {
            dir,
            store: db,
            owner,
            trust,
            task,
        }
    }

    fn db(&self) -> Connection {
        Connection::open(self.dir.path().join("potask.db")).unwrap()
    }

    fn owner(&self, op: &str, mut v: Value) -> Value {
        v["project_id"] = json!(self.trust.project_id);
        v["idempotency_key"] = json!(key());
        self.store.call(op, &self.owner, v).unwrap()
    }

    fn user(&self, token: &str, op: &str, mut v: Value) -> Result<Value> {
        v["project_id"] = json!(self.trust.project_id);
        self.store.knowledge_user(&self.trust, token, op, &v)
    }

    fn peer(&self, op: &str, v: &Value) -> Result<Value> {
        self.store.knowledge_peer(&self.trust, op, v)
    }

    fn start(&self, token: &str) -> Value {
        let args = json!({"idempotency_key":key()});
        let current = self.user(token, "knowledge.start", args.clone()).unwrap();
        assert_eq!(current["state"], "pending");
        assert_eq!(self.user(token, "knowledge.start", args).unwrap(), current);
        assert!(Uuid::parse_str(current["pairing_code"].as_str().unwrap()).is_ok());
        current
    }

    fn approve(&self, pending: &Value) -> Value {
        let code = json!({"pairing_code":pending["pairing_code"]});
        let username = self.peer("pair.inspect", &code).unwrap()["username"].clone();
        let approve = json!({"pairing_code":pending["pairing_code"],"binding_id":"b_1",
            "remote_name":"lead","expires_at":chrono::Utc::now().timestamp()+3600});
        let result = self.peer("pair.approve", &approve).unwrap();
        assert_eq!(result["username"], username);
        assert_eq!(result["generation"], pending["generation"]);
        assert_eq!(self.peer("pair.approve", &approve).unwrap(), result);
        assert_eq!(
            self.peer("pair.inspect", &code).unwrap_err().code,
            "not_found"
        );
        let mut modified = approve.clone();
        modified["binding_id"] = json!("b_2");
        assert_eq!(
            self.peer("pair.approve", &modified).unwrap_err().code,
            "not_found"
        );
        approve
    }

    fn pair(&self, token: &str) -> Value {
        let pending = self.start(token);
        self.approve(&pending);
        let args = json!({"idempotency_key":key(),"generation":pending["generation"]});
        let active = self.user(token, "knowledge.confirm", args.clone()).unwrap();
        assert_eq!(active["state"], "active");
        assert_eq!(active, self.user(token, "knowledge.confirm", args).unwrap());
        json!({"binding_id":"b_1","generation":active["generation"],"task_id":self.task["key"],"intent":"read"})
    }
}

#[test]
fn pairing_requires_both_decisions_and_original_session() {
    let f = Fixture::new();
    let pending = f.start(&f.owner);
    let other = login(&f.store, "lead", None);
    let other = other["token"].as_str().unwrap();
    let status = f.user(other, "knowledge.status", json!({})).unwrap();
    assert!(status.get("pairing_code").is_none());
    let confirm = json!({"generation":pending["generation"],"idempotency_key":key()});
    assert!(
        f.user(&f.owner, "knowledge.confirm", confirm.clone())
            .is_err()
    );
    let mut wrong = f.trust.clone();
    wrong.epoch = "v2".into();
    let code = json!({"pairing_code":pending["pairing_code"]});
    assert!(
        f.store
            .knowledge_peer(&wrong, "pair.inspect", &code)
            .is_err()
    );
    let approval = f.approve(&pending);
    let other_status = f.user(other, "knowledge.status", json!({})).unwrap();
    assert_eq!(other_status["state"], "pending");
    assert!(other_status.get("remote_name").is_none());
    let preview = json!({"binding_id":"b_1","generation":pending["generation"],"task_id":"TIDE-1","intent":"read"});
    assert!(f.peer("task.preview", &preview).is_err());
    assert!(f.user(other, "knowledge.confirm", confirm.clone()).is_err());
    let review = f.user(&f.owner, "knowledge.status", json!({})).unwrap();
    assert_eq!(review["state"], "review");
    assert_eq!(review["remote_name"], "lead");
    assert!(review.get("pairing_code").is_none());
    f.user(&f.owner, "knowledge.confirm", confirm).unwrap();
    assert!(f.peer("pair.approve", &approval).is_err());
    let task = f.peer("task.preview", &preview).unwrap();
    assert_eq!(
        task,
        f.owner("task.preview", json!({"task_id":f.task["id"]}))
    );
    assert_eq!(task.as_object().unwrap().len(), 7);
    for trust in [
        wrong,
        KnowledgeTrust {
            peer_id: "elsewhere".into(),
            ..f.trust.clone()
        },
        KnowledgeTrust {
            installation_id: "elsewhere".into(),
            ..f.trust.clone()
        },
        KnowledgeTrust {
            project_id: "elsewhere".into(),
            ..f.trust.clone()
        },
        KnowledgeTrust {
            space_id: "elsewhere".into(),
            ..f.trust.clone()
        },
    ] {
        assert_eq!(
            f.store
                .knowledge_peer(&trust, "task.preview", &preview)
                .unwrap_err()
                .code,
            "not_found"
        );
    }
    let revoke = json!({"generation":pending["generation"],"idempotency_key":key()});
    for _ in 0..2 {
        assert_eq!(
            f.user(other, "knowledge.revoke", revoke.clone()).unwrap()["state"],
            "unpaired"
        );
    }
    assert!(f.peer("task.preview", &preview).is_err());
}

#[test]
fn current_roles_and_membership_are_required_on_both_paths() {
    let f = Fixture::new();
    let invite = f.owner("member.add", json!({"username":"reviewer","role":"viewer"}));
    let login = login(&f.store, "reviewer", invite["code"].as_str());
    let viewer = login["token"].as_str().unwrap();
    let read = f.pair(viewer);
    let mut manage = read.clone();
    manage["intent"] = json!("manage");
    assert!(f.peer("task.preview", &read).is_ok());
    assert_eq!(
        f.peer("task.preview", &manage).unwrap_err().code,
        "not_found"
    );
    let list = json!({"task_id":f.task["id"]});
    assert_eq!(
        f.user(viewer, "knowledge.list", list.clone()).unwrap()["can_manage"],
        false
    );
    let handoff =
        json!({"task_id":"TIDE-1","expected_revision":1,"idempotency_key":key(),"intent":"link"});
    assert_eq!(
        f.user(viewer, "knowledge.handoff", handoff.clone())
            .unwrap_err()
            .code,
        "forbidden"
    );
    f.owner("member.add", json!({"username":"reviewer","role":"qa"}));
    assert!(f.peer("task.preview", &manage).is_ok());
    let auth = f
        .user(viewer, "knowledge.handoff", handoff.clone())
        .unwrap();
    assert_eq!(auth["task_id"], f.task["id"]);
    assert_eq!(auth["can_manage"], true);
    assert_eq!(
        auth,
        f.user(viewer, "knowledge.handoff", handoff.clone())
            .unwrap()
    );
    let mut changed = handoff;
    changed["expected_revision"] = json!(2);
    assert_eq!(
        f.user(viewer, "knowledge.handoff", changed.clone())
            .unwrap_err()
            .code,
        "idempotency_conflict"
    );
    changed["idempotency_key"] = json!(key());
    assert_eq!(
        f.user(viewer, "knowledge.handoff", changed)
            .unwrap_err()
            .code,
        "revision_conflict"
    );
    f.owner("member.revoke", json!({"user_id":login["user_id"]}));
    f.owner("member.add", json!({"username":"reviewer","role":"qa"}));
    assert_eq!(
        f.user(viewer, "knowledge.status", json!({})).unwrap()["state"],
        "unpaired"
    );
    assert!(f.user(viewer, "knowledge.open", list).is_err());
    assert_eq!(f.peer("task.preview", &read).unwrap_err().code, "not_found");
}

#[test]
fn consent_and_remote_revocation_are_bound_to_generation() {
    let f = Fixture::new();
    let old = f.pair(&f.owner);
    let revoke = json!({"binding_id":"b_1","generation":old["generation"]});
    let wrong = json!({"binding_id":"b_2","generation":old["generation"]});
    assert!(f.peer("pair.revoke", &wrong).is_err());
    f.peer("task.preview", &old).unwrap();
    f.peer("pair.revoke", &revoke).unwrap();
    let new = f.pair(&f.owner);
    assert_ne!(old["generation"], new["generation"]);
    assert!(f.peer("pair.revoke", &revoke).is_err());
    assert!(f.peer("task.preview", &old).is_err());
    f.peer("task.preview", &new).unwrap();
    let another = login(&f.store, "lead", None);
    let token = another["token"].as_str().unwrap();
    assert_eq!(
        f.user(token, "knowledge.status", json!({})).unwrap()["state"],
        "active"
    );
    f.db()
        .execute("UPDATE knowledge_bindings SET expires_at=0", [])
        .unwrap();
    assert!(f.peer("task.preview", &new).is_err());
    assert!(
        f.user(token, "knowledge.list", json!({"task_id":"TIDE-1"}))
            .is_err()
    );
    assert_eq!(
        f.user(token, "knowledge.status", json!({})).unwrap()["state"],
        "unpaired"
    );
}

#[test]
fn retrying_a_revoked_start_cannot_issue_another_code() {
    let f = Fixture::new();
    let start = json!({"idempotency_key":key()});
    let pending = f.user(&f.owner, "knowledge.start", start.clone()).unwrap();
    let revoke = json!({"idempotency_key":key(),"generation":pending["generation"]});
    for _ in 0..2 {
        assert_eq!(
            f.user(&f.owner, "knowledge.revoke", revoke.clone())
                .unwrap()["state"],
            "unpaired"
        );
    }
    assert_eq!(
        f.user(&f.owner, "knowledge.start", start).unwrap_err().code,
        "idempotency_conflict"
    );
    let status = f.user(&f.owner, "knowledge.status", json!({})).unwrap();
    assert_eq!(status["state"], "unpaired");
    assert!(status.get("pairing_code").is_none());
    let fresh = f.start(&f.owner);
    assert_ne!(fresh["generation"], pending["generation"]);
    assert!(f.user(&f.owner, "knowledge.revoke", revoke).is_err());
    assert_eq!(
        f.user(&f.owner, "knowledge.status", json!({})).unwrap(),
        fresh
    );
}

#[test]
fn expired_or_closed_sessions_cannot_finish_pairing() {
    let f = Fixture::new();
    let pending = f.start(&f.owner);
    let code = json!({"pairing_code":pending["pairing_code"]});
    f.db()
        .execute("UPDATE knowledge_bindings SET pair_until=0", [])
        .unwrap();
    assert!(f.peer("pair.inspect", &code).is_err());
    let pending = f.start(&f.owner);
    let approval = f.approve(&pending);
    f.store.call("auth.logout", &f.owner, json!({})).unwrap();
    assert!(f.peer("pair.approve", &approval).is_err());
    let session = login(&f.store, "lead", None);
    let pending = f.start(session["token"].as_str().unwrap());
    f.db().execute("UPDATE sessions SET expires=0", []).unwrap();
    assert!(
        f.peer(
            "pair.inspect",
            &json!({"pairing_code":pending["pairing_code"]})
        )
        .is_err()
    );
}

#[test]
fn disable_revokes_unfinished_pairing_even_after_peer_confirmation() {
    let f = Fixture::new();
    for approve in [false, true] {
        let pending = f.start(&f.owner);
        if approve {
            f.approve(&pending);
        }
        f.store.knowledge_disable_attempts().unwrap();
        f.store.knowledge_enable().unwrap();
        assert_eq!(
            f.user(&f.owner, "knowledge.status", json!({})).unwrap()["state"],
            "unpaired"
        );
        assert!(
            f.peer(
                "pair.inspect",
                &json!({"pairing_code":pending["pairing_code"]})
            )
            .is_err()
        );
        assert!(
            f.user(
                &f.owner,
                "knowledge.confirm",
                json!({"generation":pending["generation"],"idempotency_key":key()})
            )
            .is_err()
        );
    }
    let active = f.pair(&f.owner);
    f.store.knowledge_disable_attempts().unwrap();
    f.store.knowledge_enable().unwrap();
    f.peer("task.preview", &active).unwrap();
}

#[test]
fn migration_and_certificate_rollback_cannot_restore_old_grants() {
    let f = Fixture::new();
    // A pre-M16 installation can contain several old grants, but no record
    // of the last trusted configuration. Re-pair once on first upgrade.
    let epoch = &f.trust.epoch;
    let legacy = f.pair(&f.owner);
    f.db().execute_batch("DROP TABLE knowledge_state").unwrap();
    let work = tempfile::tempdir().unwrap();
    backup::create(f.dir.path(), &work.path().join("legacy")).unwrap();
    f.store.knowledge_enable_for(epoch).unwrap();
    assert!(f.peer("task.preview", &legacy).is_err());
    let current = f.pair(&f.owner);
    f.store.knowledge_enable_for(epoch).unwrap();
    f.peer("task.preview", &current).unwrap();
    f.store.knowledge_enable_for("rotated").unwrap();
    assert!(
        f.user(
            &f.owner,
            "knowledge.start",
            json!({"idempotency_key":key()})
        )
        .is_err()
    );
    f.store.knowledge_enable_for(epoch).unwrap();
    assert!(f.peer("task.preview", &current).is_err());
    let latest = f.pair(&f.owner);
    f.db()
        .execute("UPDATE knowledge_state SET version=99", [])
        .unwrap();
    assert_eq!(
        f.store.knowledge_enable_for(epoch).unwrap_err().code,
        "unsupported_version"
    );
    assert!(f.peer("task.preview", &latest).is_err());
}

#[test]
fn consent_is_local_and_never_appears_in_portable_snapshots() {
    let f = Fixture::new();
    let agent = f.owner(
        "agent.create",
        json!({"name":"Worker","scopes":["task.get"]}),
    );
    assert!(
        f.user(
            agent["token"].as_str().unwrap(),
            "knowledge.start",
            json!({"idempotency_key":key()})
        )
        .is_err()
    );
    let read = f.pair(&f.owner);
    let work = tempfile::tempdir().unwrap();
    let copy = work.path().join("snapshot");
    backup::create(f.dir.path(), &copy).unwrap();
    backup::verify(&copy).unwrap();
    let db = Connection::open(copy.join("potask.db")).unwrap();
    assert!(
        !db.prepare("SELECT 1 FROM sqlite_schema WHERE name GLOB 'knowledge_*'")
            .unwrap()
            .exists([])
            .unwrap()
    );
    drop(db);
    let restored = work.path().join("restored");
    backup::restore(&copy, &restored, "activation").unwrap();
    let store = Store::open(&restored).unwrap();
    store.knowledge_enable().unwrap();
    assert_eq!(
        store
            .knowledge_peer(&f.trust, "task.preview", &read)
            .unwrap_err()
            .code,
        "recovery_pending"
    );
    login(&store, "lead", Some("activation"));
    backup::resume(&restored).unwrap();
    assert_eq!(
        store
            .knowledge_peer(&f.trust, "task.preview", &read)
            .unwrap_err()
            .code,
        "not_found"
    );
    f.peer("task.preview", &read).unwrap();
}
