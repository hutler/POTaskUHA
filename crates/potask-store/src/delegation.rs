//! An assignment has a lease, not ownership of the task. All mutations run
//! inside Store::call's immediate transaction, including approval + comment.
use super::*;
use chrono::DateTime;
use rusqlite::Row;
use std::collections::HashSet;

fn instant(seconds: i64) -> String {
    DateTime::from_timestamp(seconds, 0)
        .unwrap()
        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

fn bounded<'a>(v: &'a Value, k: &str, max: usize) -> Result<&'a str> {
    let s = text(v, k)?;
    if s.len() > max || s.contains('\0') {
        return Err(Error::invalid(&format!(
            "Поле {k} превышает лимит или содержит запрещённый символ."
        )));
    }
    Ok(s)
}

fn rows(
    ctx: &Request,
    sql: &str,
    values: impl rusqlite::Params,
    map: impl FnMut(&Row<'_>) -> rusqlite::Result<Value>,
) -> Result<Vec<Value>> {
    Ok(ctx
        .db
        .prepare(sql)?
        .query_map(values, map)?
        .collect::<rusqlite::Result<_>>()?)
}

fn active_task(ctx: &Request, key: &str) -> Result<String> {
    let id = tasks::resolve(ctx, key)?;
    if tasks::load(ctx, &id)?["archived"] == true {
        return Err(Error::missing());
    }
    Ok(id)
}

fn task_filter(ctx: &Request) -> Result<Option<String>> {
    ctx.input
        .get("task_id")
        .map(|_| active_task(ctx, text(ctx.input, "task_id")?))
        .transpose()
}

fn task(ctx: &Request) -> Result<String> {
    active_task(ctx, text(ctx.input, "task_id")?)
}

// No user-provided text is interpreted as an instruction. Hash the whole
// source and version so even edits outside the displayed excerpt invalidate it.
fn fact(task: &str, kind: &str, source: &str, revision: i64, content: &str) -> Value {
    let id = digest(&json!([task, kind, source, revision, content]).to_string());
    // Even escaped control characters must fit the minimum 1024-byte page.
    let excerpt: String = content.chars().take(64).collect();
    let user_text = matches!(
        kind,
        "title"
            | "description"
            | "version"
            | "discipline"
            | "block_reason"
            | "platform"
            | "steps"
            | "expected"
            | "actual"
            | "comment"
    );
    json!({"id":id,"kind":kind,"source_id":source,"source_revision":revision,
        "user_text":user_text,"text":excerpt,"excerpt":content.len()>excerpt.len()})
}

struct Snapshot {
    revision: i64,
    key: String,
    facts: Vec<Value>,
    missing: Value,
}
fn snapshot(ctx: &Request, id: &str) -> Result<Snapshot> {
    let (key, revision, status, fields): (String, i64, String, String) = ctx.db.query_row(
        "SELECT key,revision,status,fields FROM tasks WHERE project=? AND id=? AND archived=0",
        params![ctx.project, id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    )?;
    let fields: Value = serde_json::from_str(&fields)?;
    let mut facts = vec![fact(id, "status", id, revision, &status)];
    for k in [
        "title",
        "description",
        "priority",
        "start_date",
        "due_date",
        "version",
        "discipline",
        "block_reason",
        "platform",
        "steps",
        "expected",
        "actual",
    ] {
        if let Some(value) = fields[k].as_str().filter(|s| !s.is_empty()) {
            facts.push(fact(id, k, id, revision, value));
        }
    }
    let mut missing = json!(["build_evidence"]);
    if ctx.actor.allows("task.evidence") {
        let proof = evidence::view(ctx, id)?;
        missing = proof["missing"].clone();
        let qa = quality::get(ctx, id)?;
        let mut add = |kind: &str, data: &Value, description: String| -> Result<()> {
            let source = text(data, "id")?;
            let mut f = fact(id, kind, source, revision, &data.to_string());
            f["source"] = data.clone();
            f["user_text"] = json!(true);
            f["text"] = json!(description.chars().take(128).collect::<String>());
            f["excerpt"] = json!(description.chars().count() > 128);
            facts.push(f);
            Ok(())
        };
        let build = |b: &Value| {
            format!(
                "{} · {} · {} · {}",
                b["package"]["name"].as_str().unwrap_or_default(),
                b["run_id"].as_str().unwrap_or_default(),
                b["attempt_id"].as_str().unwrap_or_default(),
                b["package"]["sha256"].as_str().unwrap_or_default()
            )
        };
        if let Some(b) = qa.get("candidate") {
            add("verify_in", b, build(b))?;
            for report in reports::facts(ctx, id)? {
                add(
                    "ci_report",
                    &report,
                    format!("{} · {}", text(&report, "suite")?, text(&report, "result")?),
                )?;
            }
        }
        for incident in qa["incidents"].as_array().into_iter().flatten() {
            if let Some(b) = incident.get("observed").filter(|b| b.is_object()) {
                add("observed_in", b, build(b))?;
            } else {
                missing.as_array_mut().unwrap().push(json!("observed_in"))
            }
            let mut group = incident.clone();
            group.as_object_mut().unwrap().remove("observed");
            add("incident", &group, text(incident, "title")?.into())?;
        }
        for change in proof["changes"].as_array().into_iter().flatten() {
            let s = &change["source"];
            add(
                text(s, "kind")?,
                change,
                format!("{} · {}", text(change, "role")?, s),
            )?;
        }
        for b in proof["packages"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|b| b["quality"] == "confirmed")
        {
            add("package", b, build(b))?;
        }
    }
    if ctx.actor.allows("task.search") {
        facts.extend(rows(
            ctx,
            "SELECT id,key,revision FROM tasks WHERE project=? AND archived=0 AND id<>?
              AND json_extract(fields,'$.title')=? COLLATE NOCASE ORDER BY key LIMIT 5",
            params![ctx.project, id, fields["title"].as_str()],
            |r| {
                let key: String = r.get(1)?;
                Ok(fact(
                    id,
                    "duplicate_candidate",
                    &r.get::<_, String>(0)?,
                    r.get(2)?,
                    &key,
                ))
            },
        )?);
    }
    if let Some(gaps) = missing.as_array_mut() {
        gaps.dedup();
    }
    let links = rows(
        ctx,
        "SELECT l.id,t.key,t.status,t.revision,
        CASE WHEN l.target=? AND l.kind='blocks' THEN 'blocked_by'
             WHEN l.target=? AND l.kind='duplicate' THEN 'duplicated_by' ELSE l.kind END
        FROM links l CROSS JOIN tasks t ON t.project=l.project AND
        t.id=CASE WHEN l.source=? THEN l.target ELSE l.source END
        WHERE l.project=? AND (l.source=? OR l.target=?) AND t.archived=0 ORDER BY l.id",
        params![id, id, id, ctx.project, id, id],
        |r| {
            let (link, key, status, version, kind): (String, String, String, i64, String) =
                (r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?);
            Ok(fact(
                id,
                &kind,
                &link,
                version,
                &format!("{key} · {status}"),
            ))
        },
    )?;
    facts.extend(links);
    let comments = rows(
        ctx,
        "SELECT id,revision,body FROM comments WHERE project=? AND task=? ORDER BY created_at DESC,id",
        params![ctx.project, id],
        |r| {
            let (key, revision, body): (String, i64, String) = (r.get(0)?, r.get(1)?, r.get(2)?);
            Ok(fact(id, "comment", &key, revision, &body))
        },
    )?;
    facts.extend(comments);
    Ok(Snapshot {
        revision,
        key,
        facts,
        missing,
    })
}

fn context(ctx: &Request) -> Result<Value> {
    let id = task(ctx)?;
    let view = snapshot(ctx, &id)?;
    let limit = ctx
        .input
        .get("limit")
        .map_or(20, |v| v.as_u64().unwrap_or(0));
    let budget = ctx
        .input
        .get("budget")
        .map_or(32768, |v| v.as_u64().unwrap_or(0));
    if !(1..=20).contains(&limit) || !(1024..=32768).contains(&budget) {
        return Err(Error::invalid("Допустимы 1–20 фактов и 1024–32768 байт."));
    }
    let mut hash = Sha256::new();
    for f in &view.facts {
        hash.update(f["id"].as_str().unwrap().as_bytes());
    }
    let fingerprint = format!("{:x}", hash.finalize());
    let cursor = |offset: usize| {
        digest(
            &json!([
                ctx.actor.id,
                ctx.project,
                id,
                view.revision,
                fingerprint,
                offset
            ])
            .to_string(),
        )
    };
    let offset = if let Some(token) = ctx.input["cursor"].as_str() {
        (1..view.facts.len())
            .find(|&n| cursor(n) == token)
            .ok_or_else(|| {
                Error::new(
                    "cursor_expired",
                    "Контекст изменился. Запросите первую страницу.",
                )
            })?
    } else {
        0
    };
    let mut response = json!({"task_id":id,"key":view.key,"revision":view.revision,"facts":[],"missing":view.missing,"truncated":false,"next_cursor":null});
    let mut page = Vec::new();
    for f in view.facts.iter().skip(offset).take(limit as usize) {
        page.push(f.clone());
        let end = offset + page.len();
        let more = end < view.facts.len();
        let mut candidate = response.clone();
        candidate["facts"] = json!(page);
        candidate["truncated"] = json!(more);
        candidate["next_cursor"] = json!(more.then(|| cursor(end)));
        if candidate.to_string().len() > budget as usize {
            if page.len() == 1 {
                let compact = &mut candidate["facts"][0];
                compact.as_object_mut().unwrap().remove("source");
                compact["text"] = json!("");
                compact["excerpt"] = json!(true);
                if candidate.to_string().len() <= budget as usize {
                    response = candidate;
                }
            }
            break;
        }
        response = candidate;
    }
    Ok(response)
}

const AGENTS:&str="SELECT u.id,u.username,u.owner_id,s.expires,s.scopes
    FROM users u JOIN sessions s ON s.user_id=u.id JOIN members m ON m.project=s.project AND m.user_id=u.owner_id
    WHERE s.project=? AND s.expires>? AND m.role!='viewer'";

fn agents(ctx: &Request) -> Result<Value> {
    if ctx.actor.owner.is_some() {
        return Err(Error::forbidden());
    }
    let items = rows(
        ctx,
        &format!("{AGENTS} ORDER BY u.username,u.id"),
        params![ctx.project, now()],
        |r| {
            let scopes: Vec<String> =
                serde_json::from_str(&r.get::<_, String>(4)?).unwrap_or_default();
            Ok(
                json!({"id":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?,"owner_id":r.get::<_,String>(2)?,"expires_at":instant(r.get(3)?),"scopes":scopes}),
            )
        },
    )?;
    Ok(json!({"items":items}))
}
fn can_work(ctx: &Request, id: &str, scope: &str) -> Result<bool> {
    let scopes: Option<String> = ctx
        .db
        .query_row(
            &format!("{AGENTS} AND u.id=?"),
            params![ctx.project, now(), id],
            |r| r.get(4),
        )
        .optional()?;
    Ok(scopes
        .and_then(|s| serde_json::from_str::<Vec<String>>(&s).ok())
        .is_some_and(|s| s.iter().any(|k| k == scope)))
}

const ASSIGNMENTS: &str =
    "SELECT a.id,a.task,t.key,a.created_by,h.username,a.goal,a.designated,a.agent,w.username,
        a.created_at,a.deadline,a.lease_until,a.generation,a.status,a.result,a.reason,w.owner_id
     FROM assignments a JOIN tasks t ON a.project=t.project AND a.task=t.id
     JOIN users h ON h.id=a.created_by LEFT JOIN users w ON w.id=coalesce(a.agent,a.designated)
     WHERE a.project=? AND t.archived=0";
fn assignment_row(r: &Row<'_>) -> rusqlite::Result<Value> {
    let deadline: i64 = r.get(10)?;
    let lease: Option<i64> = r.get(11)?;
    let mut status: String = r.get(13)?;
    let now = now();
    if matches!(status.as_str(), "queued" | "running") {
        if deadline <= now {
            status = "expired".to_owned()
        } else if status == "running" && lease.is_none_or(|x| x <= now) {
            status = "queued".to_owned()
        }
    }
    let designated: Option<String> = r.get(6)?;
    let agent: Option<String> = if status == "queued" { None } else { r.get(7)? };
    let assigned = agent.is_some() || designated.is_some();
    Ok(json!({
        "id":r.get::<_,String>(0)?,"task_id":r.get::<_,String>(1)?,"task_key":r.get::<_,String>(2)?,
        "created_by":r.get::<_,String>(3)?,"creator":r.get::<_,String>(4)?,"goal":r.get::<_,String>(5)?,
        "designated":designated,"agent_id":agent.or(designated),
        "agent_name":if assigned{r.get::<_,Option<String>>(8)?}else{None},
        "created_at":r.get::<_,String>(9)?,"deadline":instant(deadline),
        "lease_until":lease.filter(|_|status=="running").map(instant),
        "generation":r.get::<_,i64>(12)?,"status":status,
        "result":r.get::<_,Option<String>>(14)?,"reason":r.get::<_,Option<String>>(15)?,
        "owner_id":if assigned{r.get::<_,Option<String>>(16)?}else{None},
        "allowed_actions":["proposal.create"],"result_type":"report"
    }))
}
fn assignment(ctx: &Request, id: &str) -> Result<Value> {
    Ok(ctx.db.query_row(
        &format!("{ASSIGNMENTS} AND a.id=?"),
        params![ctx.project, id],
        assignment_row,
    )?)
}
fn assignments(ctx: &Request) -> Result<Value> {
    let filter = task_filter(ctx)?;
    let agent = ctx.actor.owner.as_ref().map(|_| &ctx.actor.id);
    let items=rows(ctx,&format!("{ASSIGNMENTS} AND (? IS NULL OR a.task=?)
        AND (? IS NULL OR a.agent=? OR (a.designated IS NULL AND (a.status='queued' OR (a.status='running' AND a.lease_until<=?))) OR a.designated=?)
        ORDER BY a.created_at DESC,a.id"),params![ctx.project,filter,filter,agent,agent,now(),agent],assignment_row)?;
    Ok(json!({"items":items}))
}
fn lease_lost() -> Error {
    Error::new(
        "lease_lost",
        "Аренда недоступна или её поколение изменилось.",
    )
}
fn inactive() -> Error {
    Error::new(
        "agent_inactive",
        "Агент не имеет действующего допуска к этой операции.",
    )
}
fn human(ctx: &Request) -> Result<()> {
    if ctx.actor.owner.is_some() || ctx.actor.role == "viewer" {
        return Err(Error::forbidden());
    }
    Ok(())
}
fn worker(ctx: &Request) -> Result<()> {
    if ctx.actor.owner.is_none() {
        return Err(Error::forbidden());
    }
    Ok(())
}
fn create_assignment(ctx: &Request) -> Result<Value> {
    human(ctx)?;
    let id = uid();
    let task = task(ctx)?;
    let goal = bounded(ctx.input, "goal", 4096)?;
    let designated = ctx.input["agent_id"].as_str();
    if let Some(agent) = designated
        && !can_work(ctx, agent, "assignment.claim")?
    {
        return Err(inactive());
    }
    let now = now();
    let deadline = match ctx.input.get("deadline") {
        None => now + 86400,
        Some(v) => v
            .as_str()
            .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
            .map(|time| time.timestamp())
            .filter(|d| *d > now)
            .ok_or_else(|| Error::invalid("Укажите будущий срок в RFC 3339."))?,
    };
    ctx.db.execute("INSERT INTO assignments(id,project,task,created_by,goal,designated,created_at,deadline,status) VALUES(?,?,?,?,?,?,?,?,'queued')",
        params![id,ctx.project,task,ctx.actor.id,goal,designated,timestamp(),deadline])?;
    ctx.audit(Some(&task),json!({"assignment_id":id,"goal":goal,"designated":designated,"deadline":instant(deadline)}))?;
    assignment(ctx, &id)
}

fn advance(ctx: &Request) -> Result<Value> {
    let v = ctx.input;
    let id = text(v, "assignment_id")?;
    let job = assignment(ctx, id)?;
    let task = text(&job, "task_id")?;
    let agent = &ctx.actor.id;
    let now = now();
    let current = job["status"].as_str().unwrap_or_default();
    let mut details =
        json!({"assignment_id":id,"agent_id":job["agent_id"],"generation":job["generation"]});
    if ctx.op == "assignment.cancel" {
        human(ctx)?;
        if job["created_by"] != *agent && !matches!(ctx.actor.role.as_str(), "owner" | "planner") {
            return Err(Error::forbidden());
        }
        if !matches!(current, "queued" | "running") {
            return Err(Error::new("assignment_closed", "Поручение уже завершено."));
        }
        let reason = v
            .get("reason")
            .map(|_| bounded(v, "reason", 2048))
            .transpose()?;
        ctx.db.execute(
            "UPDATE assignments SET status='cancelled',reason=?,lease_until=NULL WHERE id=?",
            params![reason, id],
        )?;
        details["reason"] = json!(reason);
    } else {
        worker(ctx)?;
        let (until, lease): (i64, Option<i64>) = ctx.db.query_row(
            "SELECT MIN(a.deadline,?+300,s.expires),a.lease_until
             FROM assignments a JOIN sessions s ON s.user_id=? AND s.project=a.project
             WHERE a.id=? AND a.project=?",
            params![now, agent, id, ctx.project],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        if until <= now {
            return Err(lease_lost());
        }
        if ctx.op == "assignment.claim" {
            if job["designated"].as_str().is_some_and(|s| s != agent) {
                return Err(Error::forbidden());
            }
            if current != "queued" {
                return Err(lease_lost());
            }
            ctx.db.execute("UPDATE assignments SET agent=?,status='running',generation=generation+1,lease_until=? WHERE id=?",params![agent,until,id])?;
            details["agent_id"] = json!(agent);
            details["generation"] = json!(job["generation"].as_i64().unwrap_or(0) + 1);
        } else {
            if current != "running"
                || lease.is_none_or(|t| t <= now)
                || job["agent_id"] != *agent
                || job["generation"] != v["generation"]
            {
                return Err(lease_lost());
            }
            if ctx.op == "assignment.submit" {
                let result = bounded(v, "result", 16384)?;
                ctx.db.execute("UPDATE assignments SET status='submitted',result=?,lease_until=NULL WHERE id=?",params![result,id])?;
                details["result"] = json!(result);
            } else {
                ctx.db.execute(
                    "UPDATE assignments SET lease_until=? WHERE id=?",
                    params![until, id],
                )?;
            }
        }
    }
    ctx.audit(Some(task), details)?;
    assignment(ctx, id)
}

fn strings(v: &Value, max: usize) -> Result<Vec<&str>> {
    v.as_array()
        .filter(|a| a.len() <= 20)
        .ok_or_else(|| Error::invalid("Допускается до 20 элементов."))?
        .iter()
        .map(|s| {
            s.as_str()
                .filter(|s| !s.trim().is_empty() && s.len() <= max)
                .ok_or_else(|| Error::invalid("Некорректная строка в списке."))
        })
        .collect()
}
fn stale() -> Error {
    Error::new(
        "stale_evidence",
        "Проверьте доступность и актуальность фактов.",
    )
}
fn evidence(view: &Snapshot, requested: &Value) -> Result<Vec<Value>> {
    let ids = strings(requested, 64)?;
    if ids.is_empty() || ids.iter().collect::<HashSet<_>>().len() != ids.len() {
        return Err(stale());
    }
    ids.iter()
        .map(|id| {
            view.facts
                .iter()
                .find(|f| f["id"] == **id)
                .cloned()
                .ok_or_else(stale)
        })
        .collect()
}

const PROPOSALS:&str="SELECT p.id,p.task,p.assignment,p.agent,u.username,p.expected_revision,p.evidence,p.hypothesis,p.gaps,p.body,p.created_at,p.decision,p.decided_by,p.decided_at,p.reason,p.comment,t.revision,u.owner_id,p.superseded
    FROM proposals p JOIN users u ON u.id=p.agent JOIN tasks t ON t.project=p.project AND t.id=p.task
    WHERE p.project=? AND t.archived=0";

fn proposal_row(r: &Row<'_>) -> rusqlite::Result<Value> {
    let expected: i64 = r.get(5)?;
    let status = match r.get::<_, Option<String>>(11)?.as_deref() {
        Some("accept") => "accepted",
        Some("reject") => "rejected",
        _ if expected != r.get::<_, i64>(16)? || r.get::<_, bool>(18)? => "stale",
        _ => "pending",
    };
    let parse = |index: usize| -> rusqlite::Result<Value> {
        serde_json::from_str(&r.get::<_, String>(index)?).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(
                index,
                rusqlite::types::Type::Text,
                Box::new(e),
            )
        })
    };
    Ok(json!({
        "id":r.get::<_,String>(0)?,"task_id":r.get::<_,String>(1)?,"assignment_id":r.get::<_,String>(2)?,
        "agent_id":r.get::<_,String>(3)?,"agent_name":r.get::<_,String>(4)?,"expected_revision":expected,
        "evidence_ids":parse(6)?,"hypothesis":r.get::<_,String>(7)?,"missing":parse(8)?,
        "action":{"kind":"comment.add","text":r.get::<_,String>(9)?},"created_at":r.get::<_,String>(10)?,
        "status":status,"decided_by":r.get::<_,Option<String>>(12)?,"decided_at":r.get::<_,Option<String>>(13)?,
        "reason":r.get::<_,Option<String>>(14)?,"comment_id":r.get::<_,Option<String>>(15)?,
        "owner_id":r.get::<_,String>(17)?
    }))
}

pub(super) fn replay(ctx: &Request, mut saved: Value) -> Result<Value> {
    // An idempotency receipt must not recover external facts after ACL changes.
    if saved.get("facts").is_some() {
        let view = snapshot(ctx, text(&saved, "task_id")?)?;
        saved["facts"] = json!(evidence(&view, &saved["evidence_ids"]).unwrap_or_default());
    }
    Ok(saved)
}

fn decorate(ctx: &Request, mut item: Value) -> Result<Value> {
    let task = text(&item, "task_id")?;
    let has_access = ctx.actor.owner.is_none() || ctx.actor.allows("task.context");
    let available = if has_access {
        evidence(&snapshot(ctx, task)?, &item["evidence_ids"]).ok()
    } else {
        None
    };
    if item["status"] == "pending"
        && ((has_access && available.is_none())
            || !can_work(ctx, text(&item, "agent_id")?, "proposal.create")?)
    {
        item["status"] = json!("stale");
    }
    item["facts"] = json!(available.unwrap_or_default());
    Ok(item)
}
fn proposal(ctx: &Request, id: &str) -> Result<Value> {
    let item = ctx.db.query_row(
        &format!("{PROPOSALS} AND p.id=?"),
        params![ctx.project, id],
        proposal_row,
    )?;
    decorate(ctx, item)
}
fn proposals(ctx: &Request) -> Result<Value> {
    let filter = task_filter(ctx)?;
    let agent = ctx.actor.owner.as_ref().map(|_| &ctx.actor.id);
    let list = rows(
        ctx,
        &format!(
            "{PROPOSALS} AND (? IS NULL OR p.task=?) AND (? IS NULL OR p.agent=?) ORDER BY p.created_at DESC,p.id"
        ),
        params![ctx.project, filter, filter, agent, agent],
        proposal_row,
    )?;
    let items = list
        .into_iter()
        .map(|p| decorate(ctx, p))
        .collect::<Result<Vec<_>>>()?;
    Ok(json!({"items":items}))
}
fn propose(ctx: &Request) -> Result<Value> {
    worker(ctx)?;
    if !ctx.actor.allows("task.context") {
        return Err(Error::forbidden());
    }
    let v = ctx.input;
    let task = task(ctx)?;
    let aid = text(v, "assignment_id")?;
    let job = assignment(ctx, aid)?;
    if job["agent_id"] != ctx.actor.id || job["task_id"] != task || job["status"] != "submitted" {
        return Err(Error::forbidden());
    }
    let view = snapshot(ctx, &task)?;
    revision(v, view.revision)?;
    evidence(&view, &v["evidence_ids"])?;
    let hypothesis = bounded(v, "hypothesis", 4096)?;
    let gaps = v.get("missing").cloned().unwrap_or_else(|| json!([]));
    strings(&gaps, 512)?;
    let action = &v["action"];
    if action["kind"] != "comment.add" || action.as_object().is_none_or(|o| o.len() != 2) {
        return Err(Error::invalid("Допустимо только предложение комментария."));
    }
    let body = bounded(action, "text", 16000)?;
    // A linked task or a referenced comment can change without incrementing
    // this task's revision. Keep the stale proposal for history and permit
    // recalculation, but never replace a pending, still-valid proposal.
    let previous: Option<(String, String)> = ctx
        .db
        .query_row(
            "SELECT id,evidence FROM proposals WHERE assignment=? AND expected_revision=?
         AND decision IS NULL AND superseded=0",
            params![aid, view.revision],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    if let Some((old, ids)) = previous {
        if evidence(&view, &serde_json::from_str(&ids)?).is_ok() {
            return Err(Error::new(
                "proposal_pending",
                "По этому поручению уже ожидается решение.",
            ));
        }
        ctx.db
            .execute("UPDATE proposals SET superseded=1 WHERE id=?", [old])?;
    }
    let id = uid();
    ctx.db.execute("INSERT INTO proposals(id,project,task,assignment,agent,created_at,expected_revision,evidence,hypothesis,gaps,body)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)",params![id,ctx.project,task,aid,ctx.actor.id,timestamp(),view.revision,v["evidence_ids"].to_string(),hypothesis,gaps.to_string(),body])?;
    ctx.audit(Some(&task),json!({"proposal_id":id,"assignment_id":aid,"expected_revision":view.revision,"agent_id":ctx.actor.id,"owner_id":ctx.actor.owner}))?;
    proposal(ctx, &id)
}

fn decide(ctx: &Request) -> Result<Value> {
    human(ctx)?;
    let v = ctx.input;
    let id = text(v, "proposal_id")?;
    let item = proposal(ctx, id)?;
    let task = text(&item, "task_id")?;
    let decision = text(v, "decision")?;
    let reason = v
        .get("reason")
        .map(|_| bounded(v, "reason", 2048))
        .transpose()?;
    match decision {
        "accept" => {}
        "reject" if reason.is_some() => {}
        _ => {
            return Err(Error::invalid(
                "Укажите accept или reject с причиной отклонения.",
            ));
        }
    }
    let target = if decision == "accept" {
        "accepted"
    } else {
        "rejected"
    };
    if item["status"] == target
        && item["reason"] == json!(reason)
        && item["decided_by"] == ctx.actor.id
    {
        return Ok(item);
    }
    if item["decided_by"].is_string() {
        return Err(Error::new("proposal_closed", "Решение уже принято."));
    }
    let agent = text(&item, "agent_id")?;
    if agent == ctx.actor.id {
        return Err(Error::forbidden());
    }
    let mut comment = Value::Null;
    if decision == "accept" {
        if !ctx.actor.allows("comment.add") {
            return Err(Error::forbidden());
        }
        let view = snapshot(ctx, task)?;
        revision(&item, view.revision)?;
        evidence(&view, &item["evidence_ids"])?;
        if !can_work(ctx, agent, "proposal.create")? {
            return Err(inactive());
        }
        if item["status"] != "pending" {
            return Err(stale());
        }
        let body = format!(
            "{} · ИИ\n{}",
            text(&item, "agent_name")?,
            text(&item["action"], "text")?
        );
        let input = json!({"task_id":task,"body":body,"request_id":v["request_id"]});
        let request = Request {
            op: "comment.add",
            input: &input,
            actor: ctx.actor.clone(),
            ..*ctx
        };
        comment = tasks::execute(&request)?["id"].clone();
    }
    ctx.db.execute("UPDATE proposals SET decision=?,decided_by=?,decided_at=?,reason=?,comment=? WHERE id=? AND project=?",
        params![decision,ctx.actor.id,timestamp(),reason,comment.as_str(),id,ctx.project])?;
    ctx.audit(Some(task),json!({"proposal_id":id,"assignment_id":item["assignment_id"],"agent_id":agent,"owner_id":item["owner_id"],"decision":decision,"reason":reason,"comment_id":comment}))?;
    proposal(ctx, id)
}

pub(super) fn execute(ctx: &Request) -> Result<Value> {
    match ctx.op {
        "agent.list" => agents(ctx),
        "task.context" => context(ctx),
        "assignment.list" => assignments(ctx),
        "assignment.create" => create_assignment(ctx),
        "assignment.claim" | "assignment.renew" | "assignment.submit" | "assignment.cancel" => {
            advance(ctx)
        }
        "proposal.list" => proposals(ctx),
        "proposal.create" => propose(ctx),
        "proposal.decide" => decide(ctx),
        _ => Err(Error::missing()),
    }
}
