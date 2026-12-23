//! Shnir and QA. All writes, including the task transition and audit entries,
//! share Store::call's immediate transaction. External text never drives actions.
use super::*;
use chrono::{DateTime, SecondsFormat};

fn field<'a>(item: &'a Value, k: &str, max: usize) -> Result<&'a str> {
    let s = text(item, k)?;
    if s.len() > max || s.contains('\0') {
        return Err(Error::invalid(&format!(
            "Проверьте поле {k}, максимум {max} байт."
        )));
    }
    Ok(s)
}
fn optional<'a>(item: &'a Value, k: &str, max: usize) -> Result<Option<&'a str>> {
    if item[k].is_null() {
        Ok(None)
    } else {
        Ok(Some(field(item, k, max)?))
    }
}

fn read_package(ctx: &Request, id: &str) -> Result<Value> {
    let encoded: String = ctx.db.query_row(
        "SELECT data FROM packages WHERE project=? AND id=?",
        params![ctx.project, id],
        |r| r.get(0),
    )?;
    let mut package: Value = serde_json::from_str(&encoded)?;
    package["id"] = json!(id);
    // This is a reconciliation check, not a projection for the current
    // viewer. Each declared source must have its own exact local record.
    let sources = package["sources"].as_array();
    if sources.is_none_or(|s| s.is_empty()) || !package["attempt_id"].is_string() {
        package["quality"] = json!("missing");
        return Ok(package);
    }
    for source in sources.into_iter().flatten() {
        let found: bool = ctx.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM changesets WHERE project=? AND instance=? AND source=?)",
            params![ctx.project, source["instance"].as_str(), source.to_string()],
            |r| r.get(0),
        )?;
        if !found {
            package["quality"] = json!("missing");
            break;
        }
    }
    Ok(package)
}

fn utc(value: &str) -> Result<String> {
    DateTime::parse_from_rfc3339(value)
        .map(|t| {
            t.with_timezone(&Utc)
                .to_rfc3339_opts(SecondsFormat::Nanos, true)
        })
        .map_err(|_| Error::invalid("Для события требуется время в RFC 3339."))
}

// Delivery time is not build order. Comparison is valid only on the same
// verified line and platform. A channel alias cannot prove this relationship.
fn classify(
    observed: Option<&Value>,
    tested: &Value,
    occurred: &str,
    closed: &str,
) -> Result<&'static str> {
    let Some(package) = observed else {
        return Ok("review");
    };
    if package["origin"] != "smelter"
        || tested["origin"] != "smelter"
        || package["quality"] != "confirmed"
    {
        return Ok("review");
    }
    if occurred <= utc(closed)?.as_str() {
        return Ok("late");
    }
    if package["id"].is_string() && package["id"] == tested["id"] {
        return Ok(if same_package(package, tested) {
            "reopen"
        } else {
            "review"
        });
    }
    if ["instance", "project", "lineage", "platform"]
        .into_iter()
        .any(|k| package[k].as_str().is_none_or(|s| s.trim().is_empty()) || package[k] != tested[k])
    {
        return Ok("review");
    }
    Ok(
        match (package["sequence"].as_u64(), tested["sequence"].as_u64()) {
            (Some(a), Some(b)) if a < b => "late",
            (Some(a), Some(b)) if a > b => "reopen",
            _ => "review",
        },
    )
}

// A replay of unchanged Shnir data may arrive after Smelter or an underlying
// source has caught up. Enrich the original report, against its original
// cycle only. An old report cannot migrate to a later QA cycle.
fn reconcile_report(ctx: &Request, incident: &str, event: &str, item: &Value) -> Result<()> {
    let Some(package_id) = optional(item, "package_id", 256)? else {
        return Ok(());
    };
    let row: Option<(String, Option<String>, Option<String>)> = ctx
        .db
        .query_row(
            "SELECT e.occurred_at,c.snapshot,v.created_at FROM incident_events e
         LEFT JOIN qa_cycles c ON e.cycle=c.id LEFT JOIN qa_verdicts v ON v.cycle=c.id
         WHERE e.project=? AND e.incident=? AND e.event_id=? AND
         (e.observed IS NULL OR (e.observed=? AND e.classification='review'))",
            params![ctx.project, incident, event, package_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let Some((at, snapshot, close)) = row else {
        return Ok(());
    };
    let package = read_package(ctx, package_id)?;
    let kind = if let (Some(s), Some(t)) = (snapshot, close) {
        classify(Some(&package), &serde_json::from_str(&s)?, &at, &t)?
    } else {
        "observed"
    };
    let changed=ctx.db.execute("UPDATE incident_events SET observed=?1,classification=?2
        WHERE project=?3 AND incident=?4 AND event_id=?5 AND (observed IS NULL OR classification!=?2)",
        params![package_id,kind,ctx.project,incident,event])?;
    if changed == 1 {
        ctx.db.execute(
            "UPDATE incident_groups SET revision=revision+1 WHERE project=? AND id=?",
            params![ctx.project, incident],
        )?;
    }
    Ok(())
}

pub(super) fn ingest(ctx: &Request, item: &Value) -> Result<Value> {
    let (db, p) = (ctx.db, ctx.project);
    let instance = field(item, "instance", 256)?;
    let external = field(item, "project", 256)?;
    let event = field(item, "event_id", 256)?;
    // The adapter hashes the allow-listed event before enrichment.
    let hash = item["source_fingerprint"]
        .as_str()
        .map_or_else(|| digest(&item.to_string()), str::to_owned);
    let saved:Option<(String,String)>=db.query_row(
        "SELECT incident,fingerprint FROM incident_events WHERE project=? AND instance=? AND source_project=? AND event_id=?",
        params![p,instance,external,event],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
    if let Some((id, old)) = saved {
        if old == hash {
            reconcile_report(ctx, &id, event, item)?;
            return Ok(json!({"incident_id":id,"duplicate":true}));
        }
        db.execute("INSERT OR IGNORE INTO incident_quarantine(project,instance,source_project,event_id,incident,fingerprint,created_at)
            VALUES(?,?,?,?,?,?,?)",params![p,instance,external,event,id,hash,timestamp()])?;
        return Ok(json!({"quarantined":true}));
    }
    let issue = field(item, "issue_id", 256)?;
    let occurred = utc(text(item, "occurred_at")?)?;
    let title = field(item, "summary", 2048)?;
    let build = optional(item, "build_id", 256)?;
    let snapshot = optional(item, "snapshot_id", 256)?;
    let observed = optional(item, "package_id", 256)?;
    let package = observed.map(|s| read_package(ctx, s)).transpose()?;
    let (id, task): (String, Option<String>) = db.query_row(
        "INSERT INTO incident_groups(id,project,instance,source_project,issue_id,title)
         VALUES(?,?,?,?,?,?) ON CONFLICT(project,instance,source_project,issue_id)
         DO UPDATE SET revision=revision+1 RETURNING id,task",
        params![uid(), p, instance, external, issue, title],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let passed: Option<(String, String, String)> = db
        .query_row(
            "SELECT c.id,c.snapshot,v.created_at FROM qa_cycles c
         JOIN qa_verdicts v ON v.cycle=c.id JOIN tasks t ON t.project=c.project AND t.id=c.task
         WHERE c.project=? AND c.task=? AND c.active=1 AND v.result='passed' AND t.status='done'",
            params![p, task],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let (cycle, kind) = if let Some((cycle, frozen, closed)) = passed {
        (
            Some(cycle),
            classify(
                package.as_ref(),
                &serde_json::from_str(&frozen)?,
                &occurred,
                &closed,
            )?,
        )
    } else {
        (None, "observed")
    };
    db.execute(
        "INSERT INTO incident_events(project,instance,source_project,event_id,incident,fingerprint,occurred_at,build_id,snapshot_id,observed,cycle,classification)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
        params![p,instance,external,event,id,hash,occurred,build,snapshot,observed,cycle,kind])?;
    // The sync transaction emits one audit entry per page. Private event
    // counts and source summaries do not enter the shared feed.
    Ok(json!({"incident_id":id,"duplicate":false}))
}

// Re-read all source permissions even for historical snapshots. Never replace
// the stored package by the current target of a mutable channel.
pub(super) fn package_for_reader(ctx: &Request, task: &str, id: &str) -> Result<Option<Value>> {
    if !ctx.actor.allows("task.evidence") {
        return Ok(None);
    }
    match evidence::package(ctx, task, id) {
        Ok(package) => Ok(Some(package)),
        Err(err)
            if matches!(
                err.code.as_str(),
                "not_found" | "forbidden" | "source_unavailable"
            ) =>
        {
            Ok(None)
        }
        Err(err) => Err(err),
    }
}

fn links(ctx: &Request, id: &str) -> Result<Vec<Value>> {
    let mut statement = ctx.db.prepare(
        "SELECT t.id,t.key,u.username,l.reason,l.created_at
        FROM incident_links l JOIN tasks t ON t.project=l.project AND t.id=l.task
        JOIN users u ON u.id=l.actor WHERE l.project=? AND l.incident=? ORDER BY l.id",
    )?;
    Ok(statement.query_map(params![ctx.project,id],|r|Ok(json!({
        "task_id":r.get::<_,String>(0)?,"task_key":r.get::<_,String>(1)?,"actor":r.get::<_,String>(2)?,
        "reason":r.get::<_,Option<String>>(3)?,"created_at":r.get::<_,String>(4)?
    })))?.collect::<rusqlite::Result<_>>()?)
}

// B0 is the earliest observation, even after B1 was selected or a regression
// was delivered. A single projected recommendation per group and active cycle
// avoids duplicate cards and disappears when the human reopens the task.
fn incident(ctx: &Request, id: &str) -> Result<Value> {
    let (db, p) = (ctx.db, ctx.project);
    let mut item=db.query_row(
        "SELECT g.instance,g.source_project,g.issue_id,g.title,g.revision,g.task,t.key,
         count(*),min(e.occurred_at),max(e.occurred_at),sum(e.classification='late'),
         (SELECT count(*) FROM incident_quarantine WHERE project=g.project AND incident=g.id),
         max(CASE WHEN e.cycle=c.id AND e.classification='reopen' THEN 2
                  WHEN e.cycle=c.id AND e.classification='review' THEN 1 ELSE 0 END),
         sum(CASE WHEN e.cycle=c.id AND e.classification='review' THEN 1 ELSE 0 END)
         FROM incident_groups g JOIN incident_events e ON e.project=g.project AND e.incident=g.id
         LEFT JOIN tasks t ON t.project=g.project AND t.id=g.task
         LEFT JOIN qa_cycles c ON c.project=g.project AND c.task=g.task AND c.active=1
         WHERE g.project=? AND g.id=? GROUP BY g.id",
        params![p,id],|r|Ok(json!({
            "id":id,"instance":r.get::<_,String>(0)?,"project":r.get::<_,String>(1)?,
            "issue_id":r.get::<_,String>(2)?,"title":r.get::<_,String>(3)?,"revision":r.get::<_,i64>(4)?,
            "task_id":r.get::<_,Option<String>>(5)?,"task_key":r.get::<_,Option<String>>(6)?,
            "count":r.get::<_,i64>(7)?,"first_at":r.get::<_,String>(8)?,"last_at":r.get::<_,String>(9)?,
            "late_count":r.get::<_,i64>(10)?,"quarantine_count":r.get::<_,i64>(11)?,
            "recommendation":match r.get::<_,i64>(12)? {2=>Some("reopen"),1=>Some("review"),_=>None},
            "review_count":r.get::<_,i64>(13)?
        })))?;
    if !ctx.actor.allows("incident.list") || !evidence::visible(ctx, text(&item, "instance")?)? {
        return Err(Error::missing());
    }
    let (build, snapshot, observed): (Option<String>, Option<String>, Option<String>) = db
        .query_row(
        "SELECT build_id,snapshot_id,observed FROM incident_events WHERE project=? AND incident=?
         ORDER BY occurred_at,event_id LIMIT 1",
        params![p, id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    item["build_id"] = json!(build);
    item["snapshot_id"] = json!(snapshot);
    if let Some(package) = observed {
        item["observed"] = json!(package_for_reader(ctx, "", &package)?);
    }
    let events=db.prepare("SELECT event_id,build_id,snapshot_id,occurred_at,classification
        FROM incident_events WHERE project=? AND incident=? ORDER BY occurred_at DESC,event_id DESC LIMIT 20")?
        .query_map(params![p,id],|r|Ok(json!({
            "event_id":r.get::<_,String>(0)?,"build_id":r.get::<_,Option<String>>(1)?,
            "snapshot_id":r.get::<_,Option<String>>(2)?,"occurred_at":r.get::<_,String>(3)?,
            "classification":r.get::<_,String>(4)?
        })))?.collect::<rusqlite::Result<Vec<_>>>()?;
    item["events"] = json!(events);
    item["history"] = json!(links(ctx, id)?);
    if ctx.actor.allows("qa.get")
        && let Some(key) = item["task_key"].as_str()
        && let Some((project, _)) = key.split_once('-')
    {
        item["qa_url"] = json!(format!("/#/{project}/{key}/qa"));
    }
    Ok(item)
}

fn incidents(ctx: &Request, task: Option<&str>) -> Result<Vec<Value>> {
    if !ctx.actor.allows("incident.list") {
        return Ok(Vec::new());
    }
    let mut stmt=ctx.db.prepare(
        "SELECT g.id,g.instance FROM incident_groups g JOIN incident_events e ON e.project=g.project AND e.incident=g.id
         WHERE g.project=? AND (? IS NULL OR g.task=?) GROUP BY g.id ORDER BY max(e.occurred_at) DESC,g.id")?;
    let rows = stmt.query_map(params![ctx.project, task, task], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (id, instance) = row?;
        if evidence::visible(ctx, &instance)? {
            out.push(incident(ctx, &id)?)
        }
    }
    Ok(out)
}

fn integrated(ctx: &Request, task: &str) -> Result<bool> {
    Ok(ctx.db.query_row(
        "SELECT EXISTS(SELECT 1 FROM incident_groups WHERE project=?1 AND task=?2)
             OR EXISTS(SELECT 1 FROM incident_links WHERE project=?1 AND task=?2 AND created_bug=1)",
        params![ctx.project,task],|r|r.get(0))?)
}
fn manual_allowed(ctx: &Request, task: &str) -> Result<bool> {
    let fixes: bool = ctx.db.query_row(
        "SELECT EXISTS(SELECT 1 FROM change_links WHERE project=? AND task=? AND role='fix')",
        params![ctx.project, task],
        |r| r.get(0),
    )?;
    Ok(!fixes && !integrated(ctx, task)?)
}
fn retire(ctx: &Request, task: &str) -> Result<()> {
    ctx.db.execute(
        "UPDATE qa_cycles SET active=0 WHERE project=? AND task=? AND active=1",
        params![ctx.project, task],
    )?;
    Ok(())
}

fn edit(ctx: &Request, t: &Value, mut input: Value) -> Result<Value> {
    input["request_id"] = ctx.input["request_id"].clone();
    input["expected_revision"] = t["revision"].clone();
    let op = if input.get("status").is_some() {
        "task.transition"
    } else {
        "task.update"
    };
    let request = Request {
        op,
        input: &input,
        actor: ctx.actor.clone(),
        ..*ctx
    };
    tasks::change(&request, text(t, "id")?, t)
}
fn resolve(ctx: &Request) -> Result<Value> {
    let v = ctx.input;
    let id = text(v, "incident_id")?;
    let old = incident(ctx, id)?;
    revision(v, old["revision"].as_i64().ok_or_else(Error::internal)?)?;
    let previous = old["task_id"].as_str();
    let reason = optional(v, "reason", 2048)?;
    if previous.is_some() && (reason.is_none() || v.get("task_id").is_none()) {
        return Err(Error::new(
            "incident_linked",
            "Укажите существующую задачу и причину переноса.",
        ));
    }
    let create = v.get("task_id").is_none();
    let task = if create {
        let title = optional(v, "title", 1024)?.unwrap_or("Разобрать падение");
        let input =
            json!({"type":"bug","title":title,"qa_required":true,"request_id":v["request_id"]});
        let request = Request {
            op: "task.create",
            input: &input,
            actor: ctx.actor.clone(),
            ..*ctx
        };
        text(&tasks::create(&request)?, "id")?.to_owned()
    } else {
        if v.get("title").is_some() {
            return Err(Error::invalid(
                "Название допустимо только при создании бага.",
            ));
        }
        let task = tasks::resolve(ctx, text(v, "task_id")?)?;
        let t = tasks::load(ctx, &task)?;
        if previous == Some(&task) {
            return Err(Error::new(
                "incident_linked",
                "Группа уже связана с этой задачей.",
            ));
        }
        if t["archived"] == true || t["status"] == "done" {
            return Err(Error::invalid("Выберите открытую задачу вне архива."));
        }
        // Increment the task revision even when QA was already required.
        edit(ctx, &t, json!({"qa_required":true}))?;
        retire(ctx, &task)?;
        task
    };
    ctx.db.execute(
        "UPDATE incident_groups SET task=?,revision=revision+1 WHERE project=? AND id=?",
        params![task, ctx.project, id],
    )?;
    ctx.db.execute(
        "INSERT INTO incident_links(project,incident,task,actor,created_bug,reason,created_at)
        VALUES(?,?,?,?,?,?,?)",
        params![
            ctx.project,
            id,
            task,
            ctx.actor.id,
            create,
            reason,
            timestamp()
        ],
    )?;
    if let Some(old) = previous {
        ctx.audit(Some(old), json!({"linked":false}))?;
    }
    ctx.audit(Some(&task), json!({"linked":true,"created_bug":create}))?;
    incident(ctx, id)
}

pub(super) struct Cycle {
    pub(super) id: String,
    pub(super) candidate: String,
    pub(super) snapshot: Value,
}

fn active(ctx: &Request, task: &str) -> Result<Option<Cycle>> {
    let found: Option<(String, String, String)> = ctx
        .db
        .query_row(
            "SELECT id,candidate,snapshot FROM qa_cycles WHERE project=? AND task=? AND active=1",
            params![ctx.project, task],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    found
        .map(|(id, candidate, snapshot)| {
            Ok(Cycle {
                id,
                candidate,
                snapshot: serde_json::from_str(&snapshot)?,
            })
        })
        .transpose()
}

pub(super) fn visible_cycle(ctx: &Request, task: &str) -> Result<Option<Cycle>> {
    if !ctx.actor.allows("qa.get") {
        return Ok(None);
    }
    if let Some(cycle) = active(ctx, task)?
        && package_for_reader(ctx, task, &cycle.candidate)?.is_some()
    {
        return Ok(Some(cycle));
    }
    Ok(None)
}
pub(super) fn candidate(ctx: &Request, task: &str) -> Result<Option<Value>> {
    Ok(visible_cycle(ctx, task)?.map(|c| c.snapshot))
}

pub(super) fn requirements(profile: &str) -> Result<&'static [&'static str]> {
    Ok(match profile {
        "standard" => &["manual"],
        "logic" => &["automation"],
        "animation" => &["automation", "gpu"],
        "camera" => &["manual", "gpu"],
        "graphics" => &["gpu"],
        "regression" => &["regression"],
        _ => return Err(Error::invalid("Неизвестный профиль QA.")),
    })
}

fn profile(t: &Value) -> &str {
    t["qa_profile"].as_str().unwrap_or("standard")
}

fn checks(ctx: &Request, cycle: &str) -> Result<Vec<Value>> {
    let mut statement = ctx.db.prepare(
        "SELECT c.kind,c.profile,c.created_at,c.result,c.scenario,c.comment,c.device,
                c.graphics_api,c.expected,c.actual,u.username,c.reviewer
         FROM qa_checks c JOIN users u ON u.id=c.reviewer
         WHERE c.cycle=? ORDER BY c.created_at,c.rowid",
    )?;
    let rows = statement.query_map([cycle], |r| {
        Ok(json!({
            "kind":r.get::<_,String>(0)?, "profile":r.get::<_,String>(1)?,
            "created_at":r.get::<_,String>(2)?, "result":r.get::<_,String>(3)?,
            "scenario":r.get::<_,String>(4)?, "comment":r.get::<_,Option<String>>(5)?,
            "device":r.get::<_,Option<String>>(6)?, "graphics_api":r.get::<_,Option<String>>(7)?,
            "expected":r.get::<_,Option<String>>(8)?, "actual":r.get::<_,Option<String>>(9)?,
            "reviewer":r.get::<_,String>(10)?, "reviewer_id":r.get::<_,String>(11)?
        }))
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

fn verdicts(ctx: &Request, task: &str) -> Result<Vec<Value>> {
    let mut statement=ctx.db.prepare(
        "SELECT v.id,c.id,c.candidate,c.snapshot,v.scenario,v.result,v.comment,u.username,v.created_at,v.reviewer
         FROM qa_cycles c JOIN qa_verdicts v ON v.cycle=c.id JOIN users u ON u.id=v.reviewer
         WHERE c.project=? AND c.task=? ORDER BY v.created_at DESC,v.rowid DESC")?;
    let rows=statement.query_map(params![ctx.project,task],|r|Ok(json!({
        "id":r.get::<_,String>(0)?,"cycle_id":r.get::<_,String>(1)?,"candidate_id":r.get::<_,String>(2)?,
        "candidate":r.get::<_,String>(3)?,"scenario":r.get::<_,String>(4)?,"result":r.get::<_,String>(5)?,
        "comment":r.get::<_,Option<String>>(6)?,"reviewer":r.get::<_,String>(7)?,
        "created_at":r.get::<_,String>(8)?,"reviewer_id":r.get::<_,String>(9)?
    })))?;
    let mut visible = Vec::new();
    for row in rows {
        let mut item = row?;
        if package_for_reader(ctx, task, text(&item, "candidate_id")?)?.is_some() {
            item["candidate"] = serde_json::from_str(text(&item, "candidate")?)?;
            item["checks"] = json!(checks(ctx, text(&item, "cycle_id")?)?);
            visible.push(item);
        }
    }
    Ok(visible)
}

pub(super) fn get(ctx: &Request, task: &str) -> Result<Value> {
    if !ctx.actor.allows("qa.get") {
        return Ok(Value::Null);
    }
    let t = tasks::load(ctx, task)?;
    let incidents = incidents(ctx, Some(task))?;
    let mut data = json!({
        "task_id":task,"revision":t["revision"],"required":t["qa_required"]==true,
        "integrated":!incidents.is_empty(),"manual_allowed":manual_allowed(ctx,task)?,
        "incidents":incidents,"verdicts":verdicts(ctx,task)?,
        "profile":profile(&t),"required_checks":requirements(profile(&t))?, "checks":[]
    });
    if let Some(c) = visible_cycle(ctx, task)? {
        data["checks"] = json!(checks(ctx, &c.id)?);
        data["cycle_id"] = json!(c.id);
        data["candidate_id"] = json!(c.candidate);
        data["candidate"] = c.snapshot;
    }
    Ok(data)
}

// Authorization of a cached result must include external sources. A revoked
// source cannot be recovered via the idempotency key from an earlier request.
pub(super) fn replay(ctx: &Request, data: Value) -> Result<Value> {
    if ctx.op == "incident.resolve" {
        incident(ctx, text(&data, "id")?)?;
        if let Some(id) = data["observed"]["id"].as_str()
            && package_for_reader(ctx, "", id)?.is_none()
        {
            return Err(Error::missing());
        }
    } else {
        let task = text(&data, "task_id")?;
        if !ctx.actor.allows("qa.get") {
            return Err(Error::forbidden());
        }
        if let Some(items) = data["incidents"].as_array() {
            for item in items {
                incident(ctx, text(item, "id")?)?;
                if let Some(id) = item["observed"]["id"].as_str()
                    && package_for_reader(ctx, "", id)?.is_none()
                {
                    return Err(Error::missing());
                }
            }
        }
        for item in std::iter::once(&data).chain(data["verdicts"].as_array().into_iter().flatten())
        {
            if let Some(id) = item["candidate_id"].as_str()
                && package_for_reader(ctx, task, id)?.is_none()
            {
                return Err(Error::missing());
            }
        }
    }
    Ok(data)
}

fn conflict() -> Error {
    Error::new(
        "qa_conflict",
        "Изменился кандидат или цикл проверки. Обновите карточку.",
    )
}
fn required() -> Error {
    Error::new(
        "qa_required",
        "Необходим положительный вердикт QA по текущему пакету.",
    )
}

// Re-evaluate the current fix evidence on selection and on verdict. A package
// that used to match may no longer cover the changes attached to this task.
fn checked_package(ctx: &Request, task: &str, id: &str) -> Result<Value> {
    let package = evidence::package(ctx, task, id)?;
    let checked = package["origin"] == "smelter" && package["quality"] == "confirmed";
    let manual = package["origin"] == "manual"
        && package["quality"] == "manual"
        && manual_allowed(ctx, task)?;
    if !checked && !manual {
        return Err(Error::new(
            "candidate_unverified",
            "Для этой задачи нужен пакет с подтверждённым составом.",
        ));
    }
    Ok(package)
}
pub(super) fn recheck(ctx: &Request, task: &str, cycle: &Cycle) -> Result<()> {
    let package = checked_package(ctx, task, &cycle.candidate)?;
    if same_package(&package, &cycle.snapshot) {
        Ok(())
    } else {
        Err(conflict())
    }
}
fn same_package(package: &Value, snapshot: &Value) -> bool {
    [
        "id",
        "origin",
        "instance",
        "project",
        "run_id",
        "attempt_id",
        "platform",
        "package",
        "sources",
    ]
    .into_iter()
    .all(|field| package[field] == snapshot[field])
}

pub(super) fn require_pass(ctx: &Request, t: &Value) -> Result<()> {
    let task = text(t, "id")?;
    let cycle = active(ctx, task)?.ok_or_else(required)?;
    let passed: bool = ctx.db.query_row(
        "SELECT EXISTS(SELECT 1 FROM qa_verdicts WHERE cycle=? AND result='passed')",
        [&cycle.id],
        |r| r.get(0),
    )?;
    if !passed || ctx.actor.owner.is_some() || ctx.actor.role != "qa" || t["status"] != "in_review"
    {
        return Err(required());
    }
    recheck(ctx, task, &cycle)
}

pub(super) fn after_change(ctx: &Request, before: &Value, after: &Value) -> Result<()> {
    let task = text(after, "id")?;
    if before["qa_required"] == true && after["qa_required"] != true && integrated(ctx, task)? {
        return Err(required());
    }
    if before["qa_required"] == true
        && after["status"] == "done"
        && before["platform"] != after["platform"]
    {
        return Err(Error::new(
            "qa_conflict",
            "Сначала откройте задачу для новой проверки.",
        ));
    }
    if (before["status"] == "done" && after["status"] != "done")
        || (before["status"] == "in_review" && after["status"] == "in_progress")
        || (before["qa_required"] == true && after["qa_required"] != true)
        || before["qa_profile"] != after["qa_profile"]
        || (after["status"] != "done"
            && (before["platform"] != after["platform"] || after["archived"] == true))
    {
        retire(ctx, task)?;
    }
    Ok(())
}

fn select(ctx: &Request, t: &Value, id: &str) -> Result<()> {
    let task = text(t, "id")?;
    let package = checked_package(ctx, task, id)?;
    if t["status"] == "in_review" {
        // A replacement must invalidate an old If-Match, even when the status
        // does not change. Use the same task and board update path.
        edit(ctx, t, json!({"qa_required":true}))?;
    } else {
        edit(ctx, t, json!({"status":"in_review"}))?;
    }
    retire(ctx, task)?;
    ctx.db.execute(
        "INSERT INTO qa_cycles(id,project,task,candidate,snapshot,actor,selected_at) VALUES(?,?,?,?,?,?,?)",
        params![uid(),ctx.project,task,id,package.to_string(),ctx.actor.id,timestamp()])?;
    ctx.audit(Some(task), json!({"selected":true}))?;
    extensions::linked(ctx, task, &package)
}

fn verdict(ctx: &Request, t: &Value, id: &str) -> Result<()> {
    if ctx.actor.role != "qa" {
        return Err(Error::forbidden());
    }
    let task = text(t, "id")?;
    let v = ctx.input;
    let cycle = active(ctx, task)?.ok_or_else(conflict)?;
    if cycle.id != text(v, "cycle_id")? || cycle.candidate != id || t["status"] != "in_review" {
        return Err(conflict());
    }
    recheck(ctx, task, &cycle)?;
    let scenario = field(v, "scenario", 8192)?;
    let comment = optional(v, "comment", 4096)?;
    let result = text(v, "result")?;
    let profile = profile(t);
    let required = requirements(profile)?;
    let kind = match v.get("check_kind") {
        None if profile == "standard" => "manual",
        _ => field(v, "check_kind", 32)?,
    };
    if !required.contains(&kind) {
        return Err(Error::invalid("Проверка не входит в профиль этой задачи."));
    }
    let previous = checks(ctx, &cycle.id)?;
    if previous
        .iter()
        .any(|c| c["kind"] == kind || c["profile"] != profile || c["result"] != "passed")
    {
        return Err(conflict());
    }
    let (device, api) = if kind == "gpu" {
        let device = field(v, "device", 256)?;
        let api = field(v, "graphics_api", 32)?;
        if !matches!(
            api,
            "D3D11" | "D3D12" | "Vulkan" | "Metal" | "OpenGL" | "OpenGL ES" | "WebGPU"
        ) || device
            .to_ascii_lowercase()
            .replace([' ', '-', '_'], "")
            .contains("nullrhi")
        {
            return Err(Error::invalid(
                "Укажите устройство и графический API реального прогона на GPU.",
            ));
        }
        (Some(device), Some(api))
    } else {
        if !v["device"].is_null() || !v["graphics_api"].is_null() {
            return Err(Error::invalid(
                "Устройство и API указываются для проверки на GPU.",
            ));
        }
        (None, None)
    };
    let (status, expected, actual) = match result {
        "passed" if v["expected"].is_null() && v["actual"].is_null() => ("done", None, None),
        "failed" if comment.is_some() => (
            "in_progress",
            Some(field(v, "expected", 4096)?),
            Some(field(v, "actual", 4096)?),
        ),
        _ => {
            return Err(Error::invalid(
                "Укажите passed либо failed с причиной отказа.",
            ));
        }
    };
    let at = timestamp();
    ctx.db.execute(
        "INSERT INTO qa_checks(cycle,kind,profile,reviewer,created_at,result,scenario,comment,device,graphics_api,expected,actual)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
        params![cycle.id,kind,profile,ctx.actor.id,at,result,scenario,comment,device,api,expected,actual])?;
    let complete = result == "failed"
        || required
            .iter()
            .all(|k| *k == kind || previous.iter().any(|c| c["kind"] == *k));
    if !complete {
        // Advance the task/board revision even though the task stays in review.
        edit(ctx, t, json!({"qa_required":true}))?;
        return ctx.audit(
            Some(task),
            json!({"check_kind":kind,"result":result,"complete":false}),
        );
    }
    ctx.db.execute(
        "INSERT INTO qa_verdicts(id,cycle,reviewer,created_at,scenario,result,comment) VALUES(?,?,?,?,?,?,?)",
        params![uid(),cycle.id,ctx.actor.id,at,scenario,result,comment])?;
    // The usual task gate checks dependencies and the recorded result. If
    // either check fails, the whole verdict transaction rolls back.
    edit(ctx, t, json!({"status":status}))?;
    ctx.audit(
        Some(task),
        json!({"check_kind":kind,"result":result,"complete":true}),
    )
}

pub(super) fn execute(ctx: &Request) -> Result<Value> {
    if ctx.op == "incident.list" {
        let task = ctx
            .input
            .get("task_id")
            .map(|_| tasks::resolve(ctx, text(ctx.input, "task_id")?))
            .transpose()?;
        return Ok(json!({"items":incidents(ctx,task.as_deref())?}));
    }
    if ctx.op == "qa.get" {
        let mut data = get(ctx, &tasks::resolve(ctx, text(ctx.input, "task_id")?)?)?;
        let links = permalinks::for_qa(ctx, &data)?;
        if !links.is_empty() {
            data["links"] = json!(links);
        }
        return Ok(data);
    }
    if ctx.actor.owner.is_some() || ctx.actor.role == "viewer" {
        return Err(Error::forbidden());
    }
    if ctx.op == "incident.resolve" {
        return resolve(ctx);
    }
    let task = tasks::resolve(ctx, text(ctx.input, "task_id")?)?;
    let t = tasks::load(ctx, &task)?;
    revision(
        ctx.input,
        t["revision"].as_i64().ok_or_else(Error::internal)?,
    )?;
    if t["archived"] == true || t["status"] == "done" || t["qa_required"] != true {
        return Err(Error::invalid(
            "Выберите открытую задачу с включённой проверкой QA.",
        ));
    }
    let id = text(ctx.input, "candidate_id")?;
    match ctx.op {
        "qa.select" => select(ctx, &t, id)?,
        "qa.verdict" => verdict(ctx, &t, id)?,
        _ => return Err(Error::missing()),
    }
    get(ctx, &task)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shnir_distinguishes_projects_instances_and_conflicting_replays() -> Result<()> {
        let root = tempfile::tempdir()?;
        Store::init(root.path(), "test-code")?;
        let store = Store::open(root.path())?;
        let user = store.call(
            "auth.activate",
            "",
            json!({"code":"test-code","username":"leader","password":"random-test-password"}),
        )?;
        let token = text(&user, "token")?;
        let mut db = connect(root.path(), false)?;
        let item = json!({"instance":"crash","project":"tide","issue_id":"31","event_id":"42",
            "occurred_at":"2026-10-12T10:00:00+02:00","summary":"Повторная загрузка","build_id":"B0"});
        for key in ["TIDE", "OTHER"] {
            let project = store.call(
                "project.create",
                token,
                json!({"name":key,"key":key,"idempotency_key":uid()}),
            )?;
            let p = text(&project, "id")?;
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let ctx = Request {
                db: &tx,
                store: &store,
                actor: account::authenticate(&tx, token, p)?,
                project: p,
                op: "sync",
                input: &json!({}),
            };
            let initial = ingest(&ctx, &item)?;
            assert_eq!(initial["duplicate"], false);
            let mut next = item.clone();
            next["event_id"] = json!("43");
            assert_eq!(ingest(&ctx, &next)?, initial);
            assert_eq!(ingest(&ctx, &item)?["duplicate"], true);
            let mut conflict = item.clone();
            conflict["summary"] = json!("Подмена");
            for _ in 0..2 {
                assert_eq!(ingest(&ctx, &conflict)?["quarantined"], true);
            }
            for k in ["project", "instance"] {
                let mut unrelated = item.clone();
                unrelated[k] = json!("elsewhere");
                assert_ne!(
                    ingest(&ctx, &unrelated)?["incident_id"],
                    initial["incident_id"]
                );
            }
            let stats:(i64,i64,String,String)=tx.query_row("SELECT count(*),
                (SELECT count(*) FROM incident_quarantine WHERE project=?),g.title,min(e.occurred_at)
                FROM incident_events e JOIN incident_groups g ON e.incident=g.id WHERE e.incident=?",
                params![p,text(&initial,"incident_id")?],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)))?;
            assert_eq!(
                stats,
                (
                    2,
                    1,
                    "Повторная загрузка".to_owned(),
                    "2026-10-12T08:00:00.000000000Z".to_owned()
                )
            );
            tx.commit()?;
        }
        Ok(())
    }

    #[test]
    fn late_and_unknown_reports_cannot_erase_a_live_regression() -> Result<()> {
        let root = tempfile::tempdir()?;
        Store::init(root.path(), "test-code")?;
        let store = Store::open(root.path())?;
        let user = store.call(
            "auth.activate",
            "",
            json!({"code":"test-code","username":"leader","password":"random-test-password"}),
        )?;
        let token = text(&user, "token")?;
        let p = store.call(
            "project.create",
            token,
            json!({"name":"Tide","key":"TIDE","idempotency_key":uid()}),
        )?;
        let project = text(&p, "id")?;
        let mut db = connect(root.path(), false)?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let ctx = Request {
            db: &tx,
            store: &store,
            actor: account::authenticate(&tx, token, project)?,
            project,
            op: "sync",
            input: &json!({}),
        };
        for (alias, kind) in [("crash", "shnir"), ("ci", "smelter"), ("source", "git")] {
            tx.execute(
                "INSERT INTO connections(project,instance,kind,roles) VALUES (?,?,?,'[\"owner\"]')",
                params![project, alias, kind],
            )?;
        }
        let source = json!({"instance":"source","kind":"git","oid":"a".repeat(40)});
        let add_source = || {
            tx.execute(
                "INSERT INTO changesets(id,project,instance,source) VALUES ('fix',?,'source',?)",
                params![project, source.to_string()],
            )
        };
        add_source()?;
        let make_package = |id: &str, order: i64| -> Result<Value> {
            let data = json!({"origin":"smelter","instance":"ci","project":"tide","platform":"win64",
                "quality":"confirmed","lineage":"main","sequence":order,"sources":[source],
                "run_id":order.to_string(),"attempt_id":"1","package":{"sha256":id,"name":"tide.zip"}});
            tx.execute(
                "INSERT INTO packages(id,project,instance,data) VALUES (?,?,'ci',?)",
                params![id, project, data.to_string()],
            )?;
            read_package(&ctx, id)
        };
        make_package("B0", 10)?;
        let selected = make_package("B1", 11)?;
        make_package("B2", 12)?;
        let event = |key: &str, id: Option<&str>, date: &str| {
            ingest(
                &ctx,
                &json!({
                    "instance":"crash","project":"tide","event_id":key,"issue_id":"tide-31","summary":"Загрузка",
                    "occurred_at":date,"package_id":id
                }),
            )
        };
        let original = event("one", Some("B0"), "2026-03-01T10:00:00Z")?;
        let group = text(&original, "incident_id")?;
        let linked = resolve(&Request {
            op: "incident.resolve",
            input: &json!({"incident_id":group,"expected_revision":1}),
            actor: ctx.actor.clone(),
            ..ctx
        })?;
        let task = text(&linked, "task_id")?;
        // Seed an already verified cycle to isolate the import transaction.
        tx.execute("UPDATE tasks SET status='done' WHERE id=?", [task])?;
        tx.execute(
            "INSERT INTO qa_cycles(id,project,task,candidate,snapshot,actor,selected_at)
            VALUES('qa',?,?,'B1',?,?,'2026-03-02T10:00:00Z')",
            params![project, task, selected.to_string(), ctx.actor.id],
        )?;
        tx.execute(
            "INSERT INTO qa_verdicts(id,cycle,reviewer,created_at,scenario,result)
            VALUES('pass','qa',?,'2026-03-02T12:00:00Z','load','passed')",
            [&ctx.actor.id],
        )?;
        let after = "2026-03-03T11:00:00Z";
        event("two", Some("B0"), after)?;
        let late = incident(&ctx, group)?;
        assert_eq!(late["late_count"], 1);
        assert!(late["recommendation"].is_null());
        tx.execute("DELETE FROM changesets WHERE id='fix'", [])?;
        event("three", Some("B2"), after)?;
        assert_eq!(incident(&ctx, group)?["recommendation"], "review");
        add_source()?;
        assert_eq!(event("three", Some("B2"), after)?["duplicate"], true);
        event("four", None, after)?;
        let alert = incident(&ctx, group)?;
        assert_eq!(alert["recommendation"], "reopen");
        assert_eq!(alert["review_count"], 1);
        assert_eq!(alert["count"], 4);
        assert_eq!(alert["observed"]["id"], "B0");
        assert_eq!(alert["events"].as_array().unwrap().len(), 4);
        let mut delayed = json!({"instance":"crash","project":"tide","event_id":"five","issue_id":"tide-31",
            "summary":"Загрузка","occurred_at":after,"source_fingerprint":digest("stable event")});
        ingest(&ctx, &delayed)?;
        assert_eq!(incident(&ctx, group)?["review_count"], 2);
        delayed["package_id"] = json!("B1");
        assert_eq!(ingest(&ctx, &delayed)?["duplicate"], true);
        let enriched = incident(&ctx, group)?;
        assert_eq!(enriched["count"], 5);
        assert_eq!(enriched["review_count"], 1);
        assert_eq!(enriched["quarantine_count"], 0);
        let t = tasks::load(&ctx, task)?;
        assert_eq!(t["status"], "done");
        edit(
            &ctx,
            &t,
            json!({"status":"in_progress","reason":"Подтверждена регрессия"}),
        )?;
        assert!(incident(&ctx, group)?["recommendation"].is_null());
        tx.commit()?;
        Ok(())
    }

    #[test]
    fn regression_requires_exact_package_or_proven_order() -> Result<()> {
        let checked = json!({"id":"B1","origin":"smelter","instance":"ci","project":"tide",
            "platform":"win64","lineage":"main","sequence":17,"package":{"sha256":"abc"},"quality":"confirmed"});
        let before = utc("2026-04-04T07:00:00Z")?;
        let after = utc("2026-04-04T09:00:00Z")?;
        let closed = "2026-04-04T08:00:00Z";
        assert_eq!(classify(None, &checked, &after, closed)?, "review");
        assert_eq!(classify(Some(&checked), &checked, &before, closed)?, "late");
        assert_eq!(
            classify(Some(&checked), &checked, &after, closed)?,
            "reopen"
        );
        let mut observed = checked.clone();
        observed["id"] = json!("other");
        for (sequence, kind) in [(16, "late"), (17, "review"), (18, "reopen")] {
            observed["sequence"] = json!(sequence);
            assert_eq!(classify(Some(&observed), &checked, &after, closed)?, kind);
        }
        for k in ["instance", "project", "lineage", "platform", "sequence"] {
            let mut unknown = observed.clone();
            unknown[k] = Value::Null;
            assert_eq!(
                classify(Some(&unknown), &checked, &after, closed)?,
                "review"
            );
        }
        Ok(())
    }
}
