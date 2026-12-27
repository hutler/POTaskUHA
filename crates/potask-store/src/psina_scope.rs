//! Narrow PSina routes. The caller authenticates and starts one store transaction.
//! Never reuse a full project board, task detail, search count or cached task here.
use super::*;

fn member(ctx: &Request, team: &str) -> Result<()> {
    let a = &ctx.actor;
    if ctx.db.is_autocommit() {
        return Err(Error::internal());
    }
    if team.is_empty() || a.home.as_deref().is_some_and(|p| p != ctx.project) {
        return Err(Error::missing());
    }
    // Agents have no independent membership. Bind the actual agent to its
    // current owner and check the same local role used for authorization.
    ctx.db.query_row(
        "SELECT 1 FROM users u
         JOIN members m ON m.user_id=coalesce(u.owner_id,u.id)
         JOIN users h ON h.id=m.user_id AND h.active=1 AND h.owner_id IS NULL
         JOIN projects p ON p.id=m.project
         JOIN teams t ON t.project=m.project AND t.id=m.team_id
         WHERE u.id=? AND u.active=1 AND u.owner_id IS ? AND m.role=? AND p.id=? AND t.id=? AND p.archived=0",
        params![a.id, a.owner, a.role, ctx.project, team],
        |_| Ok(()),
    )?;
    Ok(())
}

/// Internal task ID only, including for lease operations and receipt replays.
pub(super) fn check_task(ctx: &Request, team: &str, task_id: &str) -> Result<()> {
    member(ctx, team)?;
    ctx.db.query_row(
        "SELECT 1 FROM tasks WHERE project=? AND id=? AND archived=0
         AND json_extract(fields,'$.team_id')=?",
        params![ctx.project, task_id, team],
        |_| Ok(()),
    )?;
    Ok(())
}

pub(super) fn execute(ctx: &Request, team: &str) -> Result<Value> {
    let input = ctx.input;
    if ctx.actor.owner.is_some() || !ctx.actor.allows(ctx.op) {
        return Err(Error::forbidden());
    }
    if input["project_id"] != ctx.project || input["team_id"] != team {
        return Err(Error::missing());
    }
    let allowed: &[&str] = match ctx.op {
        "task.list" => &[],
        "task.search" => &["q", "suggest"],
        "task.get" => &["task_id"],
        "attachment.get" => &["task_id", "attachment_id", "preview"],
        "task.transition" => &[
            "task_id",
            "status",
            "reason",
            "expected_revision",
            "idempotency_key",
        ],
        _ => return Err(Error::forbidden()),
    };
    for key in input.as_object().ok_or_else(Error::forbidden)?.keys() {
        if !matches!(
            key.as_str(),
            "installation"
                | "subject"
                | "local_id"
                | "expires_at_ms"
                | "project_id"
                | "team_id"
                | "request_id"
        ) && !allowed.contains(&key.as_str())
        {
            return Err(Error::forbidden());
        }
    }

    if matches!(ctx.op, "task.list" | "task.search") {
        member(ctx, team)?;
        return list(ctx, team);
    }
    // Resolve the native key or historical alias once and authorize the
    // resolved task before reading files, checking versions or looking up receipts.
    let id = tasks::resolve(ctx, text(input, "task_id")?)?;
    check_task(ctx, team, &id)?;
    match ctx.op {
        "task.get" => detail(ctx, &id),
        "attachment.get" => {
            if input.get("preview").is_some_and(|v| !v.is_boolean()) {
                return Err(Error::invalid("Укажите признак превью."));
            }
            let attachment = text(input, "attachment_id")?;
            let metadata: String = ctx.db.query_row(
                "SELECT metadata FROM attachments WHERE project=? AND task=? AND id=?",
                params![ctx.project, id, attachment],
                |row| row.get(0),
            )?;
            files::download(
                &ctx.store.root,
                attachment,
                &serde_json::from_str(&metadata)?,
                input["preview"] == true,
            )
        }
        "task.transition" => transition(ctx, team, &id),
        _ => Err(Error::forbidden()),
    }
}

fn list(ctx: &Request, team: &str) -> Result<Value> {
    let input = ctx.input;
    let q = if ctx.op == "task.search" {
        let q = text(input, "q")?;
        if q.len() > 1024 || input.get("suggest").is_some_and(|v| !v.is_boolean()) {
            return Err(Error::invalid("Проверьте параметры поиска."));
        }
        q.to_lowercase()
    } else {
        String::new()
    };
    // Match literal Unicode substrings only inside the authorized projection.
    // Avoid project-wide FTS ranks, board revisions, dependency flags and cursors.
    let mut statement = ctx.db.prepare(
        "SELECT id,key,status,revision,json_extract(fields,'$.title'),
                json_extract(fields,'$.description')
         FROM tasks WHERE project=? AND archived=0 AND json_extract(fields,'$.team_id')=?
         ORDER BY number DESC",
    )?;
    let mut rows = statement.query(params![ctx.project, team])?;
    let mut items = Vec::new();
    while let Some(row) = rows.next()? {
        let key = row.get::<_, String>(1)?;
        let title = row.get::<_, String>(4)?;
        if !q.is_empty()
            && !key.to_lowercase().contains(&q)
            && !title.to_lowercase().contains(&q)
            && (input["suggest"] == true
                || !row
                    .get::<_, Option<String>>(5)?
                    .is_some_and(|s| s.to_lowercase().contains(&q)))
        {
            continue;
        }
        items.push(json!({
            "id":row.get::<_,String>(0)?, "key":key, "title":title,
            "status":row.get::<_,String>(2)?, "revision":row.get::<_,i64>(3)?, "team_id":team
        }));
        if input["suggest"] == true && items.len() == 10 {
            break;
        }
    }
    Ok(json!({"count":items.len(),"items":items}))
}

fn detail(ctx: &Request, id: &str) -> Result<Value> {
    let t = tasks::load(ctx, id)?;
    let mut attachments = Vec::new();
    let mut stmt = ctx
        .db
        .prepare("SELECT metadata FROM attachments WHERE project=? AND task=? ORDER BY rowid")?;
    for raw in stmt.query_map([ctx.project, id], |row| row.get::<_, String>(0))? {
        attachments.push(serde_json::from_str::<Value>(&raw?)?);
    }
    // Do not embed links, hidden children, mentions, parent IDs or block status.
    Ok(json!({
        "id":id,"key":t["key"],"title":t["title"],"description":t["description"],
        "status":t["status"],"revision":t["revision"],"team_id":t["team_id"],
        "assignee_id":t["assignee_id"],"attachments":attachments
    }))
}

fn transition(ctx: &Request, team: &str, id: &str) -> Result<Value> {
    let v = ctx.input;
    if v.get("reason")
        .is_some_and(|r| r.as_str().is_none_or(|s| s.len() > 4096))
    {
        return Err(Error::invalid("Проверьте причину перехода."));
    }
    // Keep only stable command fields in the native fingerprint. Reserved
    // scope separates receipts from other teams and from standalone calls.
    let command = json!({
        "project_id":ctx.project, "task_id":id, "status":text(v,"status")?,
        "expected_revision":v["expected_revision"].as_i64(),
        "reason":v["reason"], "request_id":v["request_id"].as_str(),
        "idempotency_key":text(v,"idempotency_key")?,
        "psina_scope":[team, v["installation"], v["subject"]]
    });
    let result = Request {
        input: &command,
        actor: ctx.actor.clone(),
        ..*ctx
    }
    .mutate()?;
    if result["id"] != id || result["team_id"] != team {
        return Err(Error::missing());
    }
    Ok(json!({"id":id,"key":result["key"],"team_id":team,
        "status":result["status"],"revision":result["revision"]}))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Lab {
        db: Connection,
        store: Store,
        _tmp: tempfile::TempDir,
    }

    impl Lab {
        fn new() -> Result<Self> {
            let tmp = tempfile::tempdir()?;
            Store::init(tmp.path(), "setup")?;
            let store = Store::open(tmp.path())?;
            let db = connect(tmp.path(), false)?;
            db.execute_batch(
                r#"INSERT INTO users(id,username,lookup,active) VALUES ('u','Person','person',1);
                   INSERT INTO users(id,username,lookup,owner_id) VALUES ('a','Bot','agent:a','u');
                   UPDATE psina_state SET installation='lab',mode='pilot' WHERE id=1;
                   INSERT INTO psina_links(user_id,installation,subject) VALUES ('u','lab','person');
                   INSERT INTO psina_pilot(user_id) VALUES ('u');
                   INSERT INTO projects(id,key,name) VALUES ('p','PP','Main'),('q','QQ','Private');
                   INSERT INTO teams(id,project,name) VALUES
                     ('blue','p','Blue'), ('red','p','Red'), ('away','q','Away');
                   INSERT INTO members(project,user_id,role,team_id) VALUES ('p','u','member','blue');
                   INSERT INTO tasks(id,project,key,number,kind,status,revision,archived,fields) VALUES
                     ('own','p','PP-1',1,'task','todo',1,0,
                       '{"title":"Рисунок","description":"кувшин","team_id":"blue","assignee_id":"u"}'),
                     ('other','p','PP-2',2,'task','todo',1,0,'{"title":"Секрет","team_id":"red"}'),
                     ('empty','p','PP-3',3,'task','todo',1,0,'{"title":"Секрет"}'),
                     ('old','p','PP-4',4,'task','todo',1,1,'{"title":"Секрет","team_id":"blue"}'),
                     ('private','q','QQ-1',1,'task','todo',1,0,'{"title":"Секрет","team_id":"away"}');
                   UPDATE tasks SET parent='own' WHERE id='other';
                   INSERT INTO links VALUES ('edge','p','other','own','blocks');
                   INSERT INTO import_aliases VALUES ('p','OLD-1','own'),('p','OLD-2','other');
                   INSERT INTO comments VALUES ('comment','p','own','u','PP-2','earlier',1);
                   INSERT INTO assignments(id,project,task,created_by,goal,designated,created_at,deadline,status)
                     VALUES ('work','p','own','u','goal','a','earlier',100,'queued');"#,
            )?;
            Ok(Self {
                db,
                store,
                _tmp: tmp,
            })
        }

        fn request(&self, op: &str, mut input: Value) -> Result<Value> {
            input["installation"] = json!("lab");
            input["local_id"] = json!("u");
            input["subject"] = json!("person");
            input["project_id"] = json!("p");
            input["team_id"] = json!("blue");
            input["request_id"] = json!(uid());
            if input.get("expires_at_ms").is_none() {
                input["expires_at_ms"] = json!(Utc::now().timestamp_millis() + 4000);
            }
            self.store.psina(op, input)
        }

        fn attach(&self, task: &str) -> Result<String> {
            let id = uid();
            let meta = files::upload(&self.store.root, &id, "file", "YWJj", 32)?;
            self.db.execute(
                "INSERT INTO attachments VALUES (?,'p',?,3,?)",
                params![id, task, meta.to_string()],
            )?;
            Ok(id)
        }
    }

    fn actor() -> account::Actor {
        account::Actor {
            id: "u".into(),
            username: "Person".into(),
            owner: None,
            admin: false,
            role: "member".into(),
            archived: false,
            home: None,
            scopes: vec![],
        }
    }

    fn hidden(value: Result<Value>) {
        let error = value.unwrap_err();
        assert_eq!(error.code, "not_found");
        assert_eq!(error.message, Error::missing().message);
        assert!(error.current_revision.is_none());
    }

    #[test]
    fn scoped_results_aliases_search_and_files() -> Result<()> {
        let lab = Lab::new()?;
        let own = lab.attach("own")?;
        let other = lab.attach("other")?;
        let list = lab.request("task.list", json!({}))?;
        assert_eq!(list["count"], 1);
        assert_eq!(list["items"][0]["id"], "own");
        let card = lab.request("task.get", json!({"task_id":"old-1"}))?;
        assert_eq!(card["assignee_id"], "u");
        assert_eq!(card["attachments"][0]["id"], own);
        for key in ["links", "children", "blocked", "parent_id", "comments"] {
            assert!(card.get(key).is_none());
        }
        for id in ["other", "PP-2", "OLD-2", "QQ-1", "empty", "old", "missing"] {
            hidden(lab.request("task.get", json!({"task_id":id})));
        }
        for suggest in [true, false] {
            for (query, count) in [("рисУН", 1), ("секрет", 0), ("PP-2", 0), ("%", 0)] {
                let found = lab.request("task.search", json!({"q":query,"suggest":suggest}))?;
                assert_eq!(found["count"], count);
                assert_eq!(found["items"].as_array().unwrap().len(), count);
            }
        }
        let file = lab.request(
            "attachment.get",
            json!({"task_id":"PP-1","attachment_id":own}),
        )?;
        assert_eq!(file["content_base64"], "YWJj");
        for id in ["own", "other"] {
            for preview in [true, false] {
                hidden(lab.request(
                    "attachment.get",
                    json!({"task_id":id,"attachment_id":other,"preview":preview}),
                ));
            }
        }
        Ok(())
    }

    #[test]
    fn authorize_before_receipt_and_never_grant_extra_operations() -> Result<()> {
        let lab = Lab::new()?;
        let own = lab.attach("own")?;
        let mut input = json!({"task_id":"PP-1","status":"in_progress","expected_revision":1,
            "idempotency_key":uid()});
        let first = lab.request("task.transition", input.clone())?;
        assert_eq!(first["revision"], 2);
        assert_eq!(first["status"], "in_progress");
        input["expires_at_ms"] = json!(0);
        assert_eq!(
            lab.request("task.transition", input.clone())
                .unwrap_err()
                .code,
            "unauthenticated"
        );
        input.as_object_mut().unwrap().remove("expires_at_ms");
        assert_eq!(first, lab.request("task.transition", input.clone())?);
        let mut changed = input.clone();
        changed["status"] = json!("done");
        assert_eq!(
            lab.request("task.transition", changed).unwrap_err().code,
            "idempotency_conflict"
        );
        let mut foreign = input.clone();
        foreign["task_id"] = json!("OLD-2");
        foreign["expected_revision"] = json!(9000);
        hidden(lab.request("task.transition", foreign));
        for op in ["member.add", "task.update", "board.get", "assignment.claim"] {
            assert_eq!(lab.request(op, json!({})).unwrap_err().code, "forbidden");
        }
        let mut extra = input.clone();
        extra["role"] = json!("owner");
        assert_eq!(
            lab.request("task.transition", extra).unwrap_err().code,
            "forbidden"
        );
        let unchanged: bool = lab.db.query_row(
            "SELECT (SELECT count(*) FROM audit WHERE actor='u' AND action='task.transition' AND task='own')=1
             AND EXISTS (SELECT 1 FROM tasks WHERE id='own' AND json_extract(fields,'$.assignee_id')='u')
             AND EXISTS (SELECT 1 FROM assignments WHERE id='work' AND created_by='u' AND designated='a')
             AND EXISTS (SELECT 1 FROM comments WHERE id='comment' AND author='u')", [], |r|r.get(0))?;
        assert!(unchanged);
        lab.db
            .execute("UPDATE members SET role='viewer' WHERE user_id='u'", [])?;
        assert_eq!(
            lab.request("task.transition", input.clone())
                .unwrap_err()
                .code,
            "forbidden"
        );
        lab.db.execute(
            "UPDATE members SET role='member',team_id='red' WHERE user_id='u'",
            [],
        )?;
        hidden(lab.request("task.transition", input.clone()));
        hidden(lab.request("task.list", json!({})));
        lab.db
            .execute("UPDATE members SET team_id='blue' WHERE user_id='u'", [])?;
        lab.db.execute("UPDATE tasks SET fields=json_set(fields,'$.team_id','red'),revision=revision+1 WHERE id='own'",[])?;
        hidden(lab.request("task.transition", input));
        hidden(lab.request(
            "attachment.get",
            json!({"task_id":"own","attachment_id":own}),
        ));
        assert_eq!(
            lab.request("task.search", json!({"q":"рисунок","suggest":true}))?["count"],
            0
        );
        Ok(())
    }

    #[test]
    fn lease_uses_current_owner_and_internal_id_only() -> Result<()> {
        let lab = Lab::new()?;
        let input = json!({"project_id":"p","team_id":"blue"});
        let tx = lab.db.unchecked_transaction()?;
        let mut ctx = Request {
            db: &tx,
            store: &lab.store,
            actor: actor(),
            project: "p",
            op: "task.list",
            input: &input,
        };
        ctx.actor.id = "a".into();
        ctx.actor.owner = Some("u".into());
        ctx.actor.home = Some("p".into());
        ctx.actor.scopes.push("task.list".into());
        check_task(&ctx, "blue", "own")?;
        assert_eq!(execute(&ctx, "blue").unwrap_err().code, "forbidden");
        for (team, id) in [
            ("red", "other"),
            ("blue", "other"),
            ("blue", "OLD-1"),
            ("away", "private"),
        ] {
            assert_eq!(check_task(&ctx, team, id).unwrap_err().code, "not_found");
        }
        tx.execute("UPDATE users SET active=0 WHERE id='u'", [])?;
        assert_eq!(
            check_task(&ctx, "blue", "own").unwrap_err().code,
            "not_found"
        );
        tx.execute("UPDATE users SET active=1 WHERE id='u'", [])?;
        tx.execute("DELETE FROM members WHERE user_id='u'", [])?;
        assert_eq!(
            check_task(&ctx, "blue", "own").unwrap_err().code,
            "not_found"
        );
        Ok(())
    }
}
