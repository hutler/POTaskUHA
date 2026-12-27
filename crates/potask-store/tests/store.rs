use potask_store::{Result, Store};
use serde_json::{Value, json};
use tempfile::TempDir;
use uuid::Uuid;

const PASSWORD: &str = "a test user's password";
struct Fixture {
    dir: TempDir,
    store: Store,
    token: String,
    project: String,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        Store::init(dir.path(), "start").unwrap();
        let store = Store::open(dir.path()).unwrap();
        let login = store
            .call(
                "auth.activate",
                "",
                json!({"username":"alex","password":PASSWORD,"code":"start"}),
            )
            .unwrap();
        let token = login["token"].as_str().unwrap().to_owned();
        let project = store
            .call(
                "project.create",
                &token,
                json!({"name":"Tide","key":"TIDE","idempotency_key":Uuid::new_v4().to_string()}),
            )
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();
        Self {
            dir,
            store,
            token,
            project,
        }
    }
    fn as_user(&self, token: &str, op: &str, mut input: Value) -> Result<Value> {
        input["project_id"] = json!(self.project);
        if input.get("idempotency_key").is_none() {
            input["idempotency_key"] = json!(Uuid::new_v4().to_string());
        }
        self.store.call(op, token, input)
    }
    fn request(&self, op: &str, input: Value) -> Result<Value> {
        self.as_user(&self.token, op, input)
    }
    fn ok(&self, op: &str, input: Value) -> Value {
        self.request(op, input).unwrap()
    }
}

#[test]
fn permissions_and_receipts_survive_restart() {
    let f = Fixture::new();
    assert!(Store::init(f.dir.path(), "other").is_err());
    assert_eq!(
        f.store
            .call(
                "auth.activate",
                "",
                json!({"username":"another","password":PASSWORD,"code":"start"})
            )
            .unwrap_err()
            .code,
        "unauthenticated"
    );
    let owner = f.ok("whoami", json!({}));
    assert_eq!(
        f.request("member.revoke", json!({"user_id":owner["user_id"]}))
            .unwrap_err()
            .code,
        "last_owner"
    );
    let invite = f.ok("member.add", json!({"username":"reader","role":"viewer"}));
    let login = f
        .store
        .call(
            "auth.activate",
            "",
            json!({"username":"reader","password":PASSWORD,"code":invite["code"]}),
        )
        .unwrap();
    let token = login["token"].as_str().unwrap();
    assert_eq!(
        f.as_user(token, "team.create", json!({"name":"Art"}))
            .unwrap_err()
            .code,
        "forbidden"
    );
    assert!(f.as_user(token, "team.list", json!({})).is_ok());
    let team = json!({"name":"QA","idempotency_key":Uuid::new_v4().to_string()});
    let id = f.ok("team.create", team.clone());
    assert_eq!(id, f.ok("team.create", team.clone()));
    assert_eq!(
        f.request(
            "team.create",
            json!({"name":"changed","idempotency_key":team["idempotency_key"]})
        )
        .unwrap_err()
        .code,
        "idempotency_conflict"
    );
    f.ok("member.revoke", json!({"user_id":login["user_id"]}));
    let db = Store::open(f.dir.path()).unwrap();
    assert_eq!(
        db.call("team.list", token, json!({"project_id":f.project}))
            .unwrap_err()
            .code,
        "not_found"
    );
    assert_eq!(
        db.call("team.list", &f.token, json!({"project_id":f.project}))
            .unwrap()["items"],
        json!([id])
    );
    let agent_request =
        json!({"name":"Juno","scopes":["task.get"],"idempotency_key":Uuid::new_v4().to_string()});
    let agent = f.ok("agent.create", agent_request.clone());
    assert!(f.ok("agent.create", agent_request).get("token").is_none());
    let token = agent["token"].as_str().unwrap();
    assert_eq!(
        f.as_user(token, "whoami", json!({})).unwrap()["owner_username"],
        "alex"
    );
    let reserved = format!("AgEnt:{}", agent["agent_id"].as_str().unwrap());
    assert_eq!(
        f.request("member.add", json!({"username":reserved,"role":"member"}))
            .unwrap_err()
            .code,
        "invalid_input"
    );
    assert_eq!(
        f.as_user(token, "task.create", json!({"title":"x"}))
            .unwrap_err()
            .code,
        "forbidden"
    );
    f.ok("agent.revoke", json!({"agent_id":agent["agent_id"]}));
    assert_eq!(
        f.as_user(token, "whoami", json!({})).unwrap_err().code,
        "unauthenticated"
    );
    f.ok(
        "project.update",
        json!({"archived":true,"expected_revision":1}),
    );
    assert_eq!(
        f.request("team.create", json!({"name":"Art"}))
            .unwrap_err()
            .code,
        "project_archived"
    );
    f.ok(
        "project.update",
        json!({"archived":false,"expected_revision":2}),
    );
    f.ok("team.create", json!({"name":"Art"}));
}

#[test]
fn task_preview_exposes_only_active_project_and_task_fields() {
    let f = Fixture::new();
    let task = f.ok(
        "task.create",
        json!({"title":"Прибой","description":"Private","qa_required":true,"labels":["private"]}),
    );
    let id = json!({"task_id":task["id"]});
    let key = json!({"task_id":task["key"]});
    let expected = json!({
        "project_id":f.project, "project_key":"TIDE", "task_id":task["id"],
        "task_key":"TIDE-1", "title":"Прибой", "status":"todo", "revision":1
    });
    assert_eq!(f.ok("task.preview", id.clone()), expected);
    assert_eq!(f.ok("task.preview", key.clone()), expected);
    let full = f.ok("task.get", id.clone());
    assert_eq!(full["description"], "Private");
    assert!(full["comments"].is_array() && full["attachments"].is_array());

    let other = f
        .store
        .call(
            "project.create",
            &f.token,
            json!({
                "key":"OTHER","name":"Other","idempotency_key":Uuid::new_v4().to_string()
            }),
        )
        .unwrap();
    for reference in [&task["key"], &task["id"]] {
        let input = json!({"project_id":other["id"], "task_id":reference});
        assert_eq!(
            f.store
                .call("task.preview", &f.token, input)
                .unwrap_err()
                .code,
            "not_found"
        );
    }

    f.ok(
        "task.update",
        json!({"task_id":task["id"],"expected_revision":1,"archived":true}),
    );
    assert_eq!(
        f.request("task.preview", key).unwrap_err().code,
        "not_found"
    );
    assert_eq!(f.ok("task.get", id)["archived"], true);
    let active = f.ok("task.create", json!({"title":"Still active"}));
    f.ok(
        "project.update",
        json!({"archived":true,"expected_revision":1}),
    );
    let input = json!({"task_id":active["id"]});
    assert_eq!(
        f.request("task.preview", input.clone()).unwrap_err().code,
        "forbidden"
    );
    assert_eq!(f.ok("task.get", input)["id"], active["id"]);
    assert!(
        !f.ok("capabilities", json!({}))["operations"]
            .as_array()
            .unwrap()
            .contains(&json!("task.preview"))
    );
}

#[test]
fn task_preview_uses_current_membership_and_existing_agent_scope() {
    let f = Fixture::new();
    let task = f.ok("task.create", json!({"title":"Draft"}));
    let input = json!({"task_id":task["key"]});
    let read = |token| f.as_user(token, "task.preview", input.clone());
    let invite = f.ok("member.add", json!({"username":"reader","role":"viewer"}));
    let login = f
        .store
        .call(
            "auth.activate",
            "",
            json!({
                "username":"reader","password":PASSWORD,"code":invite["code"]
            }),
        )
        .unwrap();
    let viewer = login["token"].as_str().unwrap();
    assert_eq!(read(viewer).unwrap()["task_id"], task["id"]);
    f.ok("member.revoke", json!({"user_id":login["user_id"]}));
    assert_eq!(read(viewer).unwrap_err().code, "not_found");

    let agent = |scope| f.request("agent.create", json!({"name":"Reader","scopes":[scope]}));
    assert_eq!(agent("task.preview").unwrap_err().code, "forbidden");
    let limited = agent("task.history").unwrap();
    assert_eq!(
        read(limited["token"].as_str().unwrap()).unwrap_err().code,
        "forbidden"
    );
    let allowed = agent("task.get").unwrap();
    let token = allowed["token"].as_str().unwrap();
    assert_eq!(read(token).unwrap()["task_id"], task["id"]);
    assert!(
        f.as_user(token, "capabilities", json!({})).unwrap()["operations"]
            .as_array()
            .unwrap()
            .contains(&json!("task.preview"))
    );
}

#[test]
fn task_closure_and_relations() {
    let f = Fixture::new();
    let epic = f.ok("task.create", json!({"type":"epic","title":" Epic "}));
    let task = f.ok(
        "task.create",
        json!({"type":"bug","title":"Error","parent_id":epic["id"]}),
    );
    let sub = f.ok(
        "task.create",
        json!({"type":"subtask","title":"Test","parent_id":task["id"]}),
    );
    assert!(
        f.request(
            "task.create",
            json!({"type":"subtask","title":"Test","parent_id":sub["id"]})
        )
        .is_err()
    );
    assert_eq!(
        f.request(
            "task.transition",
            json!({"task_id":task["id"],"expected_revision":1,"status":"done"})
        )
        .unwrap_err()
        .code,
        "task_blocked"
    );
    assert_eq!(
        f.request(
            "task.update",
            json!({"task_id":epic["key"],"expected_revision":1,"archived":true})
        )
        .unwrap_err()
        .code,
        "task_blocked"
    );
    let mut ids = Vec::new();
    for n in 1..=3 {
        ids.push(f.ok("task.create", json!({"title":format!("x{n}")}))["id"].clone());
    }
    for kind in ["blocks", "duplicate"] {
        for pair in ids.windows(2) {
            f.ok(
                "link.add",
                json!({"kind":kind,"task_id":pair[0],"target_id":pair[1]}),
            );
        }
        assert_eq!(
            f.request(
                "link.add",
                json!({"kind":kind,"task_id":ids[2],"target_id":ids[0]})
            )
            .unwrap_err()
            .code,
            "dependency_cycle"
        );
    }
    let t = f.ok("task.get", json!({"task_id":ids[1]}));
    assert_eq!(t["links"][0]["kind"], "blocked_by");
    assert_eq!(t["blocked"], true);
    f.ok(
        "task.transition",
        json!({"task_id":ids[0],"expected_revision":1,"status":"done"}),
    );
    assert_eq!(
        f.ok("task.get", json!({"task_id":ids[1]}))["blocked"],
        false
    );
    f.ok(
        "task.transition",
        json!({"task_id":ids[0],"expected_revision":2,"status":"in_progress","reason":"failed"}),
    );
    assert_eq!(f.ok("task.get", json!({"task_id":ids[1]}))["blocked"], true);
    f.ok(
        "link.remove",
        json!({"task_id":ids[1],"link_id":t["links"][0]["id"]}),
    );
    assert_eq!(
        f.ok("task.get", json!({"task_id":ids[1]}))["blocked"],
        false
    );
    let qa = f.ok(
        "task.create",
        json!({"type":"bug","title":"QA","qa_required":true}),
    );
    assert_eq!(
        f.request(
            "task.transition",
            json!({"task_id":qa["id"],"expected_revision":1,"status":"done"})
        )
        .unwrap_err()
        .code,
        "qa_required"
    );
    let other = f
        .store
        .call(
            "project.create",
            &f.token,
            json!({"name":"Other","key":"OTHER","idempotency_key":Uuid::new_v4().to_string()}),
        )
        .unwrap();
    assert_eq!(
        f.store
            .call(
                "task.get",
                &f.token,
                json!({"project_id":other["id"],"task_id":qa["id"]})
            )
            .unwrap_err()
            .code,
        "not_found"
    );
}

#[test]
fn two_writers_and_attachment_isolation() {
    let f = Fixture::new();
    let created = std::thread::scope(|s| {
        let produce = || {
            (0..50)
                .map(|i| f.ok("task.create", json!({"title":format!("task{i}")}))["key"].clone())
                .collect::<Vec<_>>()
        };
        let a = s.spawn(produce);
        let b = s.spawn(produce);
        let mut keys = a.join().unwrap();
        keys.extend(b.join().unwrap());
        keys
    });
    assert_eq!(
        created
            .iter()
            .map(|x| x.as_str().unwrap())
            .collect::<std::collections::HashSet<_>>()
            .len(),
        100
    );
    assert_eq!(
        f.ok("task.list", json!({}))["items"]
            .as_array()
            .unwrap()
            .len(),
        100
    );
    let create = |name: &str| {
        f.request(
            "task.update",
            json!({"task_id":"TIDE-1","title":name,"expected_revision":1}),
        )
    };
    let comments = |body: &str| f.ok("comment.add", json!({"task_id":"TIDE-1","body":body}));
    std::thread::scope(|s| {
        let one = s.spawn(|| create("A"));
        let two = s.spawn(|| create("B"));
        s.spawn(|| comments("first"));
        s.spawn(|| comments("second"));
        assert_ne!(one.join().unwrap().is_ok(), two.join().unwrap().is_ok());
    });
    let t = f.ok("task.get", json!({"task_id":"TIDE-1"}));
    assert_eq!(t["comments"].as_array().unwrap().len(), 2);
    assert_eq!(t["revision"], 2);
    let item = f.ok(
        "attachment.add",
        json!({"task_id":"TIDE-1","name":"readme.txt","content_base64":"dGVzdA=="}),
    );
    let data = f.ok(
        "attachment.get",
        json!({"task_id":"TIDE-1","attachment_id":item["id"]}),
    );
    assert_eq!(data["content_base64"], "dGVzdA==");
    assert_eq!(
        f.request(
            "attachment.get",
            json!({"task_id":"TIDE-2","attachment_id":item["id"]})
        )
        .unwrap_err()
        .code,
        "not_found"
    );
    assert_eq!(
        f.ok("task.history", json!({"task_id":"TIDE-1"}))["items"]
            .as_array()
            .unwrap()
            .len(),
        5
    );
    let stale = f
        .request(
            "task.update",
            json!({"task_id":"TIDE-1","title":"other","expected_revision":1}),
        )
        .unwrap_err();
    assert_eq!(stale.current_revision, Some(2));
}

#[test]
fn mentions_and_author_only_edits() {
    let f = Fixture::new();
    let owner = f.ok("whoami", json!({}));
    let invited = f.ok("member.add", json!({"username":"QA Tide","role":"owner"}));
    assert_eq!(
        f.request("member.revoke", json!({"user_id":owner["user_id"]}))
            .unwrap_err()
            .code,
        "last_owner"
    );
    let login = f
        .store
        .call(
            "auth.activate",
            "",
            json!({"username":"QA Tide","password":PASSWORD,"code":invited["code"]}),
        )
        .unwrap();
    let task = f.ok("task.create", json!({"title":"Crash"}));
    let comment = f.ok(
        "comment.add",
        json!({"task_id":task["id"],"body":"@alex, @{QA Tide} @unknown"}),
    );
    assert_eq!(comment["mentions"].as_array().unwrap().len(), 2);
    let edit = json!({"task_id":task["id"],"comment_id":comment["id"],"expected_revision":1,"body":"Resolved"});
    assert_eq!(
        f.as_user(
            login["token"].as_str().unwrap(),
            "comment.update",
            edit.clone()
        )
        .unwrap_err()
        .code,
        "forbidden"
    );
    let updated = f.ok("comment.update", edit);
    assert_eq!(updated["mentions"], json!([]));
    let history = f.ok("task.history", json!({"task_id":task["id"]}));
    assert_eq!(
        history["items"][2]["details"]["before"]["body"],
        comment["body"]
    );
    assert_eq!(history["items"][2]["details"]["after"]["body"], "Resolved");
}

#[test]
fn first_activation_can_only_be_replaced_before_setup() {
    let dir = tempfile::tempdir().unwrap();
    Store::init(dir.path(), "old-password-link").unwrap();
    let db = Store::open(dir.path()).unwrap();
    let activate = |code: &str| {
        db.call(
            "auth.activate",
            "",
            json!({"code":code,"username":"owner","password":PASSWORD}),
        )
    };
    Store::renew_activation(dir.path(), "new-password-link").unwrap();
    assert_eq!(
        activate("old-password-link").unwrap_err().code,
        "unauthenticated"
    );
    activate("new-password-link").unwrap();
    assert_eq!(
        Store::renew_activation(dir.path(), "extra")
            .unwrap_err()
            .code,
        "forbidden"
    );
    assert_eq!(activate("extra").unwrap_err().code, "unauthenticated");
}
