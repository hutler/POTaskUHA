//! A release is a separate human decision over a particular package and
//! the current task set. No approval changes a task or creates a QA verdict.
use super::*;
use std::collections::BTreeMap;

struct Accepted {
    package: Value,
    at: String,
    order: i64,
}

struct Item {
    task: Value,
    accepted: Option<Accepted>,
    cycle: Option<String>,
    reason: Option<String>,
    required: &'static [&'static str],
    missing: Vec<&'static str>,
}

fn label<'a>(task: &'a Value, key: &str) -> &'a str {
    task[key].as_str().unwrap_or_default().trim()
}

fn inspect(ctx: &Request, task: Value) -> Result<Item> {
    let mut item = Item {
        reason: if task["blocked"] == true {
            Some(if label(&task, "block_reason").is_empty() {
                "Открыта блокирующая задача".into()
            } else {
                label(&task, "block_reason").chars().take(240).collect()
            })
        } else if task["status"] != "done" {
            Some("Задача не завершена".into())
        } else {
            None
        },
        task,
        accepted: None,
        cycle: None,
        required: &[],
        missing: vec![],
    };
    if item.task["qa_required"] != true {
        return Ok(item);
    }

    let id = text(&item.task, "id")?.to_owned();
    let profile = item.task["qa_profile"]
        .as_str()
        .unwrap_or("standard")
        .to_owned();
    item.required = quality::requirements(&profile)?;
    item.missing = item.required.to_vec();
    // Never use a hidden package (including its platform) or its checks.
    let Some(cycle) = quality::visible_cycle(ctx, &id)? else {
        if item.task["blocked"] != true {
            item.reason = Some("Нет доступного пакета для проверки".into());
        }
        return Ok(item);
    };
    let platform = text(&cycle.snapshot, "platform")?;
    if label(&item.task, "platform").is_empty() {
        item.task["platform"] = json!(platform);
    } else if !label(&item.task, "platform").eq_ignore_ascii_case(platform) {
        item.reason = Some("Платформа пакета отличается от платформы задачи".into());
        return Ok(item);
    }
    if let Err(err) = quality::recheck(ctx, &id, &cycle) {
        if !matches!(err.code.as_str(), "candidate_unverified" | "qa_conflict") {
            return Err(err);
        }
        item.reason = Some("Состав пакета требует повторной проверки".into());
        return Ok(item);
    }
    let done = ctx
        .db
        .prepare_cached(
            "SELECT kind FROM qa_checks WHERE cycle=? AND profile=? AND result='passed'",
        )?
        .query_map(params![cycle.id, profile], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    item.missing.retain(|kind| !done.iter().any(|d| d == kind));
    let verdict = ctx
        .db
        .query_row(
            "SELECT created_at,rowid FROM qa_verdicts WHERE cycle=? AND result='passed'",
            [&cycle.id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    item.cycle = Some(cycle.id.clone());
    if let Some((at, order)) = verdict {
        item.accepted = Some(Accepted {
            package: cycle.snapshot,
            at,
            order,
        });
        // A confirmed regression blocks the release, even if the current
        // producer cannot see Shnir. No incident metadata enters this view.
        let regression: bool = ctx.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM incident_groups g
             JOIN incident_events e ON e.project=g.project AND e.incident=g.id
             WHERE g.project=? AND g.task=? AND e.cycle=? AND e.classification='reopen')",
            params![ctx.project, id, cycle.id],
            |r| r.get(0),
        )?;
        if regression {
            item.reason = Some("Требуется повторная проверка задачи".into());
            item.missing = item.required.to_vec();
            return Ok(item);
        }
    }
    // Historical verdicts with no step records remain visible. They do
    // not silently acquire a manual or visual check for a new release.
    if (item.accepted.is_none() || !item.missing.is_empty()) && item.task["blocked"] != true {
        item.reason = Some("Проверка не завершена".into());
    }
    Ok(item)
}

struct Group {
    view: Value,
    scope: String,
    snapshot: Value,
}

fn group(ctx: &Request, version: &str, tasks: &[Item], common: &[Item]) -> Result<Group> {
    let platform = label(&tasks[0].task, "platform");
    let latest = tasks
        .iter()
        .filter_map(|i| i.accepted.as_ref())
        .max_by_key(|a| (&a.at, a.order));
    let package = latest.map(|a| &a.package).unwrap_or(&Value::Null);
    let mut blockers = vec![];
    let mut blocker_count = 0;
    // Keep the overview small on large boards. Surface explicit blockers
    // and missing QA first, but include every task in the gate.
    let all = tasks.iter().chain(common);
    let priority = |item: &Item| item.task["blocked"] == true || !item.required.is_empty();
    for item in all
        .clone()
        .filter(|i| priority(i))
        .chain(all.clone().filter(|i| !priority(i)))
    {
        let t = &item.task;
        let different = item
            .accepted
            .as_ref()
            .is_some_and(|a| a.package["id"] != package["id"]);
        let (reason, missing) = if different {
            ("Проверен другой пакет", item.required)
        } else if let Some(reason) = item.reason.as_deref() {
            (reason, item.missing.as_slice())
        } else {
            continue;
        };
        blocker_count += 1;
        if blocker_count > 100 {
            continue;
        }
        blockers.push(json!({
            "id":t["id"],"key":t["key"],"title":t["title"],"status":t["status"],
            "assignee":t["assignee"],"assignee_id":t["assignee_id"],
            "missing_checks":missing,"reason":reason
        }));
    }
    let ready = latest.is_some() && blocker_count == 0;
    let mut snapshot = Value::Null;
    let mut scope = String::new();
    let approval = if ready {
        let members: Vec<_> = all
            .map(|i| json!([i.task["id"], i.task["revision"], i.cycle]))
            .collect();
        snapshot = json!({"tasks":members,"package":package});
        scope = digest(&snapshot.to_string());
        ctx.db.query_row(
            "SELECT a.id,u.username,a.created_at FROM release_approvals a JOIN users u ON u.id=a.actor
             WHERE a.project=? AND a.version=? AND a.platform=? AND a.candidate=? AND a.scope=?",
            params![ctx.project,version,platform,text(package,"id")?,scope],
            |r| Ok(json!({"id":r.get::<_,String>(0)?,"approver":r.get::<_,String>(1)?,
                          "created_at":r.get::<_,String>(2)?})),
        ).optional()?
    } else {
        None
    };
    Ok(Group {
        view: json!({"platform":platform,"version":version,"candidate":package,
            "accepted_at":latest.map(|a| &a.at),"total":tasks.len()+common.len(),
            "ready":ready,"approval":approval,"blockers":blockers,"blocker_count":blocker_count}),
        scope,
        snapshot,
    })
}

fn groups(ctx: &Request) -> Result<Vec<Group>> {
    let names = ctx.db.prepare(
        "SELECT u.id,u.username FROM members m JOIN users u ON u.id=m.user_id WHERE m.project=?",
    )?.query_map([ctx.project], |r| Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?)))?
        .collect::<rusqlite::Result<BTreeMap<_,_>>>()?;
    let mut versions: BTreeMap<String, BTreeMap<String, Vec<Item>>> = BTreeMap::new();
    let mut statement = ctx.db.prepare(&format!(
        "{} AND t.archived=0 ORDER BY t.number",
        tasks::SELECT_TASK
    ))?;
    for row in statement.query_map([ctx.project], tasks::task_row)? {
        let mut task = row?;
        task["assignee"] = json!(names.get(label(&task, "assignee_id")));
        let mut item = inspect(ctx, task)?;
        // Drop descriptions, reproduction steps and other large task fields.
        item.task
            .as_object_mut()
            .ok_or_else(Error::internal)?
            .retain(|k, _| {
                matches!(
                    k.as_str(),
                    "id" | "key"
                        | "status"
                        | "title"
                        | "assignee"
                        | "assignee_id"
                        | "version"
                        | "platform"
                        | "revision"
                        | "blocked"
                )
            });
        versions
            .entry(label(&item.task, "version").to_owned())
            .or_default()
            .entry(label(&item.task, "platform").to_ascii_lowercase())
            .or_default()
            .push(item);
    }
    let mut result = vec![];
    for (version, mut platforms) in versions {
        // A task without a platform or selected package applies to every
        // platform of this version. Never approve around an unassigned bug.
        let common = platforms.remove("").unwrap_or_default();
        if platforms.is_empty() {
            result.push(group(ctx, &version, &common, &[])?);
        }
        for tasks in platforms.values() {
            result.push(group(ctx, &version, tasks, &common)?);
        }
    }
    Ok(result)
}

fn can_approve(ctx: &Request) -> bool {
    ctx.actor.owner.is_none()
        && !ctx.actor.archived
        && matches!(ctx.actor.role.as_str(), "owner" | "planner")
}

fn conflict() -> Error {
    Error::new(
        "release_conflict",
        "Проверьте пакет, блокировки и решение о выпуске. Обновите обзор.",
    )
}

pub(super) fn replay(ctx: &Request, data: Value) -> Result<Value> {
    // A cached approval must not disclose a package after a source ACL change.
    if can_approve(ctx)
        && groups(ctx)?
            .iter()
            .any(|g| g.view["approval"]["id"] == data["id"])
    {
        Ok(data)
    } else {
        Err(Error::missing())
    }
}

pub(super) fn execute(ctx: &Request) -> Result<Value> {
    let rev: i64 = ctx.db.query_row(
        "SELECT board_revision FROM projects WHERE id=?",
        [ctx.project],
        |r| r.get(0),
    )?;
    if ctx.op == "release.overview" {
        let platforms: Vec<_> = groups(ctx)?.into_iter().map(|g| g.view).collect();
        return Ok(json!({"revision":rev,"can_approve":can_approve(ctx),"platforms":platforms}));
    }
    if ctx.op != "release.approve" || !can_approve(ctx) {
        return Err(Error::forbidden());
    }
    revision(ctx.input, rev)?;
    let version = ctx.input["version"]
        .as_str()
        .ok_or_else(|| Error::invalid("Укажите версию выпуска."))?;
    let platform = text(ctx.input, "platform")?;
    let candidate = text(ctx.input, "candidate_id")?;
    // Rebuild under the same immediate transaction as the decision. In
    // particular, evidence may change without advancing board_revision.
    let selected = groups(ctx)?
        .into_iter()
        .find(|g| {
            g.view["version"] == version
                && g.view["platform"] == platform
                && g.view["ready"] == true
                && g.view["candidate"]["id"] == candidate
                && g.view["approval"].is_null()
        })
        .ok_or_else(conflict)?;
    let id = uid();
    let at = timestamp();
    ctx.db.execute(
        "INSERT INTO release_approvals(id,project,version,platform,candidate,scope,snapshot,board_revision,actor,created_at)
         VALUES(?,?,?,?,?,?,?,?,?,?)",
        params![id,ctx.project,version,platform,candidate,selected.scope,selected.snapshot.to_string(),rev,ctx.actor.id,at],
    )?;
    ctx.audit(
        None,
        json!({"approval_id":id,"board_revision":rev,"scope":selected.scope}),
    )?;
    Ok(
        json!({"id":id,"platform":platform,"version":version,"candidate_id":candidate,
        "approver":ctx.actor.username,"created_at":at}),
    )
}
