//! Tide runs inside project.create's transaction, with one receipt for the
//! complete project. Only local operations and server-defined inputs run here.
use super::*;

pub(super) fn seed(ctx: &Request) -> Result<()> {
    if ctx.actor.role != "owner" || ctx.actor.owner.is_some() || ctx.actor.archived {
        return Err(Error::forbidden());
    }
    let call = |op: &str, mut input: Value| -> Result<Value> {
        if !ctx.actor.allows(op) {
            return Err(Error::forbidden());
        }
        input["request_id"] = ctx.input["request_id"].clone();
        Request {
            actor: ctx.actor.clone(),
            op,
            input: &input,
            ..*ctx
        }
        .dispatch()
    };
    let today = Utc::now().date_naive();
    let day = |offset| (today + chrono::Duration::days(offset)).to_string();
    let version = "Tide 0.1";
    call("version.create", json!({"name":version}))?;
    let team = |name: &str, sprint: &str, goal: &str| -> Result<Value> {
        let team = call("team.create", json!({"name":name}))?;
        let plan = call(
            "sprint.create",
            json!({
                "team_id":team["id"], "name":sprint, "goal":goal,
                "start_date":day(-3), "end_date":day(10)
            }),
        )?;
        call(
            "sprint.start",
            json!({
                "sprint_id":plan["id"], "expected_revision":plan["revision"]
            }),
        )
    };
    let art = team("Окружение", "Бухта", "Подготовить порт к ночному заходу")?;
    let gameplay = team("Геймплей", "Навигация", "Провести корабль к причалу")?;

    let task = |sprint: &Value, start, end, mut fields: Value| -> Result<Value> {
        fields["team_id"] = sprint["team_id"].clone();
        fields["version"] = json!(version);
        fields["start_date"] = json!(day(start));
        fields["due_date"] = json!(day(end));
        if fields.get("labels").is_none() {
            fields["labels"] = json!(["demo"]);
        }
        call("task.create", fields)
    };
    let schedule = |task: &Value, sprint: &Value, status: &str| -> Result<()> {
        call(
            "task.move",
            json!({
                "task_id":task["id"], "task_revision":task["revision"], "status":status,
                "sprint_id":sprint["id"], "expected_revision":planning::board_revision(ctx)?
            }),
        )?;
        Ok(())
    };
    let harbor = task(
        &art,
        -3,
        10,
        json!({
            "type":"epic", "title":"Ночная бухта"
        }),
    )?;
    let voyage = task(
        &gameplay,
        -3,
        14,
        json!({
            "type":"epic", "title":"Первый заход в порт"
        }),
    )?;
    let pier = task(
        &art,
        -3,
        -1,
        json!({
            "title":"Расставить причалы и сигнальные огни", "parent_id":harbor["id"]
        }),
    )?;
    schedule(&pier, &art, "done")?;
    let light = task(
        &art,
        -2,
        4,
        json!({
            "title":"Настроить луч маяка в тумане", "parent_id":harbor["id"],
            "description":"Сделать вход в бухту видимым с палубы при низкой облачности.",
            "priority":"high", "estimate":3
        }),
    )?;
    schedule(&light, &art, "in_progress")?;
    let bug = task(
        &gameplay,
        -1,
        2,
        json!({
            "type":"bug", "title":"Компас теряет цель после загрузки", "parent_id":voyage["id"],
            "labels":["demo","demo-qa"], "platform":"Win64", "qa_required":true,
            "steps":"Отметить маяк, сохранить игру и загрузить сохранение.",
            "expected":"Стрелка указывает на маяк.", "actual":"Стрелка указывает на север.",
            "priority":"high"
        }),
    )?;
    schedule(&bug, &gameplay, "todo")?;
    // The owner can select a manual candidate but cannot issue a QA verdict.
    // A replacement and two comments show the history without impersonation.
    let mut revision = bug["revision"].clone();
    for (name, body) in [
        (
            "Демо Tide r1",
            "Демо QA · На r1 стрелка сбивается после загрузки у причала.",
        ),
        (
            "Демо Tide r2",
            "Демо QA · Для r2 повторить загрузку у причала и в открытом море.",
        ),
    ] {
        let package = call(
            "package.create",
            json!({
                "name":name, "platform":"Win64", "sha256":digest(name), "size":name.len()
            }),
        )?;
        let qa = call(
            "qa.select",
            json!({
                "task_id":bug["id"], "candidate_id":package["id"], "expected_revision":revision
            }),
        )?;
        revision = qa["revision"].clone();
        call("comment.add", json!({"task_id":bug["id"], "body":body}))?;
    }
    let route = task(
        &gameplay,
        2,
        8,
        json!({
            "type":"story", "title":"Провести корабль по световым ориентирам",
            "parent_id":voyage["id"], "estimate":5
        }),
    )?;
    schedule(&route, &gameplay, "todo")?;
    task(
        &art,
        7,
        10,
        json!({
            "title":"Проверить видимость огней с палубы", "parent_id":harbor["id"],
            "labels":["demo","demo-agent"],
            "description":"Демо · Пример поручения агенту. Сравнить видимость маяка и огней причала в тумане.\n\nПредложение агента. Разнести вспышки на две секунды и проверить заход со стороны рифа.\n\nЭто учебный текст. Агент не запускался, изменения не применены."
        }),
    )?;
    let storm = task(
        &gameplay,
        7,
        14,
        json!({
            "title":"Добавить штормовой заход в порт", "parent_id":voyage["id"]
        }),
    )?;
    for (source, target) in [(&pier, &light), (&light, &route), (&route, &storm)] {
        call(
            "link.add",
            json!({
                "task_id":source["id"], "target_id":target["id"], "kind":"blocks"
            }),
        )?;
    }
    Ok(())
}
