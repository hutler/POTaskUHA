//! Planning and search share one projection. Changes, snapshots, audit and
//! index updates are committed with their originating command.
use super::*;
use rusqlite::{Row, params_from_iter, types::Value as Sql};

const GAP: i64 = 1 << 20;
const WORK: &[&str] = &["story", "task", "bug"];
const BY_RANK: &str = "pl.rank,t.id";

pub(super) fn board_revision(ctx: &Request) -> Result<i64> {
    Ok(ctx.db.query_row(
        "SELECT board_revision FROM projects WHERE id=?",
        [ctx.project],
        |r| r.get(0),
    )?)
}

fn name(input: &Value) -> Result<&str> {
    let s = text(input, "name")?;
    if s.chars().count() > 128 {
        return Err(Error::invalid("Название длиннее 128 символов."));
    }
    Ok(s)
}

fn planner(ctx: &Request) -> bool {
    ctx.actor.owner.is_none() && matches!(ctx.actor.role.as_str(), "owner" | "planner")
}

fn index(db: &Connection, p: &str, task: &Value) -> Result<()> {
    let id = text(task, "id")?;
    let title = text(task, "title")?.to_lowercase();
    let description = task["description"].as_str().unwrap_or("").to_lowercase();
    let key = text(task, "key")?.to_lowercase();
    let seq=db.query_row(
        "INSERT INTO task_plan(project,task,title,description,rank)
         VALUES(?1,?2,?3,?4,(SELECT coalesce(max(rank),0)+?5 FROM task_plan WHERE project=?1))
         ON CONFLICT(project,task) DO UPDATE SET title=excluded.title,description=excluded.description
         WHERE task_plan.title!=excluded.title OR task_plan.description!=excluded.description
         RETURNING seq",params![p,id,title,description,GAP],|r|r.get::<_,i64>(0)).optional()?;
    if let Some(seq) = seq {
        db.execute(
            "INSERT OR REPLACE INTO plan_fts(rowid,key,title,description) VALUES(?,?,?,?)",
            params![seq, key, title, description],
        )?;
    }
    if let Some(version) = task["version"].as_str().filter(|v| !v.trim().is_empty()) {
        db.execute(
            "INSERT OR IGNORE INTO project_versions(project,name) VALUES(?,?)",
            params![p, version],
        )?;
    }
    Ok(())
}

pub(super) fn backfill(db: &Connection) -> Result<()> {
    let mut stmt = db.prepare("SELECT project,id,key,fields FROM tasks ORDER BY project,number")?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let mut task: Value = serde_json::from_str(&row.get::<_, String>(3)?)?;
        task["id"] = json!(row.get::<_, String>(1)?);
        task["key"] = json!(row.get::<_, String>(2)?);
        index(db, &row.get::<_, String>(0)?, &task)?;
    }
    Ok(())
}

pub(super) fn on_task(ctx: &Request, task: &Value) -> Result<()> {
    let id = text(task, "id")?;
    let team=ctx.db.query_row(
        "SELECT s.team FROM task_plan pl JOIN sprints s ON s.project=pl.project AND s.id=pl.sprint
         WHERE pl.project=? AND pl.task=?",params![ctx.project,id],|r|r.get::<_,String>(0)).optional()?;
    if let Some(team) = team
        && (task["archived"] == true || task["team_id"] != team)
    {
        return Err(Error::new(
            "sprint_conflict",
            "Перед архивированием или сменой команды верните задачу в бэклог.",
        ));
    }
    index(ctx.db, ctx.project, task)
}

fn versions(ctx: &Request) -> Result<Value> {
    if ctx.op == "version.create" {
        let version = name(ctx.input)?;
        ctx.db.execute(
            "INSERT INTO project_versions(project,name) VALUES(?,?)",
            params![ctx.project, version],
        )?;
        let data = json!({"name":version});
        ctx.audit(None, data.clone())?;
        return Ok(data);
    }
    let items = ctx
        .db
        .prepare("SELECT name FROM project_versions WHERE project=? ORDER BY name")?
        .query_map([ctx.project], |r| Ok(json!({"name":r.get::<_,String>(0)?})))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(json!({"items":items}))
}

const SPRINT:&str="SELECT s.id,s.name,s.team,s.status,s.goal,s.start_date,s.end_date,s.revision,
     CASE WHEN s.status='closed' THEN json_array_length(s.snapshot)
          ELSE (SELECT count(*) FROM task_plan WHERE project=s.project AND sprint=s.id) END,
     CASE WHEN s.status='closed' THEN (SELECT count(*) FROM json_each(s.snapshot) WHERE json_extract(value,'$.status')='done')
          ELSE (SELECT count(*) FROM task_plan pl JOIN tasks t ON t.id=pl.task AND t.project=pl.project
                WHERE pl.project=s.project AND pl.sprint=s.id AND t.status='done') END
     FROM sprints s WHERE s.project=?";

fn sprint_row(r: &Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "id":r.get::<_,String>(0)?,
        "name":r.get::<_,String>(1)?,
        "team_id":r.get::<_,String>(2)?,
        "status":r.get::<_,String>(3)?,
        "goal":r.get::<_,Option<String>>(4)?,
        "start_date":r.get::<_,Option<String>>(5)?,
        "end_date":r.get::<_,Option<String>>(6)?,
        "revision":r.get::<_,i64>(7)?,
        "total":r.get::<_,i64>(8)?,
        "done":r.get::<_,i64>(9)?
    }))
}

fn sprint(ctx: &Request, id: &str) -> Result<Value> {
    Ok(ctx.db.query_row(
        &format!("{SPRINT} AND s.id=?"),
        params![ctx.project, id],
        sprint_row,
    )?)
}

fn sprint_members(ctx: &Request, s: &Value) -> Result<Vec<Value>> {
    let id = text(s, "id")?;
    if s["status"] == "closed" {
        let raw = ctx.db.query_row(
            "SELECT snapshot FROM sprints WHERE project=? AND id=?",
            params![ctx.project, id],
            |r| r.get::<_, String>(0),
        )?;
        return Ok(serde_json::from_str(&raw)?);
    }
    let sql=format!("{} AND t.id IN (SELECT task FROM task_plan WHERE project=? AND sprint=?)
                     ORDER BY (SELECT rank FROM task_plan WHERE project=t.project AND task=t.id), t.id",tasks::SELECT_TASK);
    Ok(ctx
        .db
        .prepare(&sql)?
        .query_map(params![ctx.project, ctx.project, id], tasks::task_row)?
        .collect::<rusqlite::Result<Vec<_>>>()?)
}

fn sprint_create(ctx: &Request) -> Result<Value> {
    let (db, p, v) = (ctx.db, ctx.project, ctx.input);
    let id = uid();
    let team = text(v, "team_id")?;
    db.query_row(
        "SELECT 1 FROM teams WHERE id=? AND project=?",
        params![team, p],
        |_| Ok(()),
    )?;
    let date = |field: &str| -> Result<Option<String>> {
        let Some(value) = v.get(field) else {
            return Ok(None);
        };
        let d = value.as_str().unwrap_or_default();
        if d.len() != 10 || chrono::NaiveDate::parse_from_str(d, "%Y-%m-%d").is_err() {
            return Err(Error::invalid("Нужна дата в формате ГГГГ-ММ-ДД."));
        }
        Ok(Some(d.to_owned()))
    };
    let start = date("start_date")?;
    let end = date("end_date")?;
    if start.is_some() && end.is_some() && start > end {
        return Err(Error::invalid("Окончание спринта раньше начала."));
    }
    let goal = v["goal"].as_str();
    if goal.is_some_and(|s| s.len() > 4096) {
        return Err(Error::invalid("Цель спринта длиннее 4 КиБ."));
    }
    db.execute("INSERT INTO sprints(id,project,name,team,status,goal,start_date,end_date) VALUES(?,?,?,?,'planned',?,?,?)",
        params![id,p,name(v)?,team,goal,start,end])?;
    let created = sprint(ctx, &id)?;
    ctx.audit(None, created.clone())?;
    Ok(created)
}

fn sprints(ctx: &Request) -> Result<Value> {
    let (db, p, v) = (ctx.db, ctx.project, ctx.input);
    if ctx.op == "sprint.create" {
        return sprint_create(ctx);
    }
    if ctx.op == "sprint.list" {
        let rows = db
            .prepare(&format!("{SPRINT} ORDER BY s.rowid"))?
            .query_map([p], sprint_row)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        return Ok(json!({"items":rows}));
    }
    let id = text(v, "sprint_id")?;
    let mut s = sprint(ctx, id)?;
    if ctx.op == "sprint.preview" {
        let items = sprint_members(ctx, &s)?;
        s["items"] = Value::Array(items);
        return Ok(s);
    }
    revision(v, s["revision"].as_i64().ok_or_else(Error::internal)?)?;
    let conflict = || {
        Error::new(
            "sprint_conflict",
            "Проверьте состояние спринта и наличие другого активного спринта у команды.",
        )
    };
    match ctx.op {
        "sprint.start" if s["status"] == "planned" => {
            // A partial unique index serializes starts by project and team.
            db.execute(
                "UPDATE sprints SET status='active',revision=revision+1 WHERE project=? AND id=?",
                params![p, id],
            )
            .map_err(|e| {
                if e.sqlite_error_code() == Some(rusqlite::ErrorCode::ConstraintViolation) {
                    conflict()
                } else {
                    e.into()
                }
            })?;
        }
        "sprint.close" if s["status"] == "active" => {
            let target = v["target_sprint_id"].as_str().filter(|s| *s != "backlog");
            if let Some(target_id) = target {
                let next = sprint(ctx, target_id)?;
                if next["team_id"] != s["team_id"] || next["status"] != "planned" {
                    return Err(conflict());
                }
            }
            let items = sprint_members(ctx, &s)?;
            db.execute("UPDATE sprints SET status='closed',revision=revision+1,snapshot=? WHERE project=? AND id=?",
                params![serde_json::to_string(&items)?,p,id])?;
            let mut last: i64 = db.query_row(
                "SELECT coalesce(max(rank),0) FROM task_plan WHERE project=?",
                [p],
                |r| r.get(0),
            )?;
            for t in items {
                let task_id = text(&t, "id")?;
                let dest = if t["status"] == "done" { None } else { target };
                last += GAP;
                db.execute(
                    "UPDATE task_plan SET sprint=?,rank=? WHERE project=? AND task=?",
                    params![dest, last, p, task_id],
                )?;
                ctx.audit(
                    Some(task_id),
                    json!({"from_sprint_id":id,"sprint_id":dest,"status":t["status"]}),
                )?;
            }
        }
        _ => return Err(conflict()),
    }
    let result = sprint(ctx, id)?;
    ctx.audit(None, result.clone())?;
    Ok(result)
}

fn rank(ctx: &Request, id: &str) -> Result<i64> {
    let db = ctx.db;
    let (before, after) = (
        ctx.input["before_id"].as_str(),
        ctx.input["after_id"].as_str(),
    );
    if before.is_some() && after.is_some() {
        return Err(Error::invalid("Укажите одного соседа."));
    }
    let Some(anchor) = before.or(after) else {
        let last: i64 = db.query_row(
            "SELECT coalesce(max(rank),0) FROM task_plan WHERE project=?",
            [ctx.project],
            |r| r.get(0),
        )?;
        return Ok(last + GAP);
    };
    let other = tasks::resolve(ctx, anchor)?;
    if id == other || tasks::load(ctx, &other)?["archived"] == true {
        return Err(Error::invalid("Недопустимый сосед."));
    }
    let mut pivot: i64 = db.query_row(
        "SELECT rank FROM task_plan WHERE project=? AND task=?",
        params![ctx.project, other],
        |r| r.get(0),
    )?;
    if after.is_some() {
        pivot = db
            .query_row(
                "SELECT min(rank) FROM task_plan WHERE project=? AND task!=? AND rank>?",
                params![ctx.project, id, pivot],
                |r| r.get::<_, Option<i64>>(0),
            )?
            .unwrap_or(pivot + GAP * 2);
    }
    let previous: i64 = db.query_row(
        "SELECT coalesce(max(rank),0) FROM task_plan WHERE project=? AND task!=? AND rank<?",
        params![ctx.project, id, pivot],
        |r| r.get(0),
    )?;
    if pivot - previous > 1 {
        return Ok(previous + (pivot - previous) / 2);
    }
    // A dense run is uncommon. Shift a contiguous prefix until a gap opens,
    // leaving distant tasks (and unrelated sprint revisions) untouched.
    let mut probe = pivot;
    let mut ids = Vec::new();
    let mut stmt = db.prepare(
        "SELECT task,rank FROM task_plan WHERE project=? AND task!=? AND rank>=? ORDER BY rank",
    )?;
    let mut rows = stmt.query(params![ctx.project, id, pivot])?;
    while let Some(row) = rows.next()? {
        if row.get::<_, i64>(1)? != probe {
            break;
        }
        ids.push(row.get::<_, String>(0)?);
        probe += 1;
    }
    for shifted in ids.into_iter().rev() {
        db.execute(
            "UPDATE task_plan SET rank=rank+1 WHERE project=? AND task=?",
            params![ctx.project, shifted],
        )?;
    }
    Ok(pivot)
}

fn move_task(ctx: &Request) -> Result<Value> {
    let (db, p, v) = (ctx.db, ctx.project, ctx.input);
    revision(v, board_revision(ctx)?)?;
    let id = tasks::resolve(ctx, text(v, "task_id")?)?;
    let mut task = tasks::load(ctx, &id)?;
    if task["archived"] == true {
        return Err(Error::invalid("Карточка находится в архиве."));
    }
    let (old, old_rank) = db.query_row(
        "SELECT sprint,rank FROM task_plan WHERE project=? AND task=?",
        params![p, id],
        |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, i64>(1)?)),
    )?;
    let mut dest = old.as_deref();
    let mut new_team = None;
    if let Some(selected) = v["sprint_id"].as_str() {
        if !planner(ctx) {
            return Err(Error::forbidden());
        }
        if !WORK.contains(&text(&task, "type")?) {
            return Err(Error::invalid("В спринт добавляются рабочие карточки."));
        }
        dest = if selected == "backlog" {
            None
        } else {
            Some(selected)
        };
        if let Some(target) = dest {
            let s = sprint(ctx, target)?;
            if s["status"] == "closed"
                || (!task["team_id"].is_null() && task["team_id"] != s["team_id"])
            {
                return Err(Error::new(
                    "sprint_conflict",
                    "Выберите открытый спринт той же команды.",
                ));
            }
            if task["team_id"].is_null() {
                new_team = Some(text(&s, "team_id")?.to_owned());
            }
        }
    }
    if let Some(status) = v.get("status")
        && status != &task["status"]
    {
        if !ctx.actor.allows("task.transition") {
            return Err(Error::forbidden());
        }
        let input = json!({"status":status,"reason":v["reason"],"expected_revision":v["task_revision"],"request_id":v["request_id"]});
        let transition = Request {
            op: "task.transition",
            input: &input,
            actor: ctx.actor.clone(),
            ..*ctx
        };
        tasks::change(&transition, &id, &task)?;
    }
    if let Some(team) = new_team {
        let current = tasks::load(ctx, &id)?;
        let input = json!({"team_id":team,"expected_revision":current["revision"],"request_id":v["request_id"]});
        let assign = Request {
            op: "task.update",
            input: &input,
            actor: ctx.actor.clone(),
            ..*ctx
        };
        tasks::change(&assign, &id, &current)?;
    }
    let new_rank = rank(ctx, &id)?;
    db.execute(
        "UPDATE task_plan SET sprint=?,rank=? WHERE project=? AND task=?",
        params![dest, new_rank, p, id],
    )?;
    ctx.audit(
        Some(&id),
        json!({"from_sprint_id":old,"sprint_id":dest,"from_rank":old_rank,"rank":new_rank}),
    )?;
    task = tasks::load(ctx, &id)?;
    task["sprint_id"] = json!(dest);
    task["rank"] = json!(new_rank);
    task["board_revision"] = json!(board_revision(ctx)?);
    Ok(task)
}

const FILTER_KEYS: &[&str] = &[
    "q",
    "status",
    "type",
    "team",
    "assignee",
    "version",
    "discipline",
    "sprint",
    "blocked",
    "archived",
    "sort",
];
fn validate_query(query: &Value) -> Result<()> {
    for (field, val) in query
        .as_object()
        .ok_or_else(|| Error::invalid("Фильтр должен быть объектом."))?
    {
        if !FILTER_KEYS.contains(&field.as_str()) {
            return Err(Error::invalid("Неизвестный параметр фильтра."));
        }
        if matches!(field.as_str(), "blocked" | "archived") {
            if !val.is_boolean() {
                return Err(Error::invalid("Укажите true или false."));
            }
        } else {
            let s = val
                .as_str()
                .ok_or_else(|| Error::invalid("Ожидается строка фильтра."))?;
            if s.contains('\0') || s.len() > 2048 || s.split(',').count() > 100 {
                return Err(Error::invalid("Слишком длинное значение фильтра."));
            }
        }
    }
    sort(query)?;
    Ok(())
}

fn filter_row(r: &Row<'_>) -> rusqlite::Result<Value> {
    let query: Value = serde_json::from_str(&r.get::<_, String>(4)?).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(4, rusqlite::types::Type::Text, Box::new(e))
    })?;
    Ok(json!({
        "id":r.get::<_,String>(0)?,
        "name":r.get::<_,String>(1)?,
        "owner_id":r.get::<_,String>(2)?,
        "shared":r.get::<_,bool>(3)?,
        "query":query,
        "revision":r.get::<_,i64>(5)?
    }))
}
const FILTER: &str = "SELECT id,name,owner,shared,query,revision FROM task_filters WHERE project=? AND (owner=? OR shared=1)";

fn filter(ctx: &Request, id: &str) -> Result<Value> {
    Ok(ctx.db.query_row(
        &format!("{FILTER} AND id=?"),
        params![ctx.project, ctx.actor.id, id],
        filter_row,
    )?)
}

fn filters(ctx: &Request) -> Result<Value> {
    let (db, p, v, actor) = (ctx.db, ctx.project, ctx.input, &ctx.actor.id);
    if ctx.op == "filter.list" {
        let items = db
            .prepare(&format!("{FILTER} ORDER BY name,id"))?
            .query_map(params![p, actor], filter_row)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        return Ok(json!({"items":items}));
    }
    let create = ctx.op == "filter.create";
    let id = if create {
        uid()
    } else {
        text(v, "filter_id")?.to_owned()
    };
    let old = if create {
        Value::Null
    } else {
        filter(ctx, &id)?
    };
    if !create {
        if old["owner_id"] != *actor {
            return Err(Error::forbidden());
        }
        revision(v, old["revision"].as_i64().ok_or_else(Error::internal)?)?;
    }
    let shared = v
        .get("shared")
        .unwrap_or(&old["shared"])
        .as_bool()
        .unwrap_or(false);
    if (shared || old["shared"] == true) && !planner(ctx) {
        return Err(Error::forbidden());
    }
    let deleted = ctx.op == "filter.delete";
    if deleted {
        db.execute(
            "DELETE FROM task_filters WHERE project=? AND id=?",
            params![p, id],
        )?;
    } else {
        let query = v.get("query").unwrap_or(&old["query"]);
        validate_query(query)?;
        let title = name(if v.get("name").is_some() { v } else { &old })?;
        if create {
            db.execute(
                "INSERT INTO task_filters(id,project,name,owner,shared,query) VALUES(?,?,?,?,?,?)",
                params![id, p, title, actor, shared, query.to_string()],
            )?;
        } else {
            db.execute("UPDATE task_filters SET name=?,query=?,shared=?,revision=revision+1 WHERE id=? AND project=?",
                params![title,query.to_string(),shared,id,p])?;
        }
    }
    // Private names and criteria must not leak via project-wide change feeds.
    ctx.audit(
        None,
        json!({
            "filter_id":id,
            "was_shared":old["shared"]==true,
            "shared":shared && !deleted
        }),
    )?;
    if deleted {
        Ok(json!({"ok":true}))
    } else {
        filter(ctx, &id)
    }
}

fn sort(query: &Value) -> Result<&'static str> {
    match query["sort"].as_str().unwrap_or("rank") {
        "rank" => Ok(BY_RANK),
        "newest" => Ok("t.number DESC"),
        "oldest" => Ok("t.number"),
        "title" => Ok("pl.title,t.id"),
        "priority" => Ok(
            "CASE json_extract(t.fields,'$.priority') WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END,pl.rank,t.id",
        ),
        _ => Err(Error::invalid("Неизвестный порядок сортировки.")),
    }
}

// A cursor is scoped to the exact resolved query, principal and board
// revision. Reject stale pages rather than silently skipping reordered rows.
fn page(
    ctx: &Request,
    query: &Value,
    rev: i64,
    limit: i64,
) -> Result<(i64, impl Fn(i64) -> String + use<>)> {
    let secret: String = ctx
        .db
        .query_row("SELECT secret FROM page_secret", [], |row| row.get(0))?;
    let invalid = || {
        Error::new(
            "cursor_expired",
            "Список изменился. Обновите результаты поиска.",
        )
    };
    let origin = ctx.input["cursor"].as_str();
    let (offset, expires) = if let Some(token) = origin {
        let mut chunks = token.split('.');
        let mut number = || {
            chunks
                .next()
                .and_then(|s| s.parse::<i64>().ok())
                .ok_or_else(invalid)
        };
        (number()?, number()?)
    } else {
        (0, now() + 900)
    };
    let scope = json!([
        ctx.actor.id,
        ctx.project,
        query,
        rev,
        limit,
        expires,
        ctx.input["filter_id"]
    ]);
    let cursor = move |offset: i64| {
        format!(
            "{offset}.{expires}.{}",
            digest(&json!([scope, offset, secret]).to_string())
        )
    };
    if offset < 0 || expires <= now() || origin.is_some_and(|token| token != cursor(offset)) {
        return Err(invalid());
    }
    Ok((offset, cursor))
}

fn conditions(ctx: &Request, query: &Value) -> (String, Vec<Sql>) {
    // Start from the sprint index or the FTS row ids instead of probing
    // every historic task for a match. CROSS JOIN pins this loop order.
    let active = query["sprint"] == "active";
    let indexed = query["q"]
        .as_str()
        .is_some_and(|s| s.trim().chars().count() >= 3);
    let mut clause = if active || indexed {
        let index = if indexed {
            "NOT INDEXED"
        } else {
            "INDEXED BY plan_sprint"
        };
        format!(
            " FROM task_plan pl {index} CROSS JOIN tasks t ON pl.project=t.project AND pl.task=t.id
        WHERE pl.project=? AND t.archived=?"
        )
    } else {
        " FROM tasks t JOIN task_plan pl ON pl.project=t.project AND pl.task=t.id
        WHERE t.project=? AND t.archived=?"
            .to_owned()
    };
    let mut values = vec![
        Sql::Text(ctx.project.into()),
        Sql::Integer(i64::from(query["archived"] == true)),
    ];
    if let Some(q) = query["q"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
        let term = q.to_lowercase();
        if term.chars().count() >= 3 {
            // Quote the entire FTS query as a literal substring. Both the
            // indexed text and query are lowercased before trigram tokenizing.
            clause.push_str(
                " AND pl.seq IN (SELECT rowid FROM plan_fts WHERE plan_fts MATCH ?
                UNION SELECT a.seq FROM import_aliases i JOIN task_plan a
                ON a.project=i.project AND a.task=i.task WHERE i.project=? AND i.alias=?)",
            );
            values.push(Sql::Text(format!("\"{}\"", term.replace('"', "\"\""))));
            values.push(Sql::Text(ctx.project.into()));
            values.push(Sql::Text(q.to_ascii_uppercase()));
        } else {
            clause.push_str(" AND (instr(lower(t.key),?)>0 OR instr(pl.title,?)>0 OR instr(pl.description,?)>0)");
            values.extend([
                Sql::Text(term.clone()),
                Sql::Text(term.clone()),
                Sql::Text(term),
            ]);
        }
    }
    for (field, expr) in [
        ("type", "t.kind"),
        ("status", "t.status"),
        ("team", "json_extract(t.fields,'$.team_id')"),
        ("assignee", "json_extract(t.fields,'$.assignee_id')"),
        ("version", "json_extract(t.fields,'$.version')"),
        ("discipline", "json_extract(t.fields,'$.discipline')"),
        ("sprint", "pl.sprint"),
    ] {
        let Some(raw) = query[field].as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        let mut alternatives = vec![];
        if field == "sprint" {
            clause.push_str(" AND t.kind IN ('story','task','bug')");
        }
        for item in raw.split(',').map(str::trim).filter(|s| !s.is_empty()) {
            match (field, item) {
                ("sprint", "backlog") => {
                    alternatives.push("(pl.sprint IS NULL AND t.status!='done')".to_owned())
                }
                ("sprint", "active") => {
                    alternatives.push(
                        "pl.sprint IN (SELECT id FROM sprints WHERE project=? AND status='active')"
                            .to_owned(),
                    );
                    values.push(Sql::Text(ctx.project.into()));
                }
                ("assignee" | "team", "none") => alternatives.push(format!("{expr} IS NULL")),
                _ => {
                    alternatives.push(format!("{expr}=?"));
                    let bound = if field == "assignee" && item == "me" {
                        ctx.actor.id.clone()
                    } else {
                        item.to_owned()
                    };
                    values.push(Sql::Text(bound));
                }
            }
        }
        if !alternatives.is_empty() {
            clause.push_str(&format!(" AND ({})", alternatives.join(" OR ")));
        }
    }
    if let Some(blocked) = query["blocked"].as_bool() {
        clause.push_str(" AND (length(trim(coalesce(json_extract(t.fields,'$.block_reason'),'')))>0 OR EXISTS(
             SELECT 1 FROM links l INDEXED BY link_back CROSS JOIN tasks b ON b.id=l.source AND b.project=l.project
             WHERE l.project=t.project AND l.target=t.id AND l.kind='blocks' AND b.status!='done'))=?");
        values.push(Sql::Integer(i64::from(blocked)));
    }
    (clause, values)
}

fn search(ctx: &Request) -> Result<Value> {
    let (db, v) = (ctx.db, ctx.input);
    let mut query = if let Some(id) = v["filter_id"].as_str() {
        filter(ctx, id)?["query"].take()
    } else {
        json!({})
    };
    for k in FILTER_KEYS {
        if let Some(value) = v.get(*k) {
            query[*k] = value.clone()
        }
    }
    validate_query(&query)?;
    let limit = v
        .get("limit")
        .map_or(Some(50), Value::as_i64)
        .filter(|n| (1..=100).contains(n))
        .ok_or_else(|| Error::invalid("Размер страницы от 1 до 100 карточек."))?;
    let rev = board_revision(ctx)?;
    let (offset, cursor) = page(ctx, &query, rev, limit)?;
    let (clause, mut values) = conditions(ctx, &query);
    let mut counts = json!({"todo":0,"in_progress":0,"in_review":0,"done":0});
    let (mut total, mut work_total, mut work_done) = (0i64, 0i64, 0i64);
    let count_sql = format!(
        "SELECT t.status,count(*),sum(t.kind IN ('story','bug','task')) {clause} GROUP BY t.status"
    );
    let mut count_stmt = db.prepare(&count_sql)?;
    let mut rows = count_stmt.query(params_from_iter(&values))?;
    while let Some(row) = rows.next()? {
        let status: String = row.get(0)?;
        let n: i64 = row.get(1)?;
        counts[&status] = json!(n);
        total += n;
        let work: i64 = row.get(2)?;
        work_total += work;
        if status == "done" {
            work_done = work
        }
    }
    let sql=format!("SELECT t.id,t.key,t.kind,t.status,t.revision,t.archived,t.fields,EXISTS(
        SELECT 1 FROM links l INDEXED BY link_back CROSS JOIN tasks b ON b.project=l.project AND b.id=l.source
        WHERE l.target=t.id AND l.project=t.project AND l.kind='blocks' AND b.status!='done'
        ),pl.sprint,pl.rank,(SELECT a.id FROM attachments a WHERE a.project=t.project AND a.task=t.id
          AND json_extract(a.metadata,'$.preview')=1 ORDER BY a.rowid LIMIT 1),
        (SELECT json_group_array(b.id ORDER BY b.number)
         FROM links l INDEXED BY link_back CROSS JOIN tasks b ON b.project=l.project AND b.id=l.source
         WHERE l.project=t.project AND l.target=t.id AND l.kind='blocks' AND b.archived=0),
        (SELECT json_group_array(alias ORDER BY alias)
         FROM import_aliases WHERE project=t.project AND task=t.id)
        {clause} ORDER BY {} LIMIT ? OFFSET ?",sort(&query)?);
    values.extend([Sql::Integer(limit), Sql::Integer(offset)]);
    let mut items = db
        .prepare(&sql)?
        .query_map(params_from_iter(values), |r| {
            let mut item = tasks::task_row(r)?;
            item["sprint_id"] = json!(r.get::<_, Option<String>>(8)?);
            item["rank"] = json!(r.get::<_, i64>(9)?);
            item["old_keys"] = serde_json::from_str(&r.get::<_, String>(12)?).map_err(|e| {
                rusqlite::Error::FromSqlConversionFailure(
                    12,
                    rusqlite::types::Type::Text,
                    Box::new(e),
                )
            })?;
            if ctx.actor.allows("attachment.get") {
                item["preview_id"] = json!(r.get::<_, Option<String>>(10)?);
            }
            // Completed dependencies still matter for scheduling. The view
            // draws an edge only when both rows are visible across its pages.
            item["blocked_by_ids"] =
                serde_json::from_str(&r.get::<_, String>(11)?).map_err(|e| {
                    rusqlite::Error::FromSqlConversionFailure(
                        11,
                        rusqlite::types::Type::Text,
                        Box::new(e),
                    )
                })?;
            Ok(item)
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if ctx.actor.allows("qa.get") && ctx.actor.allows("task.evidence") {
        for item in &mut items {
            if item["qa_required"] == true
                && let Some(b) = quality::candidate(ctx, text(item, "id")?)?
            {
                item["build_label"] = json!(format!(
                    "{} · {} · {}",
                    text(&b["package"], "name")?,
                    text(&b, "platform")?,
                    &text(&b["package"], "sha256")?[..8]
                ));
            }
        }
    }
    let next = offset + items.len() as i64;
    let next_cursor = (next < total).then(|| cursor(next));
    Ok(json!({
        "items":items, "total":total,"done":counts["done"],"counts":counts,
        "work_total":work_total,"work_done":work_done,
        "revision":rev,"next_cursor":next_cursor
    }))
}

pub(super) fn execute(ctx: &Request) -> Result<Value> {
    match ctx.op {
        "board.get" | "task.search" => search(ctx),
        "task.move" => move_task(ctx),
        "version.list" | "version.create" => versions(ctx),
        "sprint.list" | "sprint.create" | "sprint.start" | "sprint.close" | "sprint.preview" => {
            sprints(ctx)
        }
        "filter.list" | "filter.create" | "filter.update" | "filter.delete" => filters(ctx),
        _ => Err(Error::missing()),
    }
}
