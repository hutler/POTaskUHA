use super::*;

pub(super) struct Existing {
    pub task: Value,
    pub baseline: Value,
}
pub(super) struct State {
    pub members: HashSet<String>,
    pub prior: HashMap<String, Existing>,
    keys: HashMap<String, String>,
    aliases: HashMap<String, String>,
    edges: HashMap<String, Vec<String>>,
    // Include native children/blockers outside this particular export.
    relations: BTreeMap<String, (Option<String>, bool, i64)>,
}
impl State {
    pub fn read(ctx: &Request, source: &str) -> Result<Self> {
        let (db, p) = (ctx.db, ctx.project);
        let members = db
            .prepare("SELECT user_id FROM members WHERE project=?")?
            .query_map([p], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        let relations = db
            .prepare("SELECT id,parent,status='done',revision FROM tasks WHERE project=?")?
            .query_map([p], |r| Ok((r.get(0)?, (r.get(1)?, r.get(2)?, r.get(3)?))))?
            .collect::<rusqlite::Result<_>>()?;
        let aliases: HashMap<String, String> = db
            .prepare("SELECT alias,task FROM import_aliases WHERE project=?")?
            .query_map([p], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?;
        let mut keys: HashMap<String, String> = db
            .prepare("SELECT key,id FROM tasks WHERE project=?")?
            .query_map([p], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?;
        keys.extend(aliases.clone());
        let mut edges: HashMap<String, Vec<String>> = HashMap::new();
        let mut stmt=db.prepare("SELECT source,target FROM links WHERE project=? AND kind='blocks' ORDER BY source,target")?;
        for pair in stmt.query_map([p], |r| Ok((r.get(0)?, r.get(1)?)))? {
            let (src, dst) = pair?;
            edges.entry(src).or_default().push(dst);
        }
        let mut prior = HashMap::new();
        let mut stmt=db.prepare("SELECT t.id,t.key,t.kind,t.status,t.revision,t.archived,t.fields,0,o.external_id,o.baseline
           FROM import_objects o JOIN tasks t ON t.project=o.project AND t.id=o.task WHERE o.project=? AND o.source=?")?;
        let rows = stmt.query_map(params![p, source], |r| {
            Ok((
                tasks::task_row(r)?,
                r.get::<_, String>(8)?,
                r.get::<_, String>(9)?,
            ))
        })?;
        for row in rows {
            let (task, id, raw) = row?;
            let baseline = serde_json::from_str(&raw)?;
            prior.insert(id, Existing { task, baseline });
        }
        Ok(Self {
            members,
            prior,
            keys,
            aliases,
            edges,
            relations,
        })
    }

    // Only affected task revisions, source bindings, relationships and member
    // identities are pinned. Editing an unrelated task does not void a plan.
    pub fn guard(&self, rows: &[Row]) -> String {
        let mut h = Sha256::new();
        let mut ids = HashSet::new();
        for row in rows.iter().filter(|r| r.accepted()) {
            ids.insert(row.task.as_str());
            if let Some(parent) = row.fields["parent_id"].as_str() {
                ids.insert(parent);
            }
            for item in row.fields["blocks"].as_array().into_iter().flatten() {
                if let Some(id) = item.as_str() {
                    ids.insert(id);
                }
            }
            let member = row.fields["assignee_id"]
                .as_str()
                .map(|id| self.members.contains(id));
            h.update(
                json!([
                    row.external_id,
                    self.prior.get(&row.external_id).map(|p| &p.task["id"]),
                    self.keys.get(&row.old_key),
                    member
                ])
                .to_string(),
            );
        }
        let snapshot = self
            .prior
            .iter()
            .filter(|(_, r)| ids.contains(r.task["id"].as_str().unwrap_or("")))
            .map(|(key, r)| (key, (&r.task["revision"], &r.baseline)))
            .collect::<BTreeMap<_, _>>();
        h.update(serde_json::to_vec(&snapshot).unwrap());
        for (src, targets) in self.edges.iter().collect::<BTreeMap<_, _>>() {
            if ids.contains(src.as_str()) || targets.iter().any(|id| ids.contains(id.as_str())) {
                h.update(json!([src, targets, self.relations.get(src)]).to_string());
            }
        }
        for (id, (parent, _, revision)) in &self.relations {
            if parent.as_deref().is_some_and(|p| ids.contains(p)) {
                h.update(json!([id, parent, revision]).to_string());
            }
        }
        format!("{:x}", h.finalize())
    }
}

fn compare(row: &mut Row, prior: Option<&Existing>) {
    row.patch = json!({});
    let Some(prior) = prior else {
        row.status = "created".into();
        row.patch = row.fields.clone();
        return;
    };
    let local = &prior.task;
    let base = &prior.baseline;
    row.status = "unchanged".into();
    for (field, new) in row.fields.as_object().unwrap() {
        if base.get(field) == Some(new) {
            continue;
        }
        let current = &local[field];
        if field == "type" && new != current {
            row.conflict("Изменить тип существующей задачи нельзя.");
            return;
        }
        if !matches!(field.as_str(), "old_key" | "blocks") && current != new {
            let unchanged = base.get(field).map_or_else(
                || {
                    current.is_null()
                        || (field == "priority" && current == "medium")
                        || (field == "status" && current == "todo")
                },
                |b| b == current,
            );
            if !unchanged {
                row.conflict(&format!("Локальная и входящая правки поля {field}."));
                return;
            }
            if field == "status" && new == "done" && local["qa_required"] == true {
                row.conflict("Для завершения необходим вердикт QA.");
                return;
            }
            if field == "status"
                && new == "done"
                && local["block_reason"]
                    .as_str()
                    .is_some_and(|v| !v.trim().is_empty())
            {
                row.conflict("Сначала устраните ручную блокировку.");
                return;
            }
        }
        row.status = "updated".into();
        if field == "blocks" || (field != "old_key" && field != "type" && new != current) {
            row.patch[field] = new.clone();
        }
    }
}

fn reaches(edges: &HashMap<String, Vec<String>>, src: &str, dst: &str) -> bool {
    let mut stack = vec![src];
    let mut seen = HashSet::new();
    while let Some(node) = stack.pop() {
        if node == dst {
            return true;
        }
        if seen.insert(node)
            && let Some(next) = edges.get(node)
        {
            stack.extend(next.iter().map(String::as_str));
        }
    }
    false
}

fn problem(issues: &mut Vec<Value>, line: u64, target: &str, reason: &str) {
    issues.push(json!({"line":line,"target":target,"reason":reason}));
}

// Find tasks whose requested completion is incompatible with a remaining
// open child or an existing blocker. Propagate through the dependency graph
// without relying on CSV order. A rejected new parent cannot receive children.
fn completions(plan: &mut Plan, state: &State, available: &mut HashSet<String>) -> HashSet<String> {
    let mut closed = HashSet::new();
    let mut parents = HashMap::new();
    for (id, (parent, done, _)) in &state.relations {
        if *done {
            closed.insert(id.clone());
        }
        if let Some(p) = parent {
            parents.insert(id.clone(), p.clone());
        }
    }
    let mut closing = HashMap::new();
    for (i, row) in plan.rows.iter().enumerate().filter(|(_, r)| r.accepted()) {
        if row.patch["status"] == "done" {
            closing.insert(row.task.clone(), i);
            closed.insert(row.task.clone());
        } else if row.patch["status"].is_string() {
            closed.remove(&row.task);
        }
        if let Some(parent) = row.patch.get("parent_id") {
            if let Some(p) = parent.as_str() {
                parents.insert(row.task.clone(), p.to_owned());
            } else {
                parents.remove(&row.task);
            }
        }
    }
    let mut open = state
        .relations
        .keys()
        .chain(available.iter())
        .filter(|id| !closed.contains(*id))
        .cloned()
        .collect::<Vec<_>>();
    while let Some(source) = open.pop() {
        let targets = state
            .edges
            .get(&source)
            .into_iter()
            .flatten()
            .chain(parents.get(&source));
        for id in targets {
            if let Some(i) = closing.remove(id) {
                closed.remove(id);
                open.push(id.clone());
                let row = &mut plan.rows[i];
                let reason =
                    "Нельзя завершить задачу при открытом дочернем элементе или блокировке.";
                if row.status == "created" {
                    row.reject(reason);
                    available.remove(id);
                } else {
                    row.conflict(reason);
                }
            }
        }
    }
    closed
}

pub(super) fn build(plan: &mut Plan, state: &State) {
    let mut by_id = HashMap::new();
    let mut by_key = HashMap::new();
    let mut kinds = HashMap::new();
    let mut closed = HashSet::new();
    let mut available = HashSet::new();
    for (ext, previous) in &state.prior {
        let t = &previous.task;
        let id = t["id"].as_str().unwrap().to_owned();
        if t["archived"] == true {
            continue;
        }
        available.insert(id.clone());
        by_id.insert(ext.clone(), id.clone());
        kinds.insert(id.clone(), t["type"].as_str().unwrap().to_owned());
        if t["status"] == "done" {
            closed.insert(id);
        }
    }
    for (alias, id) in &state.aliases {
        if available.contains(id) {
            by_key.insert(alias.clone(), id.clone());
        }
    }
    for row in &mut plan.rows {
        if !row.accepted() {
            continue;
        }
        let previous = state.prior.get(&row.external_id);
        if let Some(stored) = previous {
            let t = &stored.task;
            row.task = t["id"].as_str().unwrap().to_owned();
            row.task_key = t["key"].as_str().map(str::to_owned);
            row.revision = t["revision"].as_i64();
            if t["archived"] == true {
                row.conflict("Задача находится в архиве.");
                continue;
            }
        }
        if state
            .keys
            .get(&row.old_key)
            .is_some_and(|id| id != &row.task)
        {
            row.reject("Прежний ключ занят другой задачей.");
            continue;
        }
        let kind = row.fields["type"].as_str().unwrap_or("task");
        kinds
            .entry(row.task.clone())
            .or_insert_with(|| kind.to_owned());
        by_id.insert(row.external_id.clone(), row.task.clone());
        by_key.insert(row.old_key.clone(), row.task.clone());
    }
    let resolve = |reference: &str| match (
        by_id.get(reference),
        by_key.get(&reference.to_ascii_uppercase()),
    ) {
        (Some(id), Some(alias)) if id != alias => None,
        (a, b) => a.or(b),
    };
    let mut original_refs = HashMap::new();
    let mut graph = state.edges.clone();
    // An epic precedes its stories even when the file lists children first.
    let mut order = (0..plan.rows.len()).collect::<Vec<_>>();
    order.sort_by_key(|i| rank(kinds.get(&plan.rows[*i].task).map(String::as_str)));
    let mut parent_refs = HashMap::new();
    for &index in &order {
        let row = &mut plan.rows[index];
        if !row.accepted() {
            continue;
        }
        let kind = kinds[&row.task].as_str();
        let prior = state.prior.get(&row.external_id);
        if let Some(target) = row.fields["parent_id"].as_str() {
            let parent = resolve(target);
            let valid = parent.is_some_and(|id| {
                available.contains(id)
                    && potask_domain::valid_parent(kind, kinds.get(id).map(String::as_str))
                    && (!closed.contains(id)
                        || prior.is_some_and(|prev| prev.task["parent_id"] == *id))
            });
            if !valid {
                let msg = "Отсутствует или недопустим родитель.";
                problem(&mut plan.link_issues, row.line, target, msg);
                row.reject(msg);
                continue;
            }
            parent_refs.insert(row.line, target.to_owned());
            row.fields["parent_id"] = json!(parent.unwrap());
        } else if kind == "subtask" && (prior.is_none() || row.fields.get("parent_id").is_some()) {
            row.reject("Для подзадачи требуется родитель.");
            continue;
        }
        if let Some(raw) = row.fields["blocks"].as_array() {
            let mut ids = BTreeSet::new();
            for reference in raw.iter().filter_map(Value::as_str) {
                if let Some(id) = resolve(reference) {
                    original_refs.insert((row.line, id.clone()), reference.to_owned());
                    ids.insert(id.clone());
                } else {
                    problem(
                        &mut plan.link_issues,
                        row.line,
                        reference,
                        "Цель блокировки не найдена или неоднозначна.",
                    )
                }
            }
            row.fields["blocks"] = json!(ids);
        }
        compare(row, prior);
        if row.accepted() {
            if row.patch["status"].as_str().is_some_and(|s| s != "done") {
                closed.remove(&row.task);
            }
            available.insert(row.task.clone());
        }
    }
    let final_closed = completions(plan, state, &mut available);
    for index in order {
        let row = &mut plan.rows[index];
        if row.accepted()
            && row.fields["parent_id"]
                .as_str()
                .is_some_and(|id| !available.contains(id))
        {
            let msg = "Строка родителя отклонена.";
            problem(
                &mut plan.link_issues,
                row.line,
                &parent_refs[&row.line],
                msg,
            );
            if row.status == "created" {
                available.remove(&row.task);
            }
            row.reject(msg);
        }
    }
    for row in plan.rows.iter_mut().filter(|r| r.accepted()) {
        if let Some(raw) = row.fields["blocks"].as_array() {
            let mut targets = Vec::new();
            for id in raw.iter().filter_map(Value::as_str) {
                let reason = if !available.contains(id) {
                    Some("Связанная строка отклонена.")
                } else if final_closed.contains(id)
                    && !final_closed.contains(&row.task)
                    && !state
                        .edges
                        .get(&row.task)
                        .is_some_and(|links| links.iter().any(|target| target == id))
                {
                    Some("Открытая задача не может блокировать завершённую.")
                } else if reaches(&graph, id, &row.task) {
                    Some("Связь образует цикл.")
                } else {
                    None
                };
                if let Some(reason) = reason {
                    let reference = &original_refs[&(row.line, id.to_owned())];
                    problem(&mut plan.link_issues, row.line, reference, reason);
                    continue;
                }
                targets.push(id.to_owned());
                graph
                    .entry(row.task.clone())
                    .or_default()
                    .push(id.to_owned());
            }
            row.fields["blocks"] = json!(targets);
            compare(row, state.prior.get(&row.external_id));
        }
        row.fingerprint = digest(&row.fields.to_string());
    }
}

pub(super) fn rank(kind: Option<&str>) -> u8 {
    match kind {
        Some("epic") => 0,
        Some("subtask") => 2,
        _ => 1,
    }
}
