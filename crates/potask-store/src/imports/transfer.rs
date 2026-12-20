use super::*;

fn current(ctx: &Request, op: &str, mut input: Value) -> Result<Value> {
    input["request_id"] = ctx.input["request_id"].clone();
    tasks::execute(&Request {
        op,
        input: &input,
        actor: ctx.actor.clone(),
        ..*ctx
    })
}
fn status(ctx: &Request, t: &Value, want: &str) -> Result<Value> {
    let mut before = t.clone();
    if before["status"] == want {
        return Ok(before);
    }
    if before["status"] == "done" || (before["status"] == "in_review" && want == "todo") {
        before = current(
            ctx,
            "task.transition",
            json!({"task_id":t["id"],"expected_revision":t["revision"],
            "status":"in_progress","reason":"Изменение статуса при импорте Jira"}),
        )?;
    }
    if before["status"] == want {
        return Ok(before);
    }
    current(
        ctx,
        "task.transition",
        json!({"task_id":before["id"],"expected_revision":before["revision"],"status":want}),
    )
}

fn write_card(ctx: &Request, row: &mut Row, reserved: &HashSet<&str>) -> Result<()> {
    let mut input = row.patch.clone();
    let map = input.as_object_mut().ok_or_else(Error::internal)?;
    for key in ["blocks", "status", "old_key"] {
        map.remove(key);
    }
    let mut task = if row.status == "created" {
        input["request_id"] = ctx.input["request_id"].clone();
        let create = Request {
            op: "task.create",
            input: &input,
            actor: ctx.actor.clone(),
            ..*ctx
        };
        tasks::create_with_id(&create, &row.task, reserved)?
    } else if map.is_empty() {
        tasks::load(ctx, &row.task)?
    } else {
        input["task_id"] = json!(row.task);
        input["expected_revision"] = json!(row.revision);
        current(ctx, "task.update", input)?
    };
    if let Some(want) = row.patch["status"].as_str().filter(|s| *s != "done") {
        task = status(ctx, &task, want)?;
    }
    row.task_key = task["key"].as_str().map(str::to_owned);
    row.revision = task["revision"].as_i64();
    ctx.db.execute(
        "INSERT OR IGNORE INTO import_aliases(project,alias,task) VALUES (?,?,?)",
        params![ctx.project, row.old_key, row.task],
    )?;
    Ok(())
}

// The baseline records only the last imported value of each managed field.
// A local-only edit must not become the next import's idea of the old source.
fn bind(
    ctx: &Request,
    source: &str,
    row: &Row,
    state: &prepare::State,
    finished: bool,
) -> Result<()> {
    let mut base = state
        .prior
        .get(&row.external_id)
        .map_or_else(|| json!({}), |r| r.baseline.clone());
    for (field, v) in row.fields.as_object().ok_or_else(Error::internal)? {
        if !finished && (field == "blocks" || (field == "status" && v == "done")) {
            continue;
        }
        base[field] = v.clone();
    }
    let raw = base.to_string();
    ctx.db.execute("INSERT INTO import_objects(project,source,external_id,task,baseline,fingerprint,revision)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(project,source,external_id)
        DO UPDATE SET baseline=excluded.baseline,fingerprint=excluded.fingerprint,revision=excluded.revision",
        params![ctx.project,source,row.external_id,row.task,raw,digest(&raw),row.revision])?;
    Ok(())
}

pub(super) fn apply(
    ctx: &Request,
    plan: &mut Plan,
    state: &prepare::State,
    limit: usize,
) -> Result<()> {
    let names = plan
        .rows
        .iter()
        .filter(|r| r.accepted())
        .map(|r| r.old_key.clone())
        .collect::<Vec<_>>();
    let reserved = names.iter().map(String::as_str).collect::<HashSet<_>>();
    let mut order = (0..plan.rows.len()).collect::<Vec<_>>();
    order.sort_by_key(|i| {
        let row = &plan.rows[*i];
        prepare::rank(
            row.fields["type"]
                .as_str()
                .or_else(|| state.prior.get(&row.external_id)?.task["type"].as_str()),
        )
    });
    let mut remaining = limit;
    for &i in &order {
        let row = &mut plan.rows[i];
        if row.processed {
            continue;
        }
        if remaining == 0 {
            return Ok(());
        }
        remaining -= 1;
        if matches!(row.status.as_str(), "created" | "updated") {
            write_card(ctx, row, &reserved)?;
            bind(ctx, &plan.source, row, state, false)?;
        }
        row.processed = true;
    }
    // Close children before parents. Previously linked blockers may have to
    // finish first, even if they occur later in the file. The normal QA and
    // dependency gates are still authoritative for imported transitions.
    let mut pending = order
        .into_iter()
        .rev()
        .filter(|&i| {
            let r = &plan.rows[i];
            r.accepted() && r.patch["status"] == "done"
        })
        .collect::<Vec<_>>();
    while !pending.is_empty() {
        let mut blocked = Vec::new();
        for &i in &pending {
            let row = &mut plan.rows[i];
            match status(ctx, &tasks::load(ctx, &row.task)?, "done") {
                Ok(t) => row.revision = t["revision"].as_i64(),
                Err(e) if e.code == "task_blocked" => blocked.push(i),
                Err(e) => return Err(e),
            }
        }
        if pending.len() == blocked.len() {
            return Err(Error::new(
                "task_blocked",
                "Исходные статусы несовместимы с открытыми задачами. Исправьте данные и создайте новый план.",
            ));
        }
        pending = blocked;
    }
    for row in plan
        .rows
        .iter()
        .filter(|r| matches!(r.status.as_str(), "created" | "updated"))
    {
        let baseline = state
            .prior
            .get(&row.external_id)
            .and_then(|v| v.baseline["blocks"].as_array());
        for target in row.patch["blocks"].as_array().into_iter().flatten() {
            if baseline.is_some_and(|links| links.contains(target)) {
                continue;
            }
            let exists:bool=ctx.db.query_row("SELECT EXISTS(SELECT 1 FROM links WHERE project=? AND source=? AND target=? AND kind='blocks')",
                params![ctx.project,row.task,target.as_str()],|r|r.get(0))?;
            if !exists {
                current(
                    ctx,
                    "link.add",
                    json!({"task_id":row.task,"target_id":target,"kind":"blocks"}),
                )?;
            }
        }
        bind(ctx, &plan.source, row, state, true)?;
    }
    plan.done = true;
    Ok(())
}
