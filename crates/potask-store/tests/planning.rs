use potask_store::{Result, Store};
use serde_json::{Value, json};
use tempfile::TempDir;
use uuid::Uuid;

struct Site {
    dir: TempDir,
    store: Store,
    owner: String,
    project: Value,
}
fn key() -> String {
    Uuid::new_v4().to_string()
}
impl Site {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        Store::init(dir.path(), "setup").unwrap();
        let db = Store::open(dir.path()).unwrap();
        let owner = Self::login(&db, "setup", "Planner");
        let project = db
            .call(
                "project.create",
                &owner,
                json!({"name":"Tide","key":"TIDE","idempotency_key":key()}),
            )
            .unwrap();
        Self {
            dir,
            store: db,
            owner,
            project: project["id"].clone(),
        }
    }
    fn login(db: &Store, code: &str, username: &str) -> String {
        db.call(
            "auth.activate",
            "",
            json!({"code":code,"username":username,"password":"test-only-password"}),
        )
        .unwrap()["token"]
            .as_str()
            .unwrap()
            .to_owned()
    }
    fn as_user(&self, user: &str, op: &str, mut v: Value) -> Result<Value> {
        v["project_id"] = self.project.clone();
        if v["idempotency_key"].is_null() {
            v["idempotency_key"] = json!(key())
        }
        self.store.call(op, user, v)
    }
    fn request(&self, op: &str, v: Value) -> Result<Value> {
        self.as_user(&self.owner, op, v)
    }
    fn ok(&self, op: &str, v: Value) -> Value {
        self.request(op, v).unwrap()
    }
    fn board(&self) -> Value {
        self.ok("board.get", json!({}))
    }
    fn rev(&self) -> Value {
        self.board()["revision"].clone()
    }
    fn invite(&self, name: &str, role: &str) -> String {
        let invite = self.ok("member.add", json!({"username":name,"role":role}));
        Self::login(&self.store, invite["code"].as_str().unwrap(), name)
    }
}

#[test]
fn separate_sprints_preview_conflict_and_snapshot() {
    let s = Site::new();
    let a = s.ok("team.create", json!({"name":"Art"}));
    let b = s.ok("team.create", json!({"name":"Gameplay"}));
    let create = |team: &Value, title: &str| {
        s.ok("sprint.create", json!({"name":title,"team_id":team["id"]}))
    };
    let first = create(&a, "First");
    let second = create(&a, "Second");
    let other = create(&b, "Gameplay");
    let start = |sprint: &Value| {
        s.request(
            "sprint.start",
            json!({"sprint_id":sprint["id"],"expected_revision":1}),
        )
    };
    let (a1, a2) = std::thread::scope(|scope| {
        let one = scope.spawn(|| start(&first));
        let two = scope.spawn(|| start(&second));
        (one.join().unwrap(), two.join().unwrap())
    });
    let (active, planned) = match (a1, a2) {
        (Ok(v), Err(e)) => {
            assert_eq!(e.code, "sprint_conflict");
            (v, second)
        }
        (Err(e), Ok(v)) => {
            assert_eq!(e.code, "sprint_conflict");
            (v, first)
        }
        _ => panic!("only one sprint should start"),
    };
    start(&other).unwrap();
    let preview = || s.ok("sprint.preview", json!({"sprint_id":active["id"]}));
    let assign = |task: &Value, sprint: &Value| {
        s.request(
            "task.move",
            json!({"task_id":task["id"],"sprint_id":sprint["id"],"expected_revision":s.rev()}),
        )
    };
    let a_task = s.ok("task.create", json!({"title":"Carry me"}));
    let done = s.ok("task.create", json!({"title":"Done","team_id":a["id"]}));
    let epic = s.ok("task.create", json!({"title":"Epic","type":"epic"}));
    assert!(assign(&epic, &active).is_err());
    assert!(assign(&done, &other).is_err());
    let first = assign(&a_task, &active).unwrap();
    assert_eq!(first["team_id"], a["id"]);
    assign(&done, &active).unwrap();
    let before = preview();
    assert_eq!(before["total"], 2);
    assert_eq!(before["done"], 0);
    s.ok(
        "task.transition",
        json!({"task_id":done["id"],"status":"done","expected_revision":done["revision"]}),
    );
    assert_eq!(
        s.request(
            "sprint.close",
            json!({"sprint_id":active["id"],"expected_revision":before["revision"]})
        )
        .unwrap_err()
        .code,
        "revision_conflict"
    );
    let after = preview();
    assert_eq!(after["done"], 1);
    let close = json!({"sprint_id":active["id"],"target_sprint_id":planned["id"],"expected_revision":after["revision"],"idempotency_key":key()});
    let closed = s.ok("sprint.close", close.clone());
    assert_eq!(closed, s.ok("sprint.close", close));
    assert_eq!(closed["total"], 2);
    assert_eq!(closed["done"], 1);
    let carried = s.ok("board.get", json!({"sprint":planned["id"]}));
    assert_eq!(carried["total"], 1);
    assert_eq!(carried["items"][0]["status"], "todo");
    assert_eq!(s.ok("board.get", json!({"sprint":"backlog"}))["total"], 0);
    s.ok(
        "task.update",
        json!({"task_id":first["id"],"title":"Changed","expected_revision":first["revision"]}),
    );
    assert_eq!(preview()["items"], after["items"]);
}

#[test]
fn indexed_search_pagination_filter_acl_and_utf8() {
    let s = Site::new();
    let viewer = s.invite("Viewer", "viewer");
    let other = s.invite("Reader", "viewer");
    let version = s.ok("version.create", json!({"name":"0.8"}));
    for n in 0..5 {
        s.ok("task.create",json!({"title":format!("Шторм Wave {n}"),"version":version["name"],"description":"Голос чайки","type":if n%2==0{"bug"}else{"story"}}));
    }
    s.ok("task.create", json!({"title":"Invisible"}));
    let filter=s.ok("filter.create",json!({"name":"Storm","query":{"q":"тОрм","type":"bug,story","version":"0.8"},"shared":true}));
    let saved = s
        .as_user(
            &viewer,
            "filter.create",
            json!({"name":"mine","query":{"q":"WAVE"}}),
        )
        .unwrap();
    assert_eq!(
        s.request("board.get", json!({"filter_id":saved["id"]}))
            .unwrap_err()
            .code,
        "not_found"
    );
    assert_eq!(
        s.as_user(
            &other,
            "filter.update",
            json!({"filter_id":filter["id"],"name":"test","expected_revision":1})
        )
        .unwrap_err()
        .code,
        "forbidden"
    );
    assert_eq!(
        s.as_user(
            &viewer,
            "filter.create",
            json!({"name":"bad","query":{},"shared":true})
        )
        .unwrap_err()
        .code,
        "forbidden"
    );
    let page = s
        .as_user(
            &viewer,
            "task.search",
            json!({"filter_id":filter["id"],"limit":2}),
        )
        .unwrap();
    assert_eq!(page["total"], 5);
    assert_eq!(page["items"].as_array().unwrap().len(), 2);
    let more = json!({"filter_id":filter["id"],"limit":2,"cursor":page["next_cursor"]});
    assert_eq!(
        s.request("board.get", more.clone()).unwrap_err().code,
        "cursor_expired"
    );
    let next = s.as_user(&viewer, "board.get", more.clone()).unwrap();
    assert_ne!(next["items"][0]["id"], page["items"][0]["id"]);
    for q in ["тОрм", "Wave", "ГОЛОС", "ай", "аЙкИ"] {
        assert_eq!(s.ok("task.search", json!({"q":q}))["total"], 5);
    }
    assert_eq!(s.ok("task.search", json!({"q":"tide-3"}))["total"], 1);
    assert_eq!(s.ok("task.search", json!({"q":"\" OR *"}))["total"], 0);
    s.ok(
        "task.update",
        json!({"task_id":"TIDE-1","title":"Обновлено","archived":true,"expected_revision":1}),
    );
    assert_eq!(
        s.as_user(&viewer, "board.get", more).unwrap_err().code,
        "cursor_expired"
    );
    assert_eq!(s.ok("task.search", json!({"q":"Wave"}))["total"], 4);
    assert_eq!(
        s.ok("task.search", json!({"q":"ОбНОВ","archived":true}))["total"],
        1
    );
    assert_eq!(
        s.ok("task.search", json!({"q":"Wave","archived":true}))["total"],
        0
    );
}

#[test]
fn reorder_and_transition_commit_together() {
    let mut s = Site::new();
    for title in ["first", "second", "third"] {
        s.ok("task.create", json!({"title":title}));
    }
    let old = s.rev();
    let moved=s.ok("task.move",json!({"task_id":"TIDE-3","status":"in_progress","task_revision":1,"before_id":"TIDE-1","expected_revision":old}));
    assert_eq!(moved["status"], "in_progress");
    assert_eq!(
        s.request(
            "task.move",
            json!({"task_id":"TIDE-2","before_id":"TIDE-3","expected_revision":old})
        )
        .unwrap_err()
        .code,
        "revision_conflict"
    );
    assert!(s.request("task.move",json!({"task_id":"TIDE-3","status":"done","task_revision":2,"before_id":"TIDE-3","expected_revision":s.rev()})).is_err());
    let list = s.board();
    assert_eq!(list["items"][0]["key"], "TIDE-3");
    assert_eq!(list["items"][0]["status"], "in_progress");
    for _ in 0..25 {
        let board = s.board();
        let items = &board["items"];
        s.ok("task.move",json!({"task_id":items[2]["id"],"before_id":items[0]["id"],"expected_revision":board["revision"]}));
    }
    let final_order = s.board();
    s.store = Store::open(s.dir.path()).unwrap();
    assert_eq!(s.board(), final_order);
    for pair in final_order["items"].as_array().unwrap().windows(2) {
        assert!(pair[0]["rank"].as_i64().unwrap() < pair[1]["rank"].as_i64().unwrap());
    }
}

#[test]
fn scoped_agents_and_real_backlog_counts() {
    let s = Site::new();
    let team_a = s.ok("team.create", json!({"name":"A"}));
    let team_b = s.ok("team.create", json!({"name":"B"}));
    let create = |team: &Value, title: &str| {
        s.ok("sprint.create", json!({"name":title,"team_id":team["id"]}))
    };
    let first = create(&team_a, "First");
    let next = create(&team_a, "Next");
    let other = create(&team_b, "Team B");
    let start = |sp: &Value| {
        s.ok(
            "sprint.start",
            json!({"sprint_id":sp["id"],"expected_revision":1}),
        )
    };
    start(&first);
    start(&other);
    for n in 0..24 {
        let team = if n < 10 { &team_a } else { &team_b };
        let task = s.ok(
            "task.create",
            json!({"title":format!("Task {n}"),"team_id":team["id"],"version":"0.8"}),
        );
        if n < 18 {
            let sprint = if n < 10 { &first } else { &other };
            s.ok(
                "task.move",
                json!({"task_id":task["id"],"sprint_id":sprint["id"],"expected_revision":s.rev()}),
            );
        }
        if n < 7 {
            s.ok(
                "task.transition",
                json!({"task_id":task["id"],"status":"done","expected_revision":1}),
            );
        }
    }
    for _ in 0..2 {
        s.ok("task.create", json!({"type":"epic","title":"Epic"}));
    }
    for n in 8..12 {
        s.ok(
            "task.create",
            json!({"type":"subtask","title":"Child","parent_id":format!("TIDE-{n}")}),
        );
    }
    let before = s.ok("sprint.preview", json!({"sprint_id":first["id"]}));
    assert_eq!(before["done"], 7);
    assert_eq!(before["total"], 10);
    s.ok("sprint.close",json!({"sprint_id":first["id"],"expected_revision":before["revision"],"target_sprint_id":next["id"]}));
    let agent=s.ok("agent.create",json!({"name":"Tide planner","scopes":["board.get","task.search","sprint.list","sprint.preview"]}));
    let token = agent["token"].as_str().unwrap();
    let b = s
        .as_user(token, "board.get", json!({"sprint":"backlog"}))
        .unwrap();
    assert_eq!(b["total"], 6);
    assert_eq!(b["done"], 0);
    assert_eq!(
        s.as_user(token, "board.get", json!({"sprint":"active"}))
            .unwrap()["total"],
        8
    );
    assert_eq!(
        s.as_user(token, "sprint.list", json!({})).unwrap()["items"]
            .as_array()
            .unwrap()
            .len(),
        3
    );
    let snap = s
        .as_user(token, "sprint.preview", json!({"sprint_id":first["id"]}))
        .unwrap();
    assert_eq!(snap["items"], before["items"]);
    assert_eq!(
        s.as_user(token, "task.search", json!({"sprint":next["id"]}))
            .unwrap()["total"],
        3
    );
    assert_eq!(
        s.as_user(
            token,
            "task.move",
            json!({"task_id":"TIDE-20","sprint_id":other["id"],"expected_revision":s.rev()})
        )
        .unwrap_err()
        .code,
        "forbidden"
    );
    s.ok("agent.revoke", json!({"agent_id":agent["agent_id"]}));
    assert_eq!(
        s.as_user(token, "board.get", json!({})).unwrap_err().code,
        "unauthenticated"
    );
}

#[test]
fn filter_change_stream_and_cursor_project_boundary() {
    let s = Site::new();
    let other = s
        .store
        .call(
            "project.create",
            &s.owner,
            json!({"name":"Separate","key":"OTHER","idempotency_key":key()}),
        )
        .unwrap();
    let seq = || s.ok("event.read", json!({}))["sequence"].as_i64().unwrap();
    let n = seq();
    let private = s.ok(
        "filter.create",
        json!({"name":"Personal","query":{"q":"one"}}),
    );
    assert_eq!(seq(), n);
    let shared = s.ok(
        "filter.update",
        json!({"filter_id":private["id"],"expected_revision":1,"shared":true}),
    );
    assert_eq!(seq(), n + 1);
    let user = s.invite("Reader", "viewer");
    let before = seq();
    let hidden = s.ok(
        "filter.update",
        json!({"filter_id":shared["id"],"expected_revision":2,"shared":false}),
    );
    assert_eq!(seq(), before + 1);
    assert_eq!(
        s.as_user(&user, "task.search", json!({"filter_id":hidden["id"]}))
            .unwrap_err()
            .code,
        "not_found"
    );
    assert_eq!(
        s.store
            .call(
                "board.get",
                &s.owner,
                json!({"project_id":other["id"],"filter_id":hidden["id"]})
            )
            .unwrap_err()
            .code,
        "not_found"
    );
    for title in ["Task 1", "Task 2"] {
        s.ok("task.create", json!({"title":title}));
        s.store
            .call(
                "task.create",
                &s.owner,
                json!({"project_id":other["id"],"title":title,"idempotency_key":key()}),
            )
            .unwrap();
    }
    let list = s.ok("task.search", json!({"limit":1}));
    let cursor = &list["next_cursor"];
    assert_eq!(
        s.store
            .call(
                "task.search",
                &s.owner,
                json!({"project_id":other["id"],"limit":1,"cursor":cursor})
            )
            .unwrap_err()
            .code,
        "cursor_expired"
    );
    assert_eq!(
        s.request(
            "task.search",
            json!({"limit":1,"cursor":cursor,"status":"done"})
        )
        .unwrap_err()
        .code,
        "cursor_expired"
    );
}
