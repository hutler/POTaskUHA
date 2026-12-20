use potask_store::{Result, Store};
use serde_json::{Value, json};
use tempfile::TempDir;
use uuid::Uuid;

const VALID: &str = include_str!("../../../tests/fixtures/jira-valid.csv");
const ERRORS: &str = include_str!("../../../tests/fixtures/jira-errors.csv");

struct Site {
    root: TempDir,
    db: Store,
    token: String,
    p: Value,
    user: Value,
}
fn key() -> String {
    Uuid::new_v4().to_string()
}
impl Site {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        Store::init(root.path(), "test-code").unwrap();
        let db = Store::open(root.path()).unwrap();
        let me = db
            .call(
                "auth.activate",
                "",
                json!({"code":"test-code","username":"leader","password":"random-test-password"}),
            )
            .unwrap();
        let token = me["token"].as_str().unwrap().to_owned();
        let p = db
            .call(
                "project.create",
                &token,
                json!({"name":"Tide","key":"TIDE","idempotency_key":key()}),
            )
            .unwrap();
        Self {
            root,
            db,
            token,
            p: p["id"].clone(),
            user: me["user_id"].clone(),
        }
    }
    fn call(&self, op: &str, mut req: Value) -> Result<Value> {
        if req.get("project_id").is_none() {
            req["project_id"] = self.p.clone()
        }
        if req.get("idempotency_key").is_none() {
            req["idempotency_key"] = json!(key())
        }
        self.db.call(op, &self.token, req)
    }
    fn ok(&self, op: &str, req: Value) -> Value {
        self.call(op, req).unwrap()
    }
    fn task(&self, key: &str) -> Value {
        self.ok("task.get", json!({"task_id":key}))
    }
    fn plan(&self, csv: &str) -> Value {
        self.ok("import.plan",json!({"source":"jira","csv":csv,"mapping":{"people":{"art.jira":self.user,"qa.jira":null}}}))
    }
    fn request(plan: &Value, csv: &str) -> Value {
        json!({"source":plan["source"],"mapping":plan["mapping"],"csv":csv,"plan_id":plan["plan_id"],"confirmation":plan["confirmation"]})
    }
    fn apply(&self, csv: &str) -> Value {
        self.ok("import.apply", Self::request(&self.plan(csv), csv))
    }
}
#[test]
fn jira_preview_resume_and_conflicts() {
    let mut s = Site::new();
    let errors = s.plan(ERRORS);
    assert_eq!(errors["counts"]["rejected"], 5);
    assert_eq!(errors["counts"]["created"], 120);
    assert_eq!(errors["counts"]["skipped_links"], 1);
    for (i, row) in errors["rows"]
        .as_array()
        .unwrap()
        .iter()
        .skip(120)
        .enumerate()
    {
        assert_eq!(row["line"], i + 123);
        assert!(row["reason"].is_string());
    }
    let plan = s.plan(VALID);
    assert_eq!(
        plan["counts"],
        json!({"created":120,"updated":0,"conflict":0,"unchanged":0,"rejected":0,
        "total":120,"parents":110,"links":15,"skipped_links":0,"processed":0})
    );
    assert_eq!(s.ok("task.list", json!({}))["items"], json!([]));
    let payload = Site::request(&plan, VALID);
    for (k, v) in [
        ("csv", json!(format!("{VALID}\n"))),
        ("source", json!("mirror")),
        ("mapping", json!({})),
        ("confirmation", json!("old")),
    ] {
        let mut bad = payload.clone();
        bad[k] = v;
        assert_eq!(
            s.call("import.apply", bad).unwrap_err().code,
            "import_changed"
        );
    }
    let mut first = payload.clone();
    first["limit"] = json!(40);
    first["idempotency_key"] = json!(key());
    let partial = s.ok("import.apply", first.clone());
    assert_eq!(partial["counts"]["processed"], 40);
    assert_eq!(partial["done"], false);
    assert_eq!(
        s.ok("task.list", json!({}))["items"]
            .as_array()
            .unwrap()
            .len(),
        40
    );
    s.db = Store::open(s.root.path()).unwrap();
    assert_eq!(s.ok("import.apply", first), partial);
    assert_eq!(
        s.ok("import.get", json!({"plan_id":plan["plan_id"]})),
        partial
    );
    let complete = s.ok("import.apply", payload.clone());
    assert_eq!(complete["done"], true);
    assert_eq!(s.ok("import.apply", payload), complete);
    let cards = s.ok("task.list", json!({}));
    let all = cards["items"].as_array().unwrap();
    assert_eq!(all.len(), 120);
    assert_eq!(
        all.iter().filter(|v| v["parent_id"].is_string()).count(),
        110
    );
    assert_eq!(
        all.iter().filter(|v| v["assignee_id"] == s.user).count(),
        90
    );
    let original = s.task("old-11");
    assert_eq!(original["parent_id"], s.task("OLD-1")["id"]);
    assert_eq!(
        original["description"]
            .as_str()
            .unwrap()
            .replace("\r\n", "\n"),
        "Проверить \"ночной\" режим, затем рассвет.\nСравнить свет с катера и с берега."
    );
    assert_eq!(s.task("OLD-12")["description"], "=SUM(1,2)");
    assert_eq!(s.task("OLD-111")["parent_id"], original["id"]);
    assert_eq!(
        s.task("OLD-21")["links"][0]["target_id"],
        s.task("OLD-41")["id"]
    );
    assert_eq!(
        s.ok("task.search", json!({"q":"old-11"}))["items"][0]["id"],
        original["id"]
    );
    assert_eq!(s.apply(VALID)["counts"]["unchanged"], 120);
    let changed = VALID.replace("Настроить свет маяка", "Исходник изменился");
    let stale = s.plan(&changed);
    s.ok("task.update",json!({"task_id":"OLD-11","title":"Ручная правка","expected_revision":original["revision"]}));
    assert_eq!(
        s.call("import.apply", Site::request(&stale, &changed))
            .unwrap_err()
            .code,
        "import_stale"
    );
    let merged = s.apply(&changed);
    assert_eq!(merged["counts"]["conflict"], 1);
    assert_eq!(merged["counts"]["unchanged"], 119);
    assert_eq!(s.apply(VALID)["counts"]["unchanged"], 120);
    assert_eq!(s.task("OLD-11")["title"], "Ручная правка");
}

#[test]
fn mapped_columns_alias_renames_cycles_and_project_boundary() {
    let s = Site::new();
    let mapping = json!({"delimiter":";","columns":{"id":"Код","key":"Ключ","title":"Название","type":"Тип","status":"Этап"},
        "types":{"Сбой":"bug"},"statuses":{"В игре":"in_progress"}});
    let csv = "\u{feff}Код;Ключ;Название;Тип;Этап;Blocks;Private\r\n1;TIDE-1;Тест;Сбой;В игре;2|77;secret\r\n2;ABC-2;Проверка;Task;Open;TIDE-1;another\r\n";
    let make = |body: &str| {
        s.ok(
            "import.plan",
            json!({"csv":body,"mapping":mapping,"source":"jira"}),
        )
    };
    let plan = make(csv);
    assert_eq!(plan["counts"]["links"], 1);
    assert_eq!(plan["counts"]["skipped_links"], 2);
    assert_eq!(plan["report"]["ignored_columns"], json!(["Private"]));
    assert!(!plan.to_string().contains("secret"));
    s.ok("import.apply", Site::request(&plan, csv));
    let t = s.task("TIDE-1");
    assert_ne!(t["key"], "TIDE-1");
    assert_eq!(t["type"], "bug");
    assert_eq!(t["status"], "in_progress");
    let updated = csv
        .replace("TIDE-1", "OLD-8")
        .replace("Тест", "Тестирование");
    let second = s.ok("import.apply", Site::request(&make(&updated), &updated));
    assert_eq!(second["counts"]["updated"], 1);
    let renamed = s.task("OLD-8");
    assert_eq!(renamed["id"], t["id"]);
    assert_eq!(renamed["title"], "Тестирование");
    assert_eq!(renamed["old_keys"], json!(["OLD-8", "TIDE-1"]));
    assert_eq!(s.task("TIDE-1"), renamed);
    let p2 = s.ok("project.create", json!({"name":"Elsewhere","key":"OTHER"}));
    assert_eq!(
        s.call(
            "import.get",
            json!({"project_id":p2["id"],"plan_id":plan["plan_id"]})
        )
        .unwrap_err()
        .code,
        "not_found"
    );
    assert_eq!(
        s.call("task.get", json!({"project_id":p2["id"],"task_id":"OLD-8"}))
            .unwrap_err()
            .code,
        "not_found"
    );
    let collision = s.ok(
        "import.plan",
        json!({"csv":updated,"mapping":mapping,"source":"other"}),
    );
    assert_eq!(collision["counts"]["rejected"], 2);
}

#[test]
fn guarded_csv_reader_tracks_physical_lines() {
    let s = Site::new();
    let crlf = ERRORS.replace("\r\n", "\n").replace('\n', "\r\n");
    let plan = s.plan(&crlf);
    assert_eq!(plan["rows"][120]["line"], 123);
    assert_eq!(plan["rows"][124]["line"], 127);
    let header = "Issue id,Issue key,Summary\n";
    for (body, code) in [
        (format!("{header}7,A-7,\"No end"), "invalid_input"),
        (format!("{header}7,A-7,a\"b"), "invalid_input"),
        (format!("{header}7,A-7,\"foo\"bar"), "invalid_input"),
        (
            format!("{header}{}00", ",".repeat(256)),
            "payload_too_large",
        ),
        (
            format!("{header}{}", "7,A-7,a\n".repeat(50_001)),
            "payload_too_large",
        ),
    ] {
        let err = s
            .call(
                "import.plan",
                json!({"source":"jira","csv":body,"mapping":{}}),
            )
            .unwrap_err();
        assert_eq!(err.code, code);
    }
    assert_eq!(s.ok("task.list", json!({}))["items"], json!([]));
}

#[test]
fn resolved_parents_dependencies_and_independent_local_edits() {
    let s = Site::new();
    let csv = "Issue id,Issue key,Summary,Issue Type,Status,Parent id,Blocks,Description\n3,J-3,Child,Sub-task,Done,2,,\n2,J-2,Parent,Task,Done,J-1,,Keep\n1,J-1,Epic,Epic,Done,,,\n4,J-4,Source,Task,Done,,2,";
    let plan = s.plan(csv);
    assert_eq!(plan["counts"]["created"], 4);
    let mut batch = Site::request(&plan, csv);
    batch["limit"] = json!(1);
    for n in 1..=4 {
        let r = s.ok("import.apply", batch.clone());
        assert_eq!(r["counts"]["processed"], n);
        assert_eq!(r["done"], n == 4);
    }
    for key in ["J-1", "J-2", "J-3", "J-4"] {
        assert_eq!(s.task(key)["status"], "done");
    }
    assert_eq!(s.task("J-4")["links"][0]["target_id"], s.task("J-2")["id"]);
    let t = s.task("J-2");
    s.ok(
        "task.update",
        json!({"task_id":"J-2","title":"Manual","expected_revision":t["revision"]}),
    );
    let merged = s.apply(&csv.replace("Keep", "Remote"));
    assert_eq!(merged["counts"]["updated"], 1);
    assert_eq!(s.task("J-2")["title"], "Manual");
    assert_eq!(s.task("J-2")["description"], "Remote");
    let ambiguous = "Issue id,Issue key,Summary,Issue Type,Parent id\nJ-1,Q-7,Other,Epic,\n7,Q-8,Wrong Parent,Task,J-1";
    assert_eq!(s.plan(ambiguous)["counts"]["rejected"], 1);
}

#[test]
fn preview_reports_impossible_completions_without_partial_links() {
    let s = Site::new();
    let csv = "Issue id,Issue key,Summary,Issue Type,Status,Parent id,Blocks\n1,X-1,Closed parent,Epic,Done,,\n2,X-2,Active child,Task,Open,1,\n3,X-3,Open blocker,Task,Open,,4\n4,X-4,Closed,Task,Done,,";
    let p = s.plan(csv);
    assert_eq!(p["counts"]["rejected"], 2);
    assert_eq!(p["counts"]["skipped_links"], 2);
    assert_eq!(p["counts"]["links"], 0);
    let r = s.ok("import.apply", Site::request(&p, csv));
    assert_eq!(r["counts"]["created"], 2);
    assert_eq!(s.task("X-3")["links"], json!([]));
    assert_eq!(s.task("X-4")["status"], "done");
}

#[test]
fn no_automatic_users_and_no_privilege_escalation() {
    let s = Site::new();
    let csv = "Issue id,Issue key,Summary,Assignee\n45,J-9,Unknown,Who";
    let plan = s.plan(csv);
    assert_eq!(plan["counts"]["rejected"], 1);
    assert_eq!(
        s.ok("member.list", json!({}))["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let member = s.ok(
        "member.add",
        json!({"username":"developer","role":"member"}),
    );
    let login =
        s.db.call(
            "auth.activate",
            "",
            json!({"username":"developer","password":"temporary-password","code":member["code"]}),
        )
        .unwrap();
    for op in ["import.plan", "import.get", "import.apply"] {
        let mut body = Site::request(&plan, csv);
        body["project_id"] = s.p.clone();
        body["idempotency_key"] = json!(key());
        assert_eq!(
            s.db.call(op, login["token"].as_str().unwrap(), body)
                .unwrap_err()
                .code,
            "forbidden"
        );
    }
}
