//! Write operations run inside the same transaction as authorization,
//! the idempotency receipt and the append-only audit record.
use super::*;
use potask_domain::{TASK_TYPES, valid_parent, valid_transition};

const FIELDS: &[&str] = &[
    "title",
    "description",
    "priority",
    "assignee_id",
    "team_id",
    "discipline",
    "labels",
    "start_date",
    "due_date",
    "estimate",
    "version",
    "parent_id",
    "block_reason",
    "platform",
    "steps",
    "expected",
    "actual",
    "qa_required",
    "qa_profile",
];

// Resolve keys within this project; never fall back to a global lookup.
pub(super) fn resolve(ctx: &Request, key: &str) -> Result<String> {
    resolve_in(ctx.db, ctx.project, key)
}

pub(super) fn resolve_in(db: &Connection, project: &str, key: &str) -> Result<String> {
    Ok(db.query_row(
        "SELECT id FROM tasks WHERE project=?1 AND (id=?2 OR key=?3)
         UNION ALL SELECT task FROM import_aliases WHERE project=?1 AND alias=?3 LIMIT 1",
        params![project, key, key.to_ascii_uppercase()],
        |r| r.get(0),
    )?)
}

pub(super) const SELECT_TASK: &str =
    "SELECT t.id,t.key,t.kind,t.status,t.revision,t.archived,t.fields, EXISTS(
    SELECT 1 FROM links l INDEXED BY link_back CROSS JOIN tasks b ON b.project=l.project AND b.id=l.source
    WHERE l.target=t.id AND l.project=t.project AND l.kind='blocks' AND b.status!='done'
    ) FROM tasks t WHERE t.project=?";

pub(super) fn task_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let s = r.get::<_, String>(6)?;
    let mut t: Value = serde_json::from_str(&s).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(6, rusqlite::types::Type::Text, Box::new(e))
    })?;
    t["id"] = json!(r.get::<_, String>(0)?);
    t["key"] = json!(r.get::<_, String>(1)?);
    t["type"] = json!(r.get::<_, String>(2)?);
    t["status"] = json!(r.get::<_, String>(3)?);
    t["revision"] = json!(r.get::<_, i64>(4)?);
    t["archived"] = json!(r.get::<_, bool>(5)?);
    t["blocked"] = json!(
        r.get::<_, bool>(7)?
            || t["block_reason"]
                .as_str()
                .is_some_and(|s| !s.trim().is_empty())
    );
    Ok(t)
}

pub(super) fn load(ctx: &Request, id: &str) -> Result<Value> {
    Ok(ctx.db.query_row(
        &format!("{SELECT_TASK} AND t.id=?"),
        params![ctx.project, id],
        task_row,
    )?)
}

// Calendar days are stored as given. Parsing and formatting back rules out
// padding, short years and noncanonical month/day values accepted by strptime.
fn task_date(fields: &Value, key: &str) -> Result<Option<chrono::NaiveDate>> {
    if fields[key].is_null() {
        return Ok(None);
    }
    let invalid = || Error::invalid(&format!("Укажите {key} в формате ГГГГ-ММ-ДД."));
    let raw = fields[key].as_str().ok_or_else(invalid)?;
    if raw.len() != 10 || raw.starts_with("0000") {
        return Err(invalid());
    }
    let day = chrono::NaiveDate::parse_from_str(raw, "%Y-%m-%d").map_err(|_| invalid())?;
    if day.to_string() != raw {
        return Err(invalid());
    }
    Ok(Some(day))
}

fn fields(ctx: &Request, old: Option<&Value>) -> Result<Value> {
    let v = ctx.input;
    let mut out = json!({"priority":"medium"});
    for key in FIELDS {
        if let Some(value) = v.get(*key).or_else(|| old.and_then(|t| t.get(*key))) {
            out[*key] = value.clone();
        }
    }
    let title = text(&out, "title")?;
    if title.chars().count() > 240 {
        return Err(Error::invalid(
            "Заголовок не должен превышать 240 символов.",
        ));
    }
    out["title"] = json!(title);
    if !matches!(text(&out, "priority")?, "low" | "medium" | "high") {
        return Err(Error::invalid("Недопустимый приоритет."));
    }
    for key in [
        "description",
        "steps",
        "expected",
        "actual",
        "block_reason",
        "discipline",
        "platform",
        "version",
    ] {
        let limit = match key {
            "discipline" | "platform" | "version" => 256,
            _ => 65536,
        };
        if !out[key].is_null() && !out[key].as_str().is_some_and(|s| s.len() <= limit) {
            return Err(Error::invalid(&format!(
                "Проверьте поле {key}, максимум {limit} байт."
            )));
        }
    }
    if !out["estimate"].is_null() && out["estimate"].as_u64().is_none() {
        return Err(Error::invalid(
            "Оценка должна быть целым неотрицательным числом.",
        ));
    }
    if v.get("start_date").is_some() || v.get("due_date").is_some() {
        let start = task_date(&out, "start_date")?;
        let due = task_date(&out, "due_date")?;
        if start.zip(due).is_some_and(|(a, b)| a > b) {
            return Err(Error::invalid("Срок задачи не может быть раньше начала."));
        }
    }
    if !out["labels"].is_null()
        && !out["labels"].as_array().is_some_and(|xs| {
            xs.len() <= 64
                && xs.iter().all(|e| {
                    e.as_str()
                        .is_some_and(|s| !s.trim().is_empty() && s.len() <= 256)
                })
        })
    {
        return Err(Error::invalid("Укажите до 64 непустых меток."));
    }
    if !out["qa_required"].is_null() && !out["qa_required"].is_boolean() {
        return Err(Error::invalid("Некорректное значение qa_required."));
    }
    if !out["qa_profile"].is_null() {
        let profile = text(&out, "qa_profile")?.to_owned();
        quality::requirements(&profile)?;
        out["qa_profile"] = json!(profile);
        if out["qa_required"] != true {
            return Err(Error::invalid("Для выбора профиля включите QA."));
        }
    }
    if v.get("assignee_id").is_some() && !out["assignee_id"].is_null() {
        ctx.db.query_row(
            "SELECT 1 FROM members WHERE project=? AND user_id=?",
            params![ctx.project, text(&out, "assignee_id")?],
            |_| Ok(()),
        )?;
    }
    if v.get("team_id").is_some() && !out["team_id"].is_null() {
        ctx.db.query_row(
            "SELECT 1 FROM teams WHERE project=? AND id=?",
            params![ctx.project, text(&out, "team_id")?],
            |_| Ok(()),
        )?;
    }
    let kind = if let Some(prev) = old {
        text(prev, "type")?
    } else if v.get("type").is_some() {
        text(v, "type")?
    } else {
        "task"
    };
    if !TASK_TYPES.contains(&kind) {
        return Err(Error::invalid("Недопустимый тип задачи."));
    }
    let parent = if !out["parent_id"].is_null() {
        let id = resolve(ctx, text(&out, "parent_id")?)?;
        let p = load(ctx, &id)?;
        if p["archived"] == true
            || (p["status"] == "done" && old.is_none_or(|t| t["parent_id"] != id))
        {
            return Err(Error::invalid("Выберите активного родителя."));
        }
        out["parent_id"] = json!(id);
        Some(p)
    } else {
        None
    };
    if !valid_parent(kind, parent.as_ref().and_then(|p| p["type"].as_str())) {
        return Err(Error::invalid("Недопустимая иерархия задач."));
    }
    if let Some(t) = old {
        if t["qa_profile"] != out["qa_profile"] {
            if t["status"] == "done" {
                return Err(Error::invalid("Сначала откройте задачу повторно."));
            }
            if ctx.actor.owner.is_some()
                || !matches!(ctx.actor.role.as_str(), "owner" | "planner" | "qa")
            {
                return Err(Error::forbidden());
            }
        }
        if t["qa_required"] == true
            && out["qa_required"] != true
            && (ctx.actor.role != "owner" || ctx.actor.owner.is_some())
        {
            return Err(Error::forbidden());
        }
        if t["status"] == "done"
            && ((t["qa_required"] != true && out["qa_required"] == true)
                || out["block_reason"]
                    .as_str()
                    .is_some_and(|s| !s.trim().is_empty()))
        {
            return Err(Error::invalid("Сначала откройте задачу повторно."));
        }
    }
    Ok(out)
}

pub(super) fn create(ctx: &Request) -> Result<Value> {
    create_with_id(ctx, &uid(), &std::collections::HashSet::new())
}

pub(super) fn create_with_id(
    ctx: &Request,
    id: &str,
    reserved: &std::collections::HashSet<&str>,
) -> Result<Value> {
    let f = fields(ctx, None)?;
    let kind = ctx.input["type"].as_str().unwrap_or("task").trim();
    // A project may share its prefix with the old Jira installation. Do
    // not allocate a native key that would steal a historical alias.
    let (key, num) = loop {
        let (prefix, num) = ctx.db.query_row(
            "UPDATE projects SET next_num=next_num+1 WHERE id=? RETURNING key,next_num-1",
            [ctx.project],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
        )?;
        let key = format!("{prefix}-{num}");
        if !reserved.contains(key.as_str())
            && !ctx.db.query_row(
                "SELECT EXISTS(SELECT 1 FROM import_aliases WHERE project=? AND alias=?)",
                params![ctx.project, key],
                |r| r.get::<_, bool>(0),
            )?
        {
            break (key, num);
        }
    };
    ctx.db.execute(
        "INSERT INTO tasks(id,project,key,number,kind,status,revision,archived,parent,fields)
        VALUES(?,?,?,?,?,'todo',1,0,?,?)",
        params![
            id,
            ctx.project,
            key,
            num,
            kind,
            f["parent_id"].as_str(),
            f.to_string()
        ],
    )?;
    let t = load(ctx, id)?;
    planning::on_task(ctx, &t)?;
    ctx.audit(Some(id), json!({"after":t}))?;
    Ok(t)
}

pub(super) fn change(ctx: &Request, id: &str, t: &Value) -> Result<Value> {
    let (v, p, db) = (ctx.input, ctx.project, ctx.db);
    revision(v, t["revision"].as_i64().ok_or_else(Error::internal)?)?;
    let open_children: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM tasks WHERE project=? AND parent=? AND status!='done')",
        params![p, id],
        |r| r.get(0),
    )?;
    if ctx.op == "task.transition" {
        let status = text(v, "status")?;
        let reason = v["reason"].as_str().is_some_and(|s| !s.trim().is_empty());
        if !valid_transition(text(t, "status")?, status, reason) {
            return Err(Error::new(
                "invalid_transition",
                "Переход недоступен. Для повторного открытия укажите причину.",
            ));
        }
        if status == "done" {
            if t["qa_required"] == true {
                quality::require_pass(ctx, t)?;
            }
            if t["blocked"] == true || open_children {
                return Err(Error::new(
                    "task_blocked",
                    "Устраните блокировки и завершите дочерние задачи.",
                ));
            }
        }
        db.execute(
            "UPDATE tasks SET status=?,revision=revision+1 WHERE id=? AND project=?",
            params![status, id, p],
        )?;
    } else {
        let archived = v
            .get("archived")
            .map_or(Some(false), Value::as_bool)
            .ok_or_else(|| Error::invalid("Некорректный признак архивирования."))?;
        let f = fields(ctx, Some(t))?;
        if archived {
            let has_dependents:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM tasks WHERE project=? AND parent=? AND archived=0) OR EXISTS(SELECT 1 FROM links WHERE project=? AND source=? AND kind='blocks')",params![p,id,p,id],|r|r.get(0))?;
            if has_dependents
                || t["blocked"] == true
                || open_children
                || f["block_reason"]
                    .as_str()
                    .is_some_and(|s| !s.trim().is_empty())
            {
                return Err(Error::new(
                    "task_blocked",
                    "Нельзя скрыть действующую связь. Сначала снимите блокировки и перенесите зависимые задачи.",
                ));
            }
        }
        db.execute("UPDATE tasks SET fields=?,parent=?,archived=?,revision=revision+1 WHERE project=? AND id=?",params![f.to_string(),f["parent_id"].as_str(),archived,p,id])?;
    }
    let result = load(ctx, id)?;
    quality::after_change(ctx, t, &result)?;
    planning::on_task(ctx, &result)?;
    let mut changed = json!({});
    for key in v.as_object().ok_or_else(Error::internal)?.keys() {
        if FIELDS.contains(&key.as_str()) || matches!(key.as_str(), "status" | "archived") {
            changed[key] = json!({"before":t[key],"after":result[key]});
        }
    }
    ctx.audit(
        Some(id),
        json!({"changes":changed,"reason":v["reason"],"revision":result["revision"]}),
    )?;
    Ok(result)
}
fn list_links(ctx: &Request, id: &str) -> Result<Vec<Value>> {
    let sql = "SELECT l.id,l.kind,l.source=t.id,t.id,t.key
             FROM links l CROSS JOIN tasks t ON t.project=l.project
             AND t.id=CASE WHEN l.source=? THEN l.target ELSE l.source END
             WHERE l.project=? AND (l.source=? OR l.target=?) ORDER BY l.rowid";
    let rows = |r: &rusqlite::Row<'_>| {
        let kind = r.get::<_, String>(1)?;
        let name = match (kind.as_str(), r.get::<_, bool>(2)?) {
            ("blocks", true) => "blocked_by",
            ("duplicate", true) => "duplicated_by",
            _ => &kind,
        };
        Ok(json!({
            "id":r.get::<_,String>(0)?,
            "kind":name,
            "target_id":r.get::<_,String>(3)?,
            "target_key":r.get::<_,String>(4)?
        }))
    };
    Ok(ctx
        .db
        .prepare(sql)?
        .query_map(params![id, ctx.project, id, id], rows)?
        .collect::<rusqlite::Result<_>>()?)
}

fn links(ctx: &Request, id: &str) -> Result<Value> {
    let (v, p, db) = (ctx.input, ctx.project, ctx.db);
    let add = ctx.op == "link.add";
    let (lid, target) = if add {
        let target = resolve(ctx, text(v, "target_id")?)?;
        let to = load(ctx, &target)?;
        if to["archived"] == true {
            return Err(Error::invalid("Задача в архиве."));
        }
        let kind = text(v, "kind")?;
        if !matches!(kind, "blocks" | "duplicate" | "related") {
            return Err(Error::invalid("Недопустимый вид связи."));
        }
        if target == id {
            return Err(Error::new(
                "dependency_cycle",
                "Нельзя связать задачу с самой собой.",
            ));
        }
        if kind != "related" {
            let cycle: bool = db.query_row(
                "WITH RECURSIVE path(id) AS (
            VALUES(?) UNION SELECT l.target FROM links l JOIN path ON path.id=l.source
            WHERE l.project=? AND l.kind=?)
            SELECT EXISTS(SELECT 1 FROM path WHERE id=?)",
                params![target, p, kind, id],
                |r| r.get(0),
            )?;
            if cycle {
                return Err(Error::new("dependency_cycle", "Связь образует цикл."));
            }
        }
        let lid = uid();
        let (src, dst) = if kind == "related" && id > target.as_str() {
            (target.as_str(), id)
        } else {
            (id, target.as_str())
        };
        db.execute(
            "INSERT INTO links(id,project,source,target,kind) VALUES(?,?,?,?,?)",
            params![lid, p, src, dst, kind],
        )?;
        (lid, target)
    } else {
        let lid = text(v, "link_id")?;
        let target=db.query_row("SELECT CASE WHEN source=? THEN target ELSE source END FROM links WHERE id=? AND project=? AND (source=? OR target=?)",params![id,lid,p,id,id],|r|r.get::<_,String>(0))?;
        (lid.to_owned(), target)
    };
    let lookup = |task: &str| {
        list_links(ctx, task)?
            .into_iter()
            .find(|x| x["id"] == lid)
            .ok_or_else(Error::missing)
    };
    let link = lookup(id)?;
    let reverse = lookup(&target)?;
    if !add {
        db.execute(
            "DELETE FROM links WHERE id=? AND project=?",
            params![lid, p],
        )?;
    }
    ctx.audit(Some(id), link.clone())?;
    ctx.audit(Some(&target), reverse)?;
    Ok(if add { link } else { json!({"ok":true}) })
}

fn comment_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "id":r.get::<_,String>(0)?,
        "body":r.get::<_,String>(1)?,
        "username":r.get::<_,String>(2)?,
        "created_at":r.get::<_,String>(3)?,
        "revision":r.get::<_,i64>(4)?,
        "user_id":r.get::<_,String>(5)?
    }))
}
const COMMENT: &str = "SELECT c.id,c.body,u.username,c.created_at,c.revision,c.author FROM comments c JOIN users u ON u.id=c.author WHERE c.project=? AND c.task=?";

// Only names in the project directory resolve. Arbitrary @text remains
// ordinary comment content, not a way to look up other projects' users.
fn directory(ctx: &Request) -> Result<Vec<(String, String)>> {
    if !ctx.actor.allows("member.list") {
        return Ok(Vec::new());
    }
    let sql = "SELECT u.id,u.username FROM members m JOIN users u ON u.id=m.user_id
             WHERE m.project=? ORDER BY u.username";
    Ok(ctx
        .db
        .prepare(sql)?
        .query_map([ctx.project], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?)
}

fn resolve_mentions(comment: &mut Value, members: &[(String, String)]) {
    let body = comment["body"].as_str().unwrap_or_default();
    let mut mentions = Vec::new();
    for (id, name) in members {
        let simple = format!("@{name}");
        let braced = format!("@{{{name}}}");
        let simple_found = body
            .split_whitespace()
            .any(|token| token.trim_end_matches(['.', ',', '!', ':', '?', ';']) == simple);
        if simple_found || body.contains(&braced) {
            mentions.push(json!({"user_id":id,"username":name}));
        }
    }
    comment["mentions"] = Value::Array(mentions);
}

fn comment(ctx: &Request, id: &str) -> Result<Value> {
    let (v, p, db) = (ctx.input, ctx.project, ctx.db);
    let body = text(v, "body")?;
    if body.len() > 16384 {
        return Err(Error::invalid("Комментарий длиннее 16 КиБ."));
    }
    let (cid, mut before) = if ctx.op == "comment.add" {
        let cid = uid();
        db.execute("INSERT INTO comments(id,project,task,author,body,created_at,revision) VALUES(?,?,?,?,?,?,1)",params![cid,p,id,ctx.actor.id,body,timestamp()])?;
        (cid, None)
    } else {
        let cid = text(v, "comment_id")?;
        let previous = db.query_row(
            &format!("{COMMENT} AND c.id=?"),
            params![p, id, cid],
            comment_row,
        )?;
        if previous["user_id"] != ctx.actor.id {
            return Err(Error::forbidden());
        }
        revision(
            v,
            previous["revision"].as_i64().ok_or_else(Error::internal)?,
        )?;
        db.execute(
            "UPDATE comments SET body=?,revision=revision+1 WHERE id=? AND task=? AND project=?",
            params![body, cid, id, p],
        )?;
        (cid.to_owned(), Some(previous))
    };
    let mut after = db.query_row(
        &format!("{COMMENT} AND c.id=?"),
        params![p, id, cid],
        comment_row,
    )?;
    let members = directory(ctx)?;
    if let Some(previous) = &mut before {
        resolve_mentions(previous, &members);
    }
    resolve_mentions(&mut after, &members);
    ctx.audit(Some(id), json!({"before":before,"after":after}))?;
    Ok(after)
}

fn attachment(ctx: &Request, id: &str) -> Result<Value> {
    let (v, p, db) = (ctx.input, ctx.project, ctx.db);
    if ctx.op == "attachment.get" {
        let aid = text(v, "attachment_id")?;
        let raw = db.query_row(
            "SELECT metadata FROM attachments WHERE project=? AND task=? AND id=?",
            params![p, id, aid],
            |r| r.get::<_, String>(0),
        )?;
        return files::download(
            &ctx.store.root,
            aid,
            &serde_json::from_str(&raw)?,
            v["preview"] == true,
        );
    }
    let used: u64 = db.query_row(
        "SELECT coalesce(sum(size),0) FROM attachments WHERE project=?",
        [p],
        |r| r.get(0),
    )?;
    let aid = uid();
    let data = v["content_base64"]
        .as_str()
        .ok_or_else(|| Error::invalid("Нет содержимого файла."))?;
    let metadata = files::upload(
        &ctx.store.root,
        &aid,
        text(v, "name")?,
        data,
        ctx.store.quota.saturating_sub(used),
    )?;
    db.execute(
        "INSERT INTO attachments(id,project,task,size,metadata) VALUES(?,?,?,?,?)",
        params![aid, p, id, metadata["size"].as_u64(), metadata.to_string()],
    )?;
    ctx.audit(Some(id), metadata.clone())?;
    Ok(metadata)
}

fn detail(ctx: &Request, id: &str, mut t: Value) -> Result<Value> {
    let args = [ctx.project, id];
    t["old_keys"] = json!(
        ctx.db
            .prepare("SELECT alias FROM import_aliases WHERE project=? AND task=? ORDER BY alias")?
            .query_map(args, |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?
    );
    t["links"] = Value::Array(list_links(ctx, id)?);
    t["comments"] = Value::Array(
        ctx.db
            .prepare(&format!("{COMMENT} ORDER BY c.rowid"))?
            .query_map(args, comment_row)?
            .collect::<rusqlite::Result<_>>()?,
    );
    if let Some(comments) = t["comments"].as_array_mut()
        && !comments.is_empty()
    {
        let members = directory(ctx)?;
        for item in comments {
            resolve_mentions(item, &members);
        }
    }
    let children = "SELECT id,key,json_extract(fields,'$.title'),status FROM tasks
                  WHERE project=? AND parent=? AND archived=0 ORDER BY number";
    t["children"] = Value::Array(
        ctx.db
            .prepare(children)?
            .query_map(args, |r| {
                Ok(json!({
                    "id":r.get::<_,String>(0)?,
                    "key":r.get::<_,String>(1)?,
                    "title":r.get::<_,String>(2)?,
                    "status":r.get::<_,String>(3)?
                }))
            })?
            .collect::<rusqlite::Result<_>>()?,
    );
    let mut files = vec![];
    for raw in ctx
        .db
        .prepare("SELECT metadata FROM attachments WHERE project=? AND task=? ORDER BY rowid")?
        .query_map(args, |r| r.get::<_, String>(0))?
    {
        files.push(serde_json::from_str(&raw?)?);
    }
    t["attachments"] = Value::Array(files);
    Ok(t)
}

pub(super) fn preview(db: &Connection, project: &str, id: &str) -> Result<Value> {
    // Select only the shared fields. Future task extensions stay private by default.
    Ok(db.query_row(
        "SELECT p.key,t.key,json_extract(t.fields,'$.title'),t.status,t.revision
         FROM tasks t JOIN projects p ON p.id=t.project
         WHERE t.project=? AND t.id=? AND t.archived=0",
        params![project, id],
        |r| {
            Ok(json!({
                "project_id":project,
                "project_key":r.get::<_,String>(0)?,
                "task_id":id,
                "task_key":r.get::<_,String>(1)?,
                "title":r.get::<_,String>(2)?,
                "status":r.get::<_,String>(3)?,
                "revision":r.get::<_,i64>(4)?
            }))
        },
    )?)
}

fn history(ctx: &Request, id: &str) -> Result<Value> {
    let sql = "SELECT a.action,u.username,a.created_at,a.details,a.actor FROM audit a JOIN users u ON u.id=a.actor WHERE a.project=? AND a.task=? ORDER BY a.seq";
    let rows = |r: &rusqlite::Row<'_>| {
        let details: Value = serde_json::from_str(&r.get::<_, String>(3)?).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(3, rusqlite::types::Type::Text, Box::new(e))
        })?;
        Ok(json!({
            "action":r.get::<_,String>(0)?,
            "username":r.get::<_,String>(1)?,
            "created_at":r.get::<_,String>(2)?,
            "details":details,
            "user_id":r.get::<_,String>(4)?
        }))
    };
    let items = ctx
        .db
        .prepare(sql)?
        .query_map([ctx.project, id], rows)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(json!({"items":items}))
}

pub(super) fn execute(ctx: &Request) -> Result<Value> {
    if ctx.op == "task.create" {
        return create(ctx);
    }
    if ctx.op == "task.list" {
        let archived = ctx
            .input
            .get("archived")
            .map_or(Some(false), Value::as_bool)
            .ok_or_else(|| Error::invalid("Укажите признак архивирования."))?;
        let sql = format!("{SELECT_TASK} AND t.archived=? ORDER BY t.number DESC");
        let items = ctx
            .db
            .prepare(&sql)?
            .query_map(params![ctx.project, archived], task_row)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        return Ok(json!({"items":items}));
    }
    let id = resolve(ctx, text(ctx.input, "task_id")?)?;
    if ctx.op == "task.preview" {
        return preview(ctx.db, ctx.project, &id);
    }
    let task = load(ctx, &id)?;
    if task["archived"] == true
        && is_write(ctx.op)
        && !(ctx.op == "task.update" && ctx.input["archived"] == false)
    {
        return Err(Error::invalid(
            "Для редактирования сначала восстановите задачу из архива.",
        ));
    }
    match ctx.op {
        "task.get" => detail(ctx, &id, task),
        "task.update" | "task.transition" => change(ctx, &id, &task),
        "task.history" => history(ctx, &id),
        "link.add" | "link.remove" => links(ctx, &id),
        "comment.add" | "comment.update" => comment(ctx, &id),
        "attachment.add" | "attachment.get" => attachment(ctx, &id),
        _ => Err(Error::missing()),
    }
}
