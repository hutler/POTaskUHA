//! Two-phase Jira CSV transfer. The plan contains only normalized managed
//! fields. Journal progress, cards and aliases commit in the same transaction.
use super::*;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

mod csv_input;
mod prepare;
mod transfer;

const MAX_ROWS: usize = 50_000;
const CONVERTER: &str = "jira-csv-v1";
fn too_large() -> Error {
    Error::new(
        "payload_too_large",
        "Пределы CSV — 50 МиБ, 50 000 записей, 256 колонок.",
    )
}
fn stale() -> Error {
    Error::new(
        "import_stale",
        "После проверки изменились задачи, связи или участники. Постройте новый план.",
    )
}
fn mismatch() -> Error {
    Error::new(
        "import_changed",
        "Не совпадают файл, карта, источник или подтверждение. Постройте новый план.",
    )
}

#[derive(Default, Serialize, Deserialize)]
struct Row {
    line: u64,
    external_id: String,
    old_key: String,
    title: String,
    fields: Value,
    patch: Value,
    task: String,
    task_key: Option<String>,
    revision: Option<i64>,
    status: String,
    reason: Option<String>,
    processed: bool,
    fingerprint: String,
}
impl Row {
    fn accepted(&self) -> bool {
        !matches!(self.status.as_str(), "rejected" | "conflict")
    }
    fn reject(&mut self, reason: &str) {
        self.status = "rejected".into();
        self.reason = Some(reason.into())
    }
    fn conflict(&mut self, reason: &str) {
        self.status = "conflict".into();
        self.reason = Some(reason.into())
    }
    fn view(&self) -> Value {
        json!({"line":self.line,"external_id":self.external_id,"old_key":self.old_key,
            "title":self.title,"status":self.status,"reason":self.reason,"processed":self.processed,
            "task_id":self.task_key.as_ref().map(|_|&self.task),"task_key":self.task_key,
            "revision":self.revision,"fingerprint":self.fingerprint})
    }
}
#[derive(Serialize, Deserialize)]
struct Plan {
    plan_id: String,
    source: String,
    mapping: Value,
    file_hash: String,
    mapping_hash: String,
    converter: String,
    confirmation: String,
    guard: String,
    rows: Vec<Row>,
    ignored_columns: Vec<String>,
    link_issues: Vec<Value>,
    done: bool,
}
impl Plan {
    fn view(&self) -> Value {
        let mut counts = json!({"total":self.rows.len(),"created":0,"updated":0,"unchanged":0,
            "conflict":0,"rejected":0,"parents":0,"links":0,"skipped_links":self.link_issues.len(),"processed":0});
        let mut result = Vec::with_capacity(self.rows.len());
        for row in &self.rows {
            let key = &row.status;
            counts[key] = json!(counts[key].as_u64().unwrap_or_default() + 1);
            if row.processed {
                counts["processed"] = json!(counts["processed"].as_u64().unwrap() + 1)
            }
            if row.accepted() {
                if row.fields["parent_id"].is_string() {
                    counts["parents"] = json!(counts["parents"].as_u64().unwrap() + 1)
                }
                if let Some(links) = row.fields["blocks"].as_array() {
                    counts["links"] = json!(counts["links"].as_u64().unwrap() + links.len() as u64)
                }
            }
            result.push(row.view());
        }
        json!({"plan_id":self.plan_id,"source":self.source,"mapping":self.mapping,
            "confirmation":self.confirmation,"done":self.done,"counts":counts,"rows":result,
            "report":{"file_hash":self.file_hash,"mapping_hash":self.mapping_hash,"converter":self.converter,
               "boundaries":["Комментарии и обсуждения не переносятся.","Вложения и содержимое файлов не переносятся.",
                    "История Jira, произвольные поля и отсутствующие в CSV данные не переносятся.",
                    "Из связей переносятся родитель и исходящие блокировки. Существующие блокировки не удаляются."],
               "ignored_columns":self.ignored_columns,"link_issues":self.link_issues}})
    }
}
fn load(ctx: &Request) -> Result<Plan> {
    let data: String = ctx.db.query_row(
        "SELECT data FROM import_plans WHERE project=? AND id=?",
        params![ctx.project, text(ctx.input, "plan_id")?],
        |r| r.get(0),
    )?;
    Ok(serde_json::from_str(&data)?)
}

pub(super) fn execute(ctx: &Request) -> Result<Value> {
    if ctx.actor.owner.is_some() || ctx.actor.role != "owner" {
        return Err(Error::forbidden());
    }
    if ctx.op == "import.get" {
        return Ok(load(ctx)?.view());
    }
    let body = ctx.input["csv"]
        .as_str()
        .ok_or_else(|| Error::invalid("Укажите текст CSV."))?;
    if body.len() > 50 * 1024 * 1024 {
        return Err(too_large());
    }
    let source = text(ctx.input, "source")?;
    if source.len() > 128 || source.chars().any(char::is_control) || ctx.input["source"] != source {
        return Err(Error::invalid("Проверьте идентификатор источника."));
    }
    let mapping = &ctx.input["mapping"];
    let file_hash = digest(body);
    let mapping_hash = digest(&mapping.to_string());
    if ctx.op == "import.plan" {
        let state = prepare::State::read(ctx, source)?;
        let (rows, ignored_columns) = csv_input::read(body, mapping, &state.members)?;
        let mut plan = Plan {
            plan_id: uid(),
            source: source.into(),
            mapping: mapping.clone(),
            file_hash,
            mapping_hash,
            converter: CONVERTER.into(),
            confirmation: String::new(),
            guard: String::new(),
            rows,
            ignored_columns,
            link_issues: Vec::new(),
            done: false,
        };
        prepare::build(&mut plan, &state);
        plan.guard = state.guard(&plan.rows);
        plan.confirmation = digest(
            &json!([
                ctx.project,
                plan.plan_id,
                source,
                plan.file_hash,
                plan.mapping_hash,
                CONVERTER,
                plan.guard
            ])
            .to_string(),
        );
        ctx.db.execute(
            "INSERT INTO import_plans(id,project,actor,created_at,data) VALUES(?,?,?,?,?)",
            params![
                plan.plan_id,
                ctx.project,
                ctx.actor.id,
                timestamp(),
                serde_json::to_string(&plan)?
            ],
        )?;
        return Ok(plan.view());
    }
    if ctx.op != "import.apply" {
        return Err(Error::missing());
    }
    let mut plan = load(ctx)?;
    if plan.converter != CONVERTER
        || plan.source != source
        || plan.file_hash != file_hash
        || plan.mapping_hash != mapping_hash
        || plan.confirmation != ctx.input["confirmation"]
    {
        return Err(mismatch());
    }
    let limit =
        ctx.input
            .get("limit")
            .map_or(Some(MAX_ROWS as u64), Value::as_u64)
            .filter(|n| (1..=MAX_ROWS as u64).contains(n))
            .ok_or_else(|| Error::invalid("Размер порции от 1 до 50000 строк."))? as usize;
    if !plan.done {
        let state = prepare::State::read(ctx, source)?;
        if state.guard(&plan.rows) != plan.guard {
            return Err(stale());
        }
        transfer::apply(ctx, &mut plan, &state, limit)?;
        if !plan.done {
            plan.guard = prepare::State::read(ctx, source)?.guard(&plan.rows)
        }
        ctx.db.execute(
            "UPDATE import_plans SET data=? WHERE project=? AND id=?",
            params![serde_json::to_string(&plan)?, ctx.project, plan.plan_id],
        )?;
        ctx.audit(
            None,
            json!({"processed":plan.rows.iter().filter(|r|r.processed).count(),"done":plan.done}),
        )?;
    }
    Ok(plan.view())
}
