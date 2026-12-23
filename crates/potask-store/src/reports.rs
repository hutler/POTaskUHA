//! CI evidence is advisory. Only a QA verdict can record a passed check.
use super::*;
use quality::Cycle;

fn label<'a>(input: &'a Value, key: &str) -> Result<&'a str> {
    let value = text(input, key)?;
    if value.chars().count() > 128 || value.chars().any(char::is_control) {
        return Err(Error::invalid(&format!(
            "Укажите {key} одной строкой до 128 символов."
        )));
    }
    Ok(value)
}

fn count(input: &Value, key: &str) -> Result<i64> {
    input[key]
        .as_i64()
        .filter(|n| (0..=1_000_000_000).contains(n))
        .ok_or_else(|| Error::invalid(&format!("Проверьте счётчик {key}.")))
}

fn import(ctx: &Request, task: &str, cycle: &Cycle) -> Result<bool> {
    let v = ctx.input;
    let sha = text(v, "sha256")?;
    if sha.len() != 64 || !sha.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err(Error::invalid("Укажите SHA-256 проверенного пакета."));
    }
    if cycle.id != text(v, "cycle_id")?
        || cycle.candidate != text(v, "candidate_id")?
        || !sha.eq_ignore_ascii_case(text(&cycle.snapshot["package"], "sha256")?)
    {
        return Err(Error::new(
            "qa_conflict",
            "Проверьте цикл QA, пакет и SHA-256.",
        ));
    }
    quality::recheck(ctx, task, cycle)?;
    let run = label(v, "ci_run")?;
    let suite = label(v, "suite")?;
    let passed = count(v, "passed")?;
    let failed = count(v, "failed")?;
    let skipped = v
        .get("skipped")
        .map(|_| count(v, "skipped"))
        .transpose()?
        .unwrap_or(0);
    if passed + failed == 0 || text(v, "result")? != if failed == 0 { "passed" } else { "failed" } {
        return Err(Error::invalid(
            "Итог CI должен совпадать со счётчиками выполненных тестов.",
        ));
    }
    // Store::call serializes writers. A retry with a new HTTP key is still
    // the same CI delivery, never a replacement of the original evidence.
    let prior = ctx
        .db
        .query_row(
            "SELECT passed,failed,skipped FROM qa_reports WHERE cycle=? AND ci_run=? AND suite=?",
            params![cycle.id, run, suite],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, i64>(2)?,
                ))
            },
        )
        .optional()?;
    if let Some(totals) = prior {
        return if totals == (passed, failed, skipped) {
            Ok(true)
        } else {
            Err(Error::new(
                "qa_conflict",
                "У этого прогона и набора тестов уже есть другой результат.",
            ))
        };
    }
    ctx.db.execute(
        "INSERT INTO qa_reports(id,cycle,ci_run,suite,passed,failed,skipped,importer,created_at)
         VALUES(?,?,?,?,?,?,?,?,?)",
        params![
            uid(),
            cycle.id,
            run,
            suite,
            passed,
            failed,
            skipped,
            ctx.actor.id,
            timestamp()
        ],
    )?;
    // Task history can outlive access to the build. Do not copy evidence there.
    ctx.audit(Some(task), json!({"imported":true}))?;
    Ok(false)
}

fn recent(ctx: &Request, cycle: &Cycle) -> Result<Vec<Value>> {
    let mut statement = ctx.db.prepare(
        "SELECT r.id,r.ci_run,r.suite,r.passed,r.failed,r.skipped,r.created_at,u.username
         FROM qa_reports r JOIN users u ON u.id=r.importer
         WHERE r.cycle=? ORDER BY r.rowid DESC LIMIT 50",
    )?;
    let rows = statement.query_map([&cycle.id], |r| {
        let failed = r.get::<_,i64>(4)?;
        Ok(json!({
            "id":r.get::<_,String>(0)?, "ci_run":r.get::<_,String>(1)?, "suite":r.get::<_,String>(2)?,
            "passed":r.get::<_,i64>(3)?, "failed":failed, "skipped":r.get::<_,i64>(5)?,
            "result":if failed == 0 {"passed"} else {"failed"},
            "created_at":r.get::<_,String>(6)?, "importer":r.get::<_,String>(7)?,
            "cycle_id":cycle.id,"candidate_id":cycle.candidate,"sha256":cycle.snapshot["package"]["sha256"]
        }))
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

// Delegation re-evaluates this snapshot when resolving a proposal's evidence.
pub(super) fn facts(ctx: &Request, task: &str) -> Result<Vec<Value>> {
    if ctx.actor.allows("qa.assist")
        && let Some(cycle) = quality::visible_cycle(ctx, task)?
    {
        return recent(ctx, &cycle);
    }
    Ok(Vec::new())
}

fn archive(ctx: &Request, task: &str, id: &str) -> Result<Cycle> {
    let (candidate, raw): (String, String) = ctx.db.query_row(
        "SELECT candidate,snapshot FROM qa_cycles WHERE project=? AND task=? AND id=?",
        params![ctx.project, task, id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    if quality::package_for_reader(ctx, task, &candidate)?.is_none() {
        return Err(Error::missing());
    }
    Ok(Cycle {
        id: id.into(),
        candidate,
        snapshot: serde_json::from_str(&raw)?,
    })
}

fn advise(ctx: &Request, t: &Value, cycle: &Cycle, out: &mut Value) -> Result<()> {
    let profile = t["qa_profile"].as_str().unwrap_or("standard");
    let mut statement = ctx
        .db
        .prepare("SELECT kind FROM qa_checks WHERE cycle=? AND result='passed'")?;
    let completed = statement
        .query_map([&cycle.id], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut missing = vec![];
    let mut tips = vec![];
    // Never interpolate external CI text into instructions.
    if out["failed_reports"] != 0 {
        tips.push(
            "В истории CI есть ошибки. Сверьте прогоны и воспроизведите сбой на выбранном пакете.",
        );
    }
    if t["blocked"] == true {
        tips.push("Проверьте блокировки задачи до завершения QA.");
    }
    for &kind in quality::requirements(profile)? {
        if completed.iter().any(|k| k == kind) {
            continue;
        }
        missing.push(kind);
        tips.push(match kind {
            "automation" if out["report_count"] == 0 => "Запустите автотесты и сверьте SHA-256 проверенного пакета.",
            "automation" => "Передайте отчёт CI на проверку QA. Загрузка отчёта сама по себе не подтверждает автотест.",
            "gpu" => "Проверьте изображение на реальном GPU и укажите устройство и графический API. NullRHI для этого недостаточно.",
            "regression" => "Повторите исходный сценарий сбоя на выбранном пакете.",
            _ => "Выполните сценарий вручную и зафиксируйте фактическое поведение."
        });
    }
    out["missing_checks"] = json!(missing);
    out["suggestions"] = json!(tips);
    Ok(())
}

pub(super) fn replay(ctx: &Request, data: Value) -> Result<Value> {
    // Re-check the saved package's sources, even when it is no longer active.
    quality::replay(ctx, data)
}

pub(super) fn execute(ctx: &Request) -> Result<Value> {
    if !ctx.actor.allows("qa.get") || !ctx.actor.allows("task.evidence") {
        return Err(Error::forbidden());
    }
    let task = tasks::resolve(ctx, text(ctx.input, "task_id")?)?;
    let t = tasks::load(ctx, &task)?;
    let active = quality::visible_cycle(ctx, &task)?;
    let mut current =
        t["status"] == "in_review" && t["archived"] != true && t["qa_required"] == true;
    let mut out = json!({"task_id":task,"revision":t["revision"],"reports":[],
        "report_count":0,"failed_reports":0,"missing_checks":[],"suggestions":[]});
    let selected = match ctx.op {
        "qa.import_report" => {
            revision(
                ctx.input,
                t["revision"].as_i64().ok_or_else(Error::internal)?,
            )?;
            if !current {
                return Err(Error::invalid(
                    "Импорт доступен только на этапе проверки QA.",
                ));
            }
            let cycle = active.as_ref().ok_or_else(Error::missing)?;
            out["duplicate"] = json!(import(ctx, &task, cycle)?);
            active
        }
        "qa.assist" if ctx.input.get("cycle_id").is_some() => {
            let id = text(ctx.input, "cycle_id")?;
            current &= active.as_ref().is_some_and(|c| c.id == id);
            Some(archive(ctx, &task, id)?)
        }
        "qa.assist" => active,
        _ => return Err(Error::missing()),
    };
    if let Some(cycle) = selected {
        out["cycle_id"] = json!(cycle.id);
        out["candidate_id"] = json!(cycle.candidate);
        out["sha256"] = cycle.snapshot["package"]["sha256"].clone();
        if ctx.actor.allows("qa.assist") {
            let (total, failed): (i64, i64) = ctx.db.query_row(
                "SELECT count(*),count(*) FILTER(WHERE failed>0) FROM qa_reports WHERE cycle=?",
                [&cycle.id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            out["report_count"] = json!(total);
            out["failed_reports"] = json!(failed);
            out["reports"] = json!(recent(ctx, &cycle)?);
            if current {
                advise(ctx, &t, &cycle, &mut out)?;
            }
        }
    }
    Ok(out)
}
