use super::*;

// A token may read the projected event, never the underlying task or package.
// Recheck the source ACL on delivery, proposal, review and receipt replay.
fn visible(ctx: &Request, candidate: &str, role: &str) -> Result<bool> {
    Ok(ctx.db.query_row("SELECT EXISTS(SELECT 1 FROM packages p
        WHERE p.project=?1 AND p.id=?2 AND p.instance!='manual'
        AND NOT EXISTS(SELECT 1 FROM (
            SELECT p.instance AS alias UNION SELECT json_extract(value,'$.instance') FROM json_each(p.data,'$.sources')
        ) src WHERE NOT EXISTS(SELECT 1 FROM connections c,json_each(c.roles) r
            WHERE c.project=p.project AND c.instance=src.alias AND c.active AND r.value=?3)))",
        params![ctx.project,candidate,role],|r|r.get(0))?)
}

// The active QA cycle is the event identity. A receipt replay does not run
// this hook. The unique cycle is the durable second line of defence.
pub(crate) fn linked(ctx: &Request, task: &str, package: &Value) -> Result<()> {
    if package["quality"] != "confirmed" || package["origin"] != "smelter" {
        return Ok(());
    }
    let (db, p) = (ctx.db, ctx.project);
    let candidate = text(package, "id")?;
    let mut statement = db.prepare(
        "SELECT x.id,x.revision,x.current_hash,p.package
        FROM extensions x JOIN extension_packages p ON p.extension=x.id AND p.hash=x.current_hash
        WHERE x.project=? AND x.enabled ORDER BY x.id",
    )?;
    let installs = statement
        .query_map([p], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if installs.is_empty() || !visible(ctx, candidate, "owner")? {
        return Ok(());
    }
    let t = tasks::load(ctx, task)?;
    let (at, event) = (timestamp(), uid());
    let seq:Option<i64>=db.query_row("INSERT INTO build_events(id,project,task,cycle,revision,candidate,at)
        SELECT ?1,?2,?3,id,?4,?5,?6 FROM qa_cycles WHERE project=?2 AND task=?3 AND active AND candidate=?5
        ON CONFLICT(cycle) DO NOTHING RETURNING sequence",params![event,p,task,t["revision"].as_i64(),candidate,at],|r|r.get(0)).optional()?;
    let Some(seq) = seq else { return Ok(()) };
    let projection = json!({"schema_version":1,"kind":"build.linked","sequence":seq,"event_id":event,"project_id":p,
        "task_id":task,"task_key":t["key"],"task_type":t["type"],"revision":t["revision"],"occurred_at":at,
        "candidate_id":candidate,"platform":package["platform"],"provenance":package["quality"],
        "sha256":package["package"]["sha256"],"attempt_id":package["attempt_id"]});
    for (id, generation, hash, raw) in installs {
        let rule: Value = serde_json::from_str(&raw)?;
        let mut payload = projection.clone();
        if rule["manifest"]["when"].get("priority").is_some() {
            payload["priority"] = t["priority"].clone()
        }
        // A runtime expansion over budget skips only that extension. It must
        // never prevent the user from starting QA.
        let Ok(Some(body)) = rule::evaluate(&rule, p, &payload) else {
            continue;
        };
        db.execute(
            "INSERT INTO extension_deliveries VALUES(?,?,?,?,?)",
            params![id, generation, hash, seq, payload.to_string()],
        )?;
        if rule["manifest"]["mode"] == "rule" {
            insert(ctx, &id, &hash, seq, &body)?;
        }
    }
    Ok(())
}
fn insert(ctx: &Request, id: &str, hash: &str, seq: i64, body: &str) -> Result<String> {
    ctx.db.execute(
        "INSERT INTO suggestions(id,extension,hash,sequence,body,created_at)
        VALUES(?,?,?,?,?,?) ON CONFLICT(extension,hash,sequence) DO NOTHING",
        params![uid(), id, hash, seq, body, timestamp()],
    )?;
    let (sid, prior): (String, String) = ctx.db.query_row(
        "SELECT id,body FROM suggestions WHERE extension=? AND hash=? AND sequence=?",
        params![id, hash, seq],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    if prior != body {
        return Err(Error::new(
            "proposal_conflict",
            "Предложение по этому событию уже существует.",
        ));
    }
    Ok(sid)
}
fn binding(ctx: &Request) -> Result<(String, String, i64)> {
    Ok(ctx.db.query_row("SELECT x.id,x.current_hash,x.revision FROM extensions x JOIN adapter_keys k ON k.extension=x.id
        WHERE x.project=? AND k.agent=? AND x.enabled AND k.generation=x.revision",params![ctx.project,ctx.actor.id],
        |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?)
}
pub(super) fn delivery_page(ctx: &Request) -> Result<Value> {
    let (id, hash, generation) = binding(ctx)?;
    let mut since = ctx.input["since"].as_i64().unwrap_or_default();
    let mut stmt=ctx.db.prepare("SELECT d.sequence,d.payload,e.candidate FROM extension_deliveries d
          JOIN build_events e ON e.sequence=d.sequence JOIN tasks t ON t.id=e.task AND t.project=e.project
          JOIN qa_cycles c ON e.cycle=c.id WHERE e.project=? AND d.extension=? AND d.hash=? AND d.generation=?
          AND d.sequence>? AND c.active AND NOT t.archived AND t.revision=e.revision ORDER BY d.sequence LIMIT 100")?;
    let mut items = Vec::new();
    let mut rows = stmt.query(params![ctx.project, id, hash, generation, since])?;
    while let Some(row) = rows.next()? {
        since = row.get(0)?;
        if visible(ctx, &row.get::<_, String>(2)?, &ctx.actor.role)? {
            items.push(serde_json::from_str::<Value>(&row.get::<_, String>(1)?)?);
        }
    }
    Ok(json!({"items":items,"next_since":since,"package_sha256":hash}))
}
pub(super) fn propose(ctx: &Request) -> Result<Value> {
    let (id, hash, generation) = binding(ctx)?;
    text(ctx.input, "text")?;
    let body = ctx.input["text"].as_str().ok_or_else(Error::internal)?;
    if body.len() > 16384 || body.contains('\0') {
        return Err(Error::invalid(
            "Предложение превышает лимит или содержит запрещённый символ.",
        ));
    }
    let event = text(ctx.input, "event_id")?;
    let (seq,candidate,task):(i64,String,String)=ctx.db.query_row(
        "SELECT e.sequence,e.candidate,e.task FROM build_events e JOIN extension_deliveries d ON d.sequence=e.sequence
         JOIN qa_cycles c ON c.id=e.cycle JOIN tasks t ON t.id=e.task AND t.project=e.project
         WHERE e.project=? AND e.id=? AND d.extension=? AND d.hash=? AND d.generation=?
         AND c.active AND e.revision=t.revision AND NOT t.archived",
        params![ctx.project,event,id,hash,generation],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
    if !visible(ctx, &candidate, &ctx.actor.role)? {
        return Err(Error::missing());
    }
    let previous = ctx.db.total_changes();
    let sid = insert(ctx, &id, &hash, seq, body)?;
    if ctx.db.total_changes() > previous {
        ctx.audit(Some(&task), json!({"proposed":true}))?;
    }
    Ok(json!({"id":sid,"status":"submitted"}))
}
fn suggestion(ctx: &Request, id: &str) -> Result<Value> {
    let item=ctx.db.query_row("SELECT x.name,p.version,json_extract(p.package,'$.manifest.mode'),s.body,
            CASE WHEN s.decision='accept' THEN 'accepted' WHEN s.decision='reject' THEN 'rejected'
            WHEN NOT x.enabled OR x.revision<>d.generation OR e.revision<>t.revision OR t.archived OR NOT c.active THEN 'stale'
            ELSE 'pending' END,e.id,e.candidate,json_extract(d.payload,'$.sha256'),e.revision,s.created_at,e.task,s.extension
        FROM suggestions s JOIN extension_packages p ON s.extension=p.extension AND s.hash=p.hash
        JOIN extensions x ON x.id=p.extension JOIN extension_deliveries d ON d.extension=x.id AND d.sequence=s.sequence AND d.hash=p.hash
        JOIN build_events e ON e.sequence=d.sequence JOIN qa_cycles c ON c.id=e.cycle
        JOIN tasks t ON t.id=e.task AND t.project=e.project WHERE e.project=? AND s.id=?",params![ctx.project,id],
        |r|Ok(json!({"id":id,"extension":r.get::<_,String>(0)?,"version":r.get::<_,String>(1)?,"mode":r.get::<_,String>(2)?,
            "text":r.get::<_,String>(3)?,"status":r.get::<_,String>(4)?,"event_id":r.get::<_,String>(5)?,
            "candidate_id":r.get::<_,String>(6)?,"sha256":r.get::<_,String>(7)?,"revision":r.get::<_,i64>(8)?,
            "created_at":r.get::<_,String>(9)?,"task_id":r.get::<_,String>(10)?,"extension_id":r.get::<_,String>(11)?})))?;
    if !visible(ctx, text(&item, "candidate_id")?, &ctx.actor.role)? {
        return Err(Error::missing());
    }
    Ok(item)
}
pub(crate) fn authorize_replay(ctx: &Request, saved: &Value) -> Result<()> {
    let item = suggestion(ctx, text(saved, "id")?)?;
    if ctx.op == "delivery.propose" && item["extension_id"] != binding(ctx)?.0 {
        return Err(Error::missing());
    }
    Ok(())
}
pub(super) fn suggestions(ctx: &Request) -> Result<Value> {
    let task = tasks::resolve(ctx, text(ctx.input, "task_id")?)?;
    let ids = ctx
        .db
        .prepare(
            "SELECT s.id FROM build_events e JOIN suggestions s ON e.sequence=s.sequence
        WHERE e.project=? AND e.task=? ORDER BY s.created_at DESC,s.id",
        )?
        .query_map(params![ctx.project, task], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut items = Vec::new();
    for id in ids {
        match suggestion(ctx, &id) {
            Ok(item) => items.push(item),
            Err(e) if e.code == "not_found" => {}
            Err(e) => return Err(e),
        }
    }
    Ok(json!({"items":items}))
}
pub(super) fn decide(ctx: &Request) -> Result<Value> {
    let v = ctx.input;
    let id = text(v, "suggestion_id")?;
    let item = suggestion(ctx, id)?;
    let task = text(&item, "task_id")?;
    let current = tasks::load(ctx, task)?;
    revision(v, current["revision"].as_i64().ok_or_else(Error::internal)?)?;
    if item["status"] != "pending" {
        return Err(changed());
    }
    let decision = text(v, "decision")?;
    let comment = match decision {
        "accept" => {
            let input = json!({"task_id":task,"body":item["text"],"request_id":v["request_id"]});
            let child = Request {
                input: &input,
                actor: ctx.actor.clone(),
                op: "comment.add",
                ..*ctx
            };
            Some(text(&tasks::execute(&child)?, "id")?.to_owned())
        }
        "reject" => None,
        _ => return Err(Error::invalid("Укажите accept или reject.")),
    };
    ctx.db.execute(
        "UPDATE suggestions SET decision=?,decided_by=?,decided_at=?,comment=? WHERE id=?",
        params![decision, ctx.actor.id, timestamp(), comment, id],
    )?;
    ctx.audit(Some(task), json!({"decision":decision}))?;
    suggestion(ctx, id)
}
