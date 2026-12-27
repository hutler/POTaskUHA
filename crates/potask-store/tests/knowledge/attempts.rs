use super::*;
use std::{sync::Barrier, thread};

const SCOPES: &[&str] = &[
    "knowledge.attest",
    "assignment.claim",
    "assignment.renew",
    "assignment.submit",
];
const CHECK: &str = "knowledge.assignment_check";

struct Worker<'a> {
    f: &'a Fixture,
    agent: Value,
    job: Value,
}

impl<'a> Worker<'a> {
    fn new(f: &'a Fixture, scopes: &[&str], named: bool) -> Self {
        let agent = f.owner("agent.create", json!({"name":"Author","scopes":scopes}));
        let mut create = json!({"goal":"Review task","task_id":f.task["id"]});
        if named {
            create["agent_id"] = agent["agent_id"].clone();
        }
        let job = f.owner("assignment.create", create);
        let mut worker = Self { f, agent, job };
        worker.job = worker.advance("assignment.claim").unwrap();
        worker
    }
    fn token(&self) -> &str {
        self.agent["token"].as_str().unwrap()
    }
    fn advance(&self, op: &str) -> Result<Value> {
        let mut v = json!({"project_id":self.f.trust.project_id,"assignment_id":self.job["id"],"idempotency_key":key()});
        if op != "assignment.claim" {
            v["generation"] = self.job["generation"].clone();
        }
        if op == "assignment.submit" {
            v["result"] = json!("Finished");
        }
        self.f.store.call(op, self.token(), v)
    }
    fn request(&self) -> Value {
        json!({"assignment_id":self.job["id"],"generation":self.job["generation"],
            "task_revision":self.f.task["revision"],"challenge_id":key(),"idempotency_key":key()})
    }
    fn attest(&self, v: &Value) -> Result<Value> {
        self.f.user(self.token(), "knowledge.attest", v.clone())
    }
    fn prepare(&self, b: &Value) -> Value {
        let v = self.request();
        let result = self.attest(&v).unwrap();
        assert_eq!(result, self.attest(&v).unwrap());
        assert_eq!(result.as_object().unwrap().len(), 2);
        assert!(result["expires_at"].as_i64().unwrap() <= chrono::Utc::now().timestamp() + 60);
        assert!(potask_ops::bridge::identifier(
            result["attestation"].as_str().unwrap()
        ));
        json!({"mode":"prepare","binding_id":b["binding_id"],"binding_generation":b["generation"],
            "task_id":self.f.task["id"],"task_revision":v["task_revision"],"agent_id":self.agent["agent_id"],
            "assignment_id":v["assignment_id"],"generation":v["generation"],"challenge_id":v["challenge_id"],
            "attestation":result["attestation"]})
    }
    fn review(&self, b: &Value) -> Value {
        let prepare = self.prepare(b);
        let check = self.f.peer(CHECK, &prepare).unwrap();
        assert_eq!(check, self.f.peer(CHECK, &prepare).unwrap());
        assert_eq!(check.as_object().unwrap().len(), 8);
        assert_eq!(check["status"], "running");
        assert!(potask_ops::bridge::identifier(
            check["attempt_ref"].as_str().unwrap()
        ));
        let review = review_request(&prepare, &check);
        assert!(self.f.peer(CHECK, &review).is_err());
        self.advance("assignment.submit").unwrap();
        assert!(self.f.peer(CHECK, &prepare).is_err());
        assert_eq!(self.f.peer(CHECK, &review).unwrap()["status"], "submitted");
        review
    }
}

fn review_request(prepare: &Value, check: &Value) -> Value {
    let mut v = prepare.clone();
    v.as_object_mut().unwrap().remove("challenge_id");
    v.as_object_mut().unwrap().remove("attestation");
    v["mode"] = json!("review");
    v["attempt_ref"] = check["attempt_ref"].clone();
    v
}

#[test]
fn both_grants_a_named_assignment_and_owner_consent_are_mandatory() {
    let f = Fixture::new();
    let worker = Worker::new(&f, SCOPES, true);
    let v = worker.request();
    assert!(worker.attest(&v).is_err());
    f.pair(&f.owner);
    assert!(f.user(&f.owner, "knowledge.attest", v.clone()).is_err());
    let other = Worker::new(&f, SCOPES, true);
    assert!(other.attest(&v).is_err());
    let pool = Worker::new(&f, SCOPES, false);
    assert!(pool.attest(&pool.request()).is_err());
    for absent in ["knowledge.attest", "assignment.submit"] {
        let scopes: Vec<_> = SCOPES.iter().copied().filter(|s| *s != absent).collect();
        let denied = Worker::new(&f, &scopes, true);
        assert!(denied.attest(&denied.request()).is_err());
    }
    let proof = worker.attest(&v).unwrap();
    let mut altered = v.clone();
    altered["challenge_id"] = json!(key());
    assert_eq!(
        worker.attest(&altered).unwrap_err().code,
        "idempotency_conflict"
    );
    assert_eq!(worker.attest(&v).unwrap(), proof);
    let has_scope = |token: &str| {
        f.store
            .call(
                "capabilities",
                token,
                json!({"project_id":f.trust.project_id}),
            )
            .unwrap()["operations"]
            .as_array()
            .unwrap()
            .contains(&json!("knowledge.attest"))
    };
    assert!(!has_scope(&f.owner));
    assert!(has_scope(worker.token()));
}

#[test]
fn only_the_original_proof_can_be_redeemed_and_a_reader_can_review() {
    let f = Fixture::new();
    let owner = f.pair(&f.owner);
    let worker = Worker::new(&f, SCOPES, true);
    let prepare = worker.prepare(&owner);
    let invite = f.owner("member.add", json!({"username":"reader","role":"viewer"}));
    let reader = login(&f.store, "reader", invite["code"].as_str());
    let token = reader["token"].as_str().unwrap();
    let pending = f.start(token);
    f.peer(
        "pair.approve",
        &json!({"pairing_code":pending["pairing_code"],"binding_id":"b_2",
        "remote_name":"Reader","expires_at":chrono::Utc::now().timestamp()+3600}),
    )
    .unwrap();
    f.user(
        token,
        "knowledge.confirm",
        json!({"generation":pending["generation"],"idempotency_key":key()}),
    )
    .unwrap();
    let mut foreign = prepare.clone();
    foreign["binding_id"] = json!("b_2");
    foreign["binding_generation"] = pending["generation"].clone();
    assert!(f.peer(CHECK, &foreign).is_err());
    for field in [
        "task_id",
        "task_revision",
        "generation",
        "agent_id",
        "assignment_id",
        "challenge_id",
        "attestation",
        "binding_id",
        "binding_generation",
    ] {
        let mut invalid = prepare.clone();
        invalid[field] = if invalid[field].is_number() {
            json!(999)
        } else {
            json!(key())
        };
        assert_eq!(f.peer(CHECK, &invalid).unwrap_err().code, "not_found");
    }
    let check = f.peer(CHECK, &prepare).unwrap();
    assert_eq!(check, f.peer(CHECK, &prepare).unwrap());
    assert_eq!(check["task_id"], f.task["id"]);
    assert_eq!(check["assignment_id"], worker.job["id"]);
    worker.advance("assignment.submit").unwrap();
    let review = review_request(&foreign, &check);
    let decision = f.peer(CHECK, &review).unwrap();
    assert_eq!(decision.as_object().unwrap().len(), 8);
    assert_eq!(decision["attempt_ref"], check["attempt_ref"]);
    assert_eq!(decision["status"], "submitted");
    let mut invalid = review.clone();
    invalid["attempt_ref"] = json!(key());
    assert!(f.peer(CHECK, &invalid).is_err());
    f.peer(
        "pair.revoke",
        &json!({"binding_id":"b_1","generation":owner["generation"]}),
    )
    .unwrap();
    f.pair(&f.owner);
    assert!(f.peer(CHECK, &review).is_err());
}

#[test]
fn stale_lease_cancellation_and_task_changes_invalidate_the_proof() {
    let f = Fixture::new();
    let owner = f.pair(&f.owner);
    let mut worker = Worker::new(&f, SCOPES, true);
    let first = worker.prepare(&owner);
    f.db()
        .execute("UPDATE assignments SET lease_until=0", [])
        .unwrap();
    assert!(f.peer(CHECK, &first).is_err());
    worker.job = worker.advance("assignment.claim").unwrap();
    assert_ne!(first["generation"], worker.job["generation"]);
    assert!(f.peer(CHECK, &first).is_err());
    let next = worker.prepare(&owner);
    f.owner(
        "assignment.cancel",
        json!({"assignment_id":worker.job["id"]}),
    );
    assert!(f.peer(CHECK, &next).is_err());
    let worker = Worker::new(&f, SCOPES, true);
    let review = worker.review(&owner);
    f.owner(
        "task.update",
        json!({"task_id":f.task["id"],"expected_revision":1,"title":"Updated"}),
    );
    assert!(f.peer(CHECK, &review).is_err());
    let mut forged = review;
    forged["task_revision"] = json!(2);
    assert!(f.peer(CHECK, &forged).is_err());
}

#[test]
fn only_an_unredeemed_expired_proof_can_be_replaced() {
    let f = Fixture::new();
    let owner = f.pair(&f.owner);
    let worker = Worker::new(&f, SCOPES, true);
    f.db()
        .execute("UPDATE assignments SET lease_until=unixepoch()+25", [])
        .unwrap();
    let v = worker.request();
    let proof = worker.attest(&v).unwrap();
    assert!(proof["expires_at"].as_i64().unwrap() <= chrono::Utc::now().timestamp() + 25);
    worker.advance("assignment.renew").unwrap();
    assert_eq!(worker.attest(&v).unwrap(), proof);
    assert!(worker.attest(&worker.request()).is_err());
    f.db()
        .execute("UPDATE knowledge_attempts SET expires_at=0", [])
        .unwrap();
    assert!(worker.attest(&v).is_err());
    let prepare = worker.prepare(&owner);
    let check = f.peer(CHECK, &prepare).unwrap();
    f.db()
        .execute("UPDATE knowledge_attempts SET expires_at=0", [])
        .unwrap();
    assert!(f.peer(CHECK, &prepare).is_err());
    assert!(worker.attest(&worker.request()).is_err());
    worker.advance("assignment.submit").unwrap();
    assert!(f.peer(CHECK, &review_request(&prepare, &check)).is_ok());
}

#[test]
fn prepare_is_serialized_with_renew_and_submit() {
    let f = Fixture::new();
    let owner = f.pair(&f.owner);
    let worker = Worker::new(&f, SCOPES, true);
    let prepare = worker.prepare(&owner);
    let gate = Barrier::new(3);
    let prepared = thread::scope(|s| {
        let p = s.spawn(|| {
            gate.wait();
            f.peer(CHECK, &prepare)
        });
        let r = s.spawn(|| {
            gate.wait();
            worker.advance("assignment.renew")
        });
        gate.wait();
        worker.advance("assignment.submit").unwrap();
        if let Err(e) = r.join().unwrap() {
            assert_eq!(e.code, "lease_lost");
        }
        p.join().unwrap()
    });
    assert!(f.peer(CHECK, &prepare).is_err());
    match prepared {
        Ok(check) => assert!(f.peer(CHECK, &review_request(&prepare, &check)).is_ok()),
        Err(e) => {
            assert_eq!(e.code, "not_found");
            assert_eq!(
                f.db()
                    .query_row(
                        "SELECT count(*) FROM knowledge_attempts WHERE attempt_ref IS NOT NULL",
                        [],
                        |r| r.get::<_, i64>(0)
                    )
                    .unwrap(),
                0
            );
        }
    }
}

#[test]
fn reactivation_never_revives_pending_or_submitted_attempts() {
    let f = Fixture::new();
    let owner = f.pair(&f.owner);
    let running = Worker::new(&f, SCOPES, true);
    let prepare = running.prepare(&owner);
    let done = Worker::new(&f, SCOPES, true);
    let review = done.review(&owner);
    let waiting = Worker::new(&f, SCOPES, true);
    f.store.clone().knowledge_disable_attempts().unwrap();
    assert!(waiting.attest(&waiting.request()).is_err());
    assert!(f.peer(CHECK, &review).is_err());
    f.store.knowledge_enable().unwrap();
    assert!(f.peer(CHECK, &prepare).is_err());
    assert!(running.attest(&running.request()).is_err());
    assert!(f.peer(CHECK, &review).is_err());
    let next = Worker::new(&f, SCOPES, true);
    let review = next.review(&owner);
    f.owner("agent.revoke", json!({"agent_id":next.agent["agent_id"]}));
    assert!(f.peer(CHECK, &review).is_err());
}

#[test]
fn submitted_proof_is_not_portable_and_lost_owner_rights_are_permanent() {
    let f = Fixture::new();
    let owner = f.pair(&f.owner);
    let worker = Worker::new(&f, SCOPES, true);
    let review = worker.review(&owner);
    let sandbox = tempfile::tempdir().unwrap();
    let copy = sandbox.path().join("snapshot");
    backup::create(f.dir.path(), &copy).unwrap();
    backup::verify(&copy).unwrap();
    let db = Connection::open(copy.join("potask.db")).unwrap();
    assert!(
        !db.prepare("SELECT 1 FROM sqlite_schema WHERE name GLOB 'knowledge_*'")
            .unwrap()
            .exists([])
            .unwrap()
    );
    assert!(
        !db.prepare("SELECT 1 FROM audit WHERE details LIKE '%' || ? || '%'")
            .unwrap()
            .exists([review["attempt_ref"].as_str().unwrap()])
            .unwrap()
    );
    let invitation = f.owner("member.add", json!({"username":"second","role":"owner"}));
    let second = login(&f.store, "second", invitation["code"].as_str());
    f.owner("member.add", json!({"username":"lead","role":"viewer"}));
    assert!(f.peer(CHECK, &review).is_err());
    f.store
        .call(
            "member.add",
            second["token"].as_str().unwrap(),
            json!({
        "project_id":f.trust.project_id,"username":"lead","role":"owner","idempotency_key":key()}),
        )
        .unwrap();
    assert!(f.peer(CHECK, &review).is_err());
}
