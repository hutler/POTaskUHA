use super::*;

pub(super) fn visible(ctx: &Request, instance: &str) -> Result<bool> {
    if instance == "manual" {
        return Ok(ctx.actor.allows("task.evidence"));
    }
    Ok(ctx.db.query_row(
        "SELECT EXISTS(SELECT 1 FROM connections c,json_each(c.roles) r
        WHERE c.project=? AND c.instance=? AND c.active AND r.value=?)",
        params![ctx.project, instance, ctx.actor.role],
        |r| r.get(0),
    )?)
}

fn registry(ctx: &Request) -> Result<Vec<Value>> {
    Ok(ctx.db.prepare("SELECT instance,kind,status,last_sync,
        (SELECT count(*) FROM source_quarantine q WHERE q.project=c.project AND q.instance=c.instance)
        FROM connections c WHERE project=? AND active AND EXISTS(SELECT 1 FROM json_each(roles) WHERE value=?)
        ORDER BY kind,instance")?.query_map(params![ctx.project,ctx.actor.role],|r|Ok(json!({
            "instance":r.get::<_,String>(0)?,"kind":r.get::<_,String>(1)?,"status":r.get::<_,String>(2)?,
            "last_sync":r.get::<_,Option<String>>(3)?,"quarantined":r.get::<_,i64>(4)?
        })))?.collect::<rusqlite::Result<_>>()?)
}

fn changes(ctx: &Request, task: &str, all: bool) -> Result<Vec<Value>> {
    let rows = ctx
        .db
        .prepare(
            "SELECT c.id,c.source,l.role FROM changesets c
        JOIN connections a ON c.project=a.project AND c.instance=a.instance
        LEFT JOIN change_links l ON l.project=c.project AND l.change_id=c.id AND l.task=?
        WHERE c.project=? AND a.active AND (? OR l.role IS NOT NULL)
        AND EXISTS(SELECT 1 FROM json_each(a.roles) WHERE value=?) ORDER BY c.rowid DESC",
        )?
        .query_map(params![task, ctx.project, all, ctx.actor.role], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    rows.into_iter()
        .map(|(id, raw, role)| {
            Ok(json!({"id":id,"role":role,"source":serde_json::from_str::<Value>(&raw)?}))
        })
        .collect()
}

pub(super) fn package(ctx: &Request, task: &str, id: &str) -> Result<Value> {
    if !ctx.actor.allows("task.evidence") {
        return Err(Error::missing());
    }
    let (alias, raw): (String, String) = ctx.db.query_row(
        "SELECT instance,data FROM packages WHERE project=? AND id=?",
        params![ctx.project, id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    if !visible(ctx, &alias)? {
        return Err(Error::missing());
    }
    let mut pkg: Value = serde_json::from_str(&raw)?;
    pkg["id"] = json!(id);
    if alias == "manual" {
        return Ok(pkg);
    }
    let sources = pkg["sources"].as_array().ok_or_else(Error::internal)?;
    let mut missing = pkg["quality"] != "confirmed" || sources.is_empty();
    let mut mismatch = false;
    for s in sources {
        let instance = text(s, "instance")?;
        if !visible(ctx, instance)? {
            return Err(Error::missing());
        }
        let found: bool = ctx.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM changesets WHERE project=? AND instance=? AND source=?)",
            params![ctx.project, instance, s.to_string()],
            |r| r.get(0),
        )?;
        missing |= !found;
    }
    if !task.is_empty() {
        let fixes=ctx.db.prepare("SELECT c.source FROM change_links l JOIN changesets c ON l.project=c.project AND c.id=l.change_id
            WHERE l.project=? AND l.task=? AND l.role='fix'")?
            .query_map(params![ctx.project,task],|r|r.get::<_,String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for raw in &fixes {
            let fix: Value = serde_json::from_str(raw)?;
            if !visible(ctx, text(&fix, "instance")?)? {
                return Err(Error::missing());
            }
            if !sources.contains(&fix) {
                if sources.iter().any(|s| s["instance"] == fix["instance"]) {
                    mismatch = true
                } else {
                    missing = true
                }
            }
        }
        missing |= fixes.len() != sources.len();
    }
    pkg["quality"] = json!(if mismatch {
        "mismatch"
    } else if missing {
        "missing"
    } else {
        "confirmed"
    });
    Ok(pkg)
}

pub(super) fn view(ctx: &Request, task: &str) -> Result<Value> {
    let ids = ctx
        .db
        .prepare("SELECT id FROM packages WHERE project=? ORDER BY rowid DESC")?
        .query_map([ctx.project], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut packages = Vec::new();
    for id in ids {
        match package(ctx, task, &id) {
            Ok(p) => packages.push(p),
            Err(e) if e.code == "not_found" => {}
            Err(e) => return Err(e),
        }
    }
    let mut missing = Vec::new();
    if !packages.iter().any(|p| p["quality"] == "confirmed") {
        missing.push("build_evidence")
    }
    let connections = registry(ctx)?;
    if connections.iter().any(|c| c["status"] != "online") {
        missing.push("source_unavailable")
    }
    Ok(
        json!({"packages":packages,"changes":changes(ctx,task,false)?,"connections":connections,"missing":missing}),
    )
}

fn link(ctx: &Request, task: &str) -> Result<Value> {
    let t = tasks::load(ctx, task)?;
    revision(
        ctx.input,
        t["revision"].as_i64().ok_or_else(Error::internal)?,
    )?;
    if t["archived"] == true || t["status"] == "done" {
        return Err(Error::invalid("Откройте активную задачу."));
    }
    let id = text(ctx.input, "change_id")?;
    let role = text(ctx.input, "role")?;
    let (instance, raw): (String, String) = ctx.db.query_row(
        "SELECT instance,source FROM changesets WHERE project=? AND id=?",
        params![ctx.project, id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    if !visible(ctx, &instance)? {
        return Err(Error::missing());
    }
    let s: Value = serde_json::from_str(&raw)?;
    if !(matches!(role, "fix" | "mentioned") && s["shelf_id"].is_null()
        || role == "review" && s["shelf_id"].is_string())
    {
        return Err(Error::invalid("Недопустимая роль изменения."));
    }
    let prior: Option<String> = ctx
        .db
        .query_row(
            "SELECT role FROM change_links WHERE project=? AND task=? AND change_id=?",
            params![ctx.project, task, id],
            |r| r.get(0),
        )
        .optional()?;
    if role == "fix" {
        ctx.db.execute(
            "UPDATE change_links SET role='mentioned' WHERE project=?1 AND task=?2 AND role='fix'
            AND change_id IN (SELECT id FROM changesets WHERE project=?1 AND instance=?3)",
            params![ctx.project, task, instance],
        )?;
    }
    ctx.db.execute(
        "INSERT INTO change_links(project,task,change_id,role) VALUES(?,?,?,?)
        ON CONFLICT(project,task,change_id) DO UPDATE SET role=excluded.role",
        params![ctx.project, task, id, role],
    )?;
    if prior.as_deref() != Some(role) && (role == "fix" || prior.as_deref() == Some("fix")) {
        ctx.db.execute(
            "UPDATE qa_cycles SET active=0 WHERE project=? AND task=?",
            params![ctx.project, task],
        )?;
    }
    ctx.db.execute(
        "UPDATE tasks SET revision=revision+1 WHERE project=? AND id=?",
        params![ctx.project, task],
    )?;
    ctx.audit(Some(task), json!({"role":role}))?;
    Ok(json!({"id":id,"role":role,"source":s}))
}

fn manual(ctx: &Request) -> Result<Value> {
    let v = ctx.input;
    let sha = text(v, "sha256")?.to_ascii_lowercase();
    let name = text(v, "name")?;
    let platform = text(v, "platform")?;
    if sha.len() != 64
        || !sha.bytes().all(|b| b.is_ascii_hexdigit())
        || name.contains(['/', '\\'])
        || name.len() > 256
        || platform.len() > 128
    {
        return Err(Error::invalid("Укажите имя пакета, платформу и SHA-256."));
    }
    let id = uid();
    let pkg = json!({"id":id,"origin":"manual","instance":"manual","project":ctx.project,"run_id":id,"platform":platform,
        "package":{"name":name,"size":v["size"],"sha256":sha},"quality":"manual","sources":[]});
    ctx.db.execute(
        "INSERT INTO packages(id,project,instance,data) VALUES(?,?,'manual',?)",
        params![id, ctx.project, pkg.to_string()],
    )?;
    ctx.audit(None, json!({"manual":true}))?;
    Ok(pkg)
}

pub(super) fn execute(ctx: &Request) -> Result<Value> {
    match ctx.op {
        "connection.list" => Ok(json!({"items":registry(ctx)?})),
        "connection.sync" => {
            ctx.db.execute(
                "INSERT OR REPLACE INTO refresh_requests VALUES(?,?)",
                params![ctx.project, ctx.actor.id],
            )?;
            ctx.audit(None, json!({"queued":true}))?;
            Ok(json!({"queued":true}))
        }
        "package.create" => manual(ctx),
        "change.list" => {
            let task = ctx.input["task_id"]
                .as_str()
                .map(|id| tasks::resolve(ctx, id))
                .transpose()?
                .unwrap_or_default();
            Ok(json!({"items":changes(ctx,&task,true)?}))
        }
        _ => {
            let task = tasks::resolve(ctx, text(ctx.input, "task_id")?)?;
            if ctx.op == "evidence.link" {
                link(ctx, &task)
            } else {
                view(ctx, &task)
            }
        }
    }
}
