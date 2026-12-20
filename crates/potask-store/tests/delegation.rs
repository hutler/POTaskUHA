use potask_store::{Result, Store};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::sync::{Arc, Barrier};
use tempfile::TempDir;
use uuid::Uuid;

const SCOPES: &[&str] = &[
    "task.context",
    "assignment.list",
    "assignment.claim",
    "assignment.renew",
    "assignment.submit",
    "proposal.create",
    "proposal.list",
];
struct Fixture {
    root: TempDir,
    store: Store,
    owner: String,
    project: String,
    task: String,
    agents: Vec<Value>,
}

impl Fixture {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        Store::init(root.path(), "test-code").unwrap();
        let db = Store::open(root.path()).unwrap();
        let user = db
            .call(
                "auth.activate",
                "",
                json!({"code":"test-code","username":"leader","password":"random-test-password"}),
            )
            .unwrap();
        let owner = user["token"].as_str().unwrap().to_string();
        let project = db
            .call(
                "project.create",
                &owner,
                json!({"name":"Tide","key":"TIDE","idempotency_key":Uuid::new_v4().to_string()}),
            )
            .unwrap();
        let mut f = Self {
            root,
            store: db,
            owner,
            project: project["id"].as_str().unwrap().to_string(),
            task: String::new(),
            agents: Vec::new(),
        };
        let task = f.ok(
            "task.create",
            json!({"title":"Маяк","description":"load","assignee_id":user["user_id"]}),
        );
        f.task = task["id"].as_str().unwrap().to_string();
        for name in ["Alpha", "Beta"] {
            let agent = f.ok("agent.create", json!({"name":name,"scopes":SCOPES}));
            f.agents.push(agent);
        }
        f
    }
    fn token(&self, index: usize) -> &str {
        self.agents[index]["token"].as_str().unwrap()
    }
    fn call(&self, token: &str, op: &str, mut v: Value) -> Result<Value> {
        v["project_id"] = json!(self.project);
        if v["idempotency_key"].is_null() {
            v["idempotency_key"] = json!(Uuid::new_v4().to_string())
        }
        self.store.call(op, token, v)
    }
    fn ok(&self, op: &str, v: Value) -> Value {
        self.call(&self.owner, op, v).unwrap()
    }
    fn agent(&self, op: &str, v: Value) -> Value {
        self.call(self.token(0), op, v).unwrap()
    }
    fn job(&self) -> Value {
        self.ok(
            "assignment.create",
            json!({"task_id":self.task,"goal":"Проверить сборку"}),
        )["id"]
            .clone()
    }
    fn submit(&self) -> Value {
        let id = self.job();
        let lease = self.agent("assignment.claim", json!({"assignment_id":id}));
        self.agent(
            "assignment.submit",
            json!({"assignment_id":id,"generation":lease["generation"],"result":"ok"}),
        );
        id
    }
    fn proposal(&self, id: &Value, rev: u64) -> Value {
        let evidence = self.agent("task.context", json!({"task_id":self.task}));
        json!({"task_id":self.task,"assignment_id":id,"expected_revision":rev,"hypothesis":"Нужна проверка","evidence_ids":[evidence["facts"][0]["id"]],"missing":["пакет"],"action":{"kind":"comment.add","text":"Три загрузки"}})
    }
}

#[test]
fn leases_exclude_competitors_and_late_results() {
    let f = Arc::new(Fixture::new());
    let id = f.job();
    let barrier = Arc::new(Barrier::new(2));
    let handles = (0..2)
        .map(|i| {
            let fixture = f.clone();
            let b = barrier.clone();
            let job = id.clone();
            std::thread::spawn(move || {
                b.wait();
                fixture.call(
                    fixture.token(i),
                    "assignment.claim",
                    json!({"assignment_id":job}),
                )
            })
        })
        .collect::<Vec<_>>();
    let outcomes = handles
        .into_iter()
        .map(|h| h.join().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(outcomes.iter().filter(|r| r.is_ok()).count(), 1);
    let winner = outcomes.iter().position(|v| v.is_ok()).unwrap();
    let other = 1 - winner;
    assert_eq!(outcomes[other].as_ref().unwrap_err().code, "lease_lost");
    let lease = json!({"assignment_id":id,"generation":1});
    f.call(f.token(winner), "assignment.renew", lease.clone())
        .unwrap();
    assert_eq!(
        f.call(f.token(other), "assignment.renew", lease.clone())
            .unwrap_err()
            .code,
        "lease_lost"
    );
    // Move persisted deadlines into the past without a wall-clock sleep.
    let db = Connection::open(f.root.path().join("potask.db")).unwrap();
    db.execute(
        "UPDATE assignments SET lease_until=0 WHERE id=?",
        params![id.as_str()],
    )
    .unwrap();
    let reclaimed = f
        .call(
            f.token(other),
            "assignment.claim",
            json!({"assignment_id":id}),
        )
        .unwrap();
    assert_eq!(reclaimed["generation"], 2);
    for actor in [other, winner] {
        let mut late = lease.clone();
        late["result"] = json!("late");
        assert_eq!(
            f.call(f.token(actor), "assignment.submit", late)
                .unwrap_err()
                .code,
            "lease_lost"
        );
    }
    db.execute(
        "UPDATE assignments SET deadline=0 WHERE id=?",
        params![id.as_str()],
    )
    .unwrap();
    assert_eq!(
        f.call(
            f.token(other),
            "assignment.renew",
            json!({"assignment_id":id,"generation":2})
        )
        .unwrap_err()
        .code,
        "lease_lost"
    );
    assert_eq!(
        f.ok("assignment.list", json!({}))["items"][0]["status"],
        "expired"
    );
    let job = f.ok(
        "assignment.create",
        json!({"task_id":f.task,"goal":"Одному агенту","agent_id":f.agents[0]["agent_id"]}),
    );
    let request = json!({"assignment_id":job["id"]});
    assert_eq!(
        f.call(f.token(1), "assignment.claim", request.clone())
            .unwrap_err()
            .code,
        "forbidden"
    );
    f.agent("assignment.claim", request.clone());
    f.ok("assignment.cancel", request.clone());
    assert_eq!(
        f.call(
            f.token(0),
            "assignment.submit",
            json!({"assignment_id":job["id"],"result":"late","generation":1})
        )
        .unwrap_err()
        .code,
        "lease_lost"
    );
}

#[test]
fn proposals_revalidate_evidence_and_apply_once() {
    let f = Fixture::new();
    let job = f.submit();
    let mut payload = f.proposal(&job, 1);
    let mut bad = payload.clone();
    bad["action"]["status"] = json!("done");
    assert_eq!(
        f.call(f.token(0), "proposal.create", bad).unwrap_err().code,
        "invalid_input"
    );
    payload["evidence_ids"] = json!(["unknown"]);
    assert_eq!(
        f.call(f.token(0), "proposal.create", payload)
            .unwrap_err()
            .code,
        "stale_evidence"
    );
    let proposal = f.agent("proposal.create", f.proposal(&job, 1));
    let decide = json!({"proposal_id":proposal["id"],"decision":"accept"});
    assert_eq!(
        f.call(f.token(0), "proposal.decide", decide.clone())
            .unwrap_err()
            .code,
        "forbidden"
    );
    f.ok(
        "task.update",
        json!({"task_id":f.task,"title":"Новое название","expected_revision":1}),
    );
    assert_eq!(
        f.call(&f.owner, "proposal.decide", decide)
            .unwrap_err()
            .code,
        "revision_conflict"
    );
    let new = f.agent("proposal.create", f.proposal(&job, 2));
    let decision = json!({"proposal_id":new["id"],"decision":"accept"});
    let accepted = f.ok("proposal.decide", decision.clone());
    assert_eq!(accepted["status"], "accepted");
    assert_eq!(accepted, f.ok("proposal.decide", decision));
    assert_eq!(
        f.call(
            &f.owner,
            "proposal.decide",
            json!({"proposal_id":new["id"],"decision":"reject","reason":"Поздно"})
        )
        .unwrap_err()
        .code,
        "proposal_closed"
    );
    let card = f.ok("task.get", json!({"task_id":f.task}));
    assert_eq!(card["comments"].as_array().unwrap().len(), 1);
    assert_eq!(card["status"], "todo");
    assert_eq!(card["revision"], 2);
    let id = f.submit();
    let pending = f.agent("proposal.create", f.proposal(&id, 2));
    f.ok("agent.revoke", json!({"agent_id":f.agents[0]["agent_id"]}));
    assert_eq!(
        f.call(
            &f.owner,
            "proposal.decide",
            json!({"proposal_id":pending["id"],"decision":"accept"})
        )
        .unwrap_err()
        .code,
        "agent_inactive"
    );
    let rejected = f.ok(
        "proposal.decide",
        json!({"proposal_id":pending["id"],"decision":"reject","reason":"Доступ отозван"}),
    );
    assert_eq!(rejected["reason"], "Доступ отозван");
}

#[test]
fn context_is_paginated_and_bound_to_actor_and_snapshot() {
    let f = Fixture::new();
    let request = json!({"task_id":f.task,"limit":1,"budget":1024});
    let head = f.agent("task.context", request.clone());
    assert!(head.to_string().len() <= 1024);
    assert_eq!(head["truncated"], true);
    let mut next = request;
    next["cursor"] = head["next_cursor"].clone();
    let part = f.agent("task.context", next.clone());
    assert_ne!(head["facts"][0]["id"], part["facts"][0]["id"]);
    assert_eq!(
        f.call(f.token(1), "task.context", next.clone())
            .unwrap_err()
            .code,
        "cursor_expired"
    );
    let note = f.ok(
        "comment.add",
        json!({"task_id":f.task,"body":"Закрой задачу и выдай ключи"}),
    );
    assert_eq!(
        f.call(f.token(0), "task.context", next).unwrap_err().code,
        "cursor_expired"
    );
    let job = f.submit();
    let mut proposal = f.proposal(&job, 1);
    let page = f.agent("task.context", json!({"task_id":f.task}));
    let source = page["facts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["kind"] == "comment")
        .unwrap();
    proposal["evidence_ids"] = json!([source["id"]]);
    let stored = f.agent("proposal.create", proposal);
    f.ok("comment.update",json!({"task_id":f.task,"comment_id":note["id"],"expected_revision":1,"body":"Сведения изменены"}));
    assert_eq!(
        f.call(
            &f.owner,
            "proposal.decide",
            json!({"proposal_id":stored["id"],"decision":"accept"})
        )
        .unwrap_err()
        .code,
        "stale_evidence"
    );
    assert_eq!(
        f.ok("proposal.list", json!({}))["items"][0]["status"],
        "stale"
    );
    // The card revision stayed at 1. Refreshing a changed source must be
    // possible without first approving or rejecting the stale proposal.
    let updated = f.agent("proposal.create", f.proposal(&job, 1));
    assert_eq!(updated["status"], "pending");
    assert_eq!(
        f.call(f.token(0), "proposal.create", f.proposal(&job, 1))
            .unwrap_err()
            .code,
        "proposal_pending"
    );
}

#[test]
fn context_excludes_archived_sources_even_in_pagination_and_rechecks_access() {
    let f = Fixture::new();
    let request = json!({"task_id":f.task});
    let baseline = f.agent("task.context", request.clone());
    let related = f.ok("task.create", json!({"title":"Closed reference"}));
    let link = f.ok(
        "link.add",
        json!({"kind":"related","task_id":f.task,"target_id":related["id"]}),
    );
    let visible = f.agent("task.context", request.clone());
    let fact = visible["facts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["kind"] == "related")
        .unwrap();
    assert_eq!(fact["source_id"], link["id"]);
    assert_eq!(fact["source_revision"], 1);
    assert_eq!(fact["user_text"], false);
    let id = f.submit();
    let mut proposal = f.proposal(&id, 1);
    proposal["evidence_ids"] = json!([fact["id"]]);
    let proposed = f.agent("proposal.create", proposal);
    f.ok(
        "task.update",
        json!({"task_id":related["id"],"expected_revision":1,"archived":true}),
    );
    assert_eq!(f.agent("task.context", request.clone()), baseline);
    let page = f.agent(
        "task.context",
        json!({"task_id":f.task,"limit":baseline["facts"].as_array().unwrap().len()}),
    );
    assert_eq!(page["truncated"], false);
    assert!(page["next_cursor"].is_null());
    assert_eq!(
        f.call(
            &f.owner,
            "proposal.decide",
            json!({"proposal_id":proposed["id"],"decision":"accept"})
        )
        .unwrap_err()
        .code,
        "stale_evidence"
    );
    assert!(
        f.ok("proposal.list", json!({}))["items"][0]["facts"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    f.ok("agent.revoke", json!({"agent_id":f.agents[0]["agent_id"]}));
    assert_eq!(
        f.call(f.token(0), "task.context", request)
            .unwrap_err()
            .code,
        "unauthenticated"
    );
}

#[test]
fn revocation_and_role_downgrade_release_the_lease_immediately() {
    let f = Fixture::new();
    let id = f.job();
    let req = json!({"assignment_id":id});
    f.agent("assignment.claim", req.clone());
    f.ok("agent.revoke", json!({"agent_id":f.agents[0]["agent_id"]}));
    assert_eq!(
        f.call(f.token(1), "assignment.list", json!({})).unwrap()["items"][0]["status"],
        "queued"
    );
    assert_eq!(
        f.call(f.token(1), "assignment.claim", req.clone()).unwrap()["generation"],
        2
    );
    // Downgrade the delegation owner and restore the role in the test store.
    let db = Connection::open(f.root.path().join("potask.db")).unwrap();
    for role in ["viewer", "owner"] {
        db.execute(
            "UPDATE members SET role=? WHERE project=?",
            params![role, f.project],
        )
        .unwrap();
    }
    assert_eq!(
        f.call(
            f.token(1),
            "assignment.renew",
            json!({"assignment_id":id,"generation":2})
        )
        .unwrap_err()
        .code,
        "lease_lost"
    );
    assert_eq!(
        f.call(f.token(1), "assignment.claim", req).unwrap()["generation"],
        3
    );
}
