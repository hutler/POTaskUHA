use chrono::Utc;
use potask_store::{Store, backup};
use rusqlite::Connection;
use serde_json::{Value, json};
use tempfile::TempDir;
use uuid::Uuid;

struct Site {
    db: Store,
    dir: TempDir,
    owner: String,
}

fn activate(store: &Store, username: &str, code: &str) -> String {
    store
        .call(
            "auth.activate",
            "",
            json!({
                "code":code, "username":username, "password":"demo-local-password"
            }),
        )
        .unwrap()["token"]
        .as_str()
        .unwrap()
        .to_owned()
}

fn create(key: &str) -> Value {
    json!({"key":key, "name":"Tide", "demo":true, "idempotency_key":Uuid::new_v4().to_string()})
}

impl Site {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        Store::init(dir.path(), "setup").unwrap();
        let db = Store::open(dir.path()).unwrap();
        let owner = activate(&db, "lead", "setup");
        Self { db, dir, owner }
    }

    fn sql(&self) -> Connection {
        Connection::open(self.dir.path().join("potask.db")).unwrap()
    }

    fn ok(&self, op: &str, v: Value) -> Value {
        self.db.call(op, &self.owner, v).unwrap()
    }
}

#[test]
fn tide_is_local_replayable_and_ready_for_board_gantt_and_qa() {
    let site = Site::new();
    let mut input = create("TIDE");
    let before = Utc::now().date_naive();
    let (a, b) = std::thread::scope(|scope| {
        let create = || site.ok("project.create", input.clone());
        let first = scope.spawn(create);
        let second = scope.spawn(create);
        (first.join().unwrap(), second.join().unwrap())
    });
    let after = Utc::now().date_naive();
    assert_eq!(a, b);
    assert_eq!(a["demo"], true);
    assert_eq!(site.ok("project.list", json!({}))["items"], json!([a]));
    input["demo"] = json!(false);
    assert_eq!(
        site.db
            .call("project.create", &site.owner, input)
            .unwrap_err()
            .code,
        "idempotency_conflict"
    );
    let read = |op: &str, mut input: Value| {
        input["project_id"] = a["id"].clone();
        site.ok(op, input)
    };
    assert_eq!(
        read("team.list", json!({}))["items"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let sprints = read("sprint.list", json!({}));
    let plans = sprints["items"].as_array().unwrap();
    assert_eq!(plans.len(), 2);
    assert_ne!(plans[0]["team_id"], plans[1]["team_id"]);
    assert!(plans.iter().all(|s| s["status"] == "active"));
    assert_eq!(
        read("version.list", json!({}))["items"],
        json!([{"name":"Tide 0.1"}])
    );
    let active = read("board.get", json!({"sprint":"active"}));
    assert_eq!(
        active["counts"],
        json!({"todo":1,"in_progress":1,"in_review":1,"done":1})
    );
    assert_eq!(read("board.get", json!({"sprint":"backlog"}))["total"], 2);
    let board = read("board.get", json!({"version":"Tide 0.1"}));
    let items = board["items"].as_array().unwrap();
    assert_eq!(items.len(), 8);
    assert_eq!(items.iter().filter(|t| t["type"] == "epic").count(), 2);
    let card = |n| {
        items
            .iter()
            .find(|t| t["key"] == format!("TIDE-{n}"))
            .unwrap()
    };
    for (from, to) in [(3, 4), (4, 6), (6, 8)] {
        assert_eq!(card(to)["blocked_by_ids"], json!([card(from)["id"]]));
        assert!(
            card(to)["start_date"].as_str().unwrap() < card(from)["due_date"].as_str().unwrap()
        );
    }
    assert!(
        [before, after]
            .iter()
            .any(|d| card(5)["due_date"] == (*d + chrono::Duration::days(2)).to_string())
    );
    assert!(
        card(7)["description"]
            .as_str()
            .unwrap()
            .contains("Предложение агента")
    );
    let bug = json!({"task_id":"TIDE-5"});
    let detail = read("task.get", bug.clone());
    assert_eq!(detail["type"], "bug");
    assert_eq!(detail["status"], "in_review");
    assert_eq!(detail["comments"].as_array().unwrap().len(), 2);
    let qa = read("qa.get", bug.clone());
    assert_eq!(qa["candidate"]["origin"], "manual");
    assert_eq!(qa["candidate"]["package"]["name"], "Демо Tide r2");
    assert_eq!(qa["verdicts"], json!([]));
    let history = read("task.history", bug);
    assert_eq!(
        history["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|i| i["action"] == "qa.select")
            .count(),
        2
    );
    let sql = site.sql();
    for (table, total) in [
        ("users", 1),
        ("sessions", 1),
        ("members", 1),
        ("receipts", 1),
        ("invitations", 0),
        ("assignments", 0),
        ("proposals", 0),
        ("connections", 0),
        ("extensions", 0),
        ("adapter_keys", 0),
        ("build_events", 0),
        ("extension_deliveries", 0),
        ("notifications", 0),
    ] {
        let count: i64 = sql
            .query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, total, "{table}");
    }

    let temp = tempfile::tempdir().unwrap();
    let snapshot = temp.path().join("snapshot");
    let destination = temp.path().join("copy");
    backup::create(site.dir.path(), &snapshot).unwrap();
    backup::verify(&snapshot).unwrap();
    backup::restore(&snapshot, &destination, "restore").unwrap();
    let db = Store::open(&destination).unwrap();
    let token = activate(&db, "lead", "restore");
    assert_eq!(
        db.call("project.list", &token, json!({})).unwrap()["items"],
        json!([a])
    );
    assert_eq!(
        db.call("board.get", &token, json!({"project_id":a["id"]}))
            .unwrap()["items"],
        board["items"]
    );
}

#[test]
fn real_tide_is_untouched_and_only_install_admin_can_opt_in() {
    let site = Site::new();
    let mut plain = create("TIDE");
    plain["demo"] = json!(false);
    let real = site.ok("project.create", plain);
    assert!(real.get("demo").is_none());
    assert_eq!(
        site.db
            .call("project.create", &site.owner, create("TIDE"))
            .unwrap_err()
            .code,
        "already_exists"
    );
    let mut invalid = create("TIDE2");
    invalid["demo"] = json!("true");
    assert_eq!(
        site.db
            .call("project.create", &site.owner, invalid)
            .unwrap_err()
            .code,
        "invalid_input"
    );
    let project = &real["id"];
    let invitation = site.ok(
        "member.add",
        json!({
            "project_id":project, "username":"co-owner","role":"owner",
            "idempotency_key":Uuid::new_v4().to_string()
        }),
    );
    let member = activate(&site.db, "co-owner", invitation["code"].as_str().unwrap());
    let agent = site.ok(
        "agent.create",
        json!({
            "project_id":project,"name":"builder","scopes":["task.create"],
            "idempotency_key":Uuid::new_v4().to_string()
        }),
    );
    for token in [member.as_str(), agent["token"].as_str().unwrap()] {
        assert_eq!(
            site.db
                .call("project.create", token, create("TIDE2"))
                .unwrap_err()
                .code,
            "forbidden"
        );
    }
    let demo = site.ok("project.create", create("TIDE2"));
    assert_eq!(
        site.ok("project.list", json!({}))["items"],
        json!([real, demo])
    );
    assert_eq!(
        site.db.call("project.list", &member, json!({})).unwrap()["items"],
        json!([real])
    );
    assert_eq!(
        site.ok("board.get", json!({"project_id":project}))["total"],
        0
    );
    assert_eq!(
        site.ok("team.list", json!({"project_id":project}))["items"],
        json!([])
    );
    assert_eq!(
        site.ok(
            "task.get",
            json!({"project_id":demo["id"], "task_id":"TIDE2-5"})
        )["type"],
        "bug"
    );
    assert_eq!(
        site.db
            .call(
                "qa.get",
                &site.owner,
                json!({"project_id":project,"task_id":"TIDE2-5"})
            )
            .unwrap_err()
            .code,
        "not_found"
    );
}

#[test]
fn late_failure_rolls_back_the_seed_and_receipt() {
    let site = Site::new();
    let sql = site.sql();
    sql.execute_batch(
        "CREATE TRIGGER stop_seed BEFORE INSERT ON links
        BEGIN SELECT RAISE(ABORT,'test failure'); END;",
    )
    .unwrap();
    let input = create("TIDE");
    assert!(
        site.db
            .call("project.create", &site.owner, input.clone())
            .is_err()
    );
    for table in [
        "projects",
        "members",
        "tasks",
        "packages",
        "qa_cycles",
        "comments",
        "receipts",
        "project_events",
    ] {
        assert!(
            !sql.prepare(&format!("SELECT 1 FROM {table}"))
                .unwrap()
                .exists([])
                .unwrap(),
            "{table}"
        );
    }
    sql.execute_batch("DROP TRIGGER stop_seed;").unwrap();
    let demo = site.ok("project.create", input);
    assert_eq!(
        site.ok("board.get", json!({"project_id":demo["id"]}))["total"],
        8
    );
}
