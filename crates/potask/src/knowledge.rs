//! The user API orchestrates local authorization and the mTLS bridge. Inbound RPC
//! is intentionally terminal: it can never call the remote service.
use crate::{Fault, Result, internal, knowledge_transport::Transport, storage};
use axum::{Json, Router, extract::State, routing::post};
use potask_ops::bridge::{Frame, KNOWLEDGE, TRACKER, VERSION, identifier};
use potask_store::{KnowledgeTrust, Store};
use serde_json::{Value, json};
use std::{collections::HashSet, path::Path};
use uuid::Uuid;

pub struct Listener(tokio::task::JoinHandle<()>);
impl Drop for Listener {
    fn drop(&mut self) {
        self.0.abort();
    }
}

fn unavailable() -> Fault {
    Fault::new("source_unavailable", "База знаний недоступна")
}
fn hidden() -> Fault {
    Fault::new("not_found", "Объект недоступен")
}
fn exact(v: &Value, fields: &[&str]) -> bool {
    v.as_object()
        .is_some_and(|o| o.len() == fields.len() && fields.iter().all(|k| o.contains_key(*k)))
}
fn positive(v: &Value) -> bool {
    v.as_u64()
        .is_some_and(|n| (1..=9_007_199_254_740_991).contains(&n))
}

pub fn start(root: &Path, store: &Store) -> Result<Option<(Transport, Listener)>> {
    if potask_store::backup::paused(root).map_err(storage)? {
        return Ok(None);
    }
    let Some(t) = Transport::load(root)? else {
        return Ok(None);
    };
    store.knowledge_enable_for(t.epoch()).map_err(storage)?;
    let router = Router::new()
        .route("/bridge/v1", post(incoming))
        .with_state((t.clone(), store.clone()));
    let db = store.clone();
    let listener = t.listen(router, move || disable(&db))?;
    Ok(Some((t, Listener(listener))))
}

pub fn disable(store: &Store) {
    if store.knowledge_disable_attempts().is_err() {
        eprintln!("Не удалось отозвать подтверждения SHARillA. Смените epoch перед включением.");
    }
}

fn trust(t: &Transport, project: &str) -> Result<KnowledgeTrust> {
    if !t.active() {
        return Err(unavailable());
    }
    Ok(KnowledgeTrust {
        installation_id: t.installation_id().to_owned(),
        peer_id: t.peer_id().to_owned(),
        epoch: t.epoch().to_owned(),
        project_id: project.to_owned(),
        space_id: t.space(project).ok_or_else(hidden)?.to_owned(),
    })
}

fn valid_peer_input(op: &str, v: &Value) -> bool {
    let code = || {
        v["pairing_code"]
            .as_str()
            .is_some_and(|s| Uuid::parse_str(s).is_ok())
    };
    let bound = || v["binding_id"].as_str().is_some_and(identifier);
    match op {
        "capabilities" => exact(v, &[]),
        "knowledge.assignment_check" => potask_ops::bridge::assignment_check(v),
        "pair.inspect" => exact(v, &["pairing_code"]) && code(),
        "pair.approve" => {
            exact(
                v,
                &["pairing_code", "binding_id", "remote_name", "expires_at"],
            ) && code()
                && bound()
        }
        "pair.revoke" => {
            exact(v, &["binding_id", "generation"]) && bound() && positive(&v["generation"])
        }
        "task.preview" => {
            exact(v, &["binding_id", "generation", "task_id", "intent"])
                && bound()
                && positive(&v["generation"])
                && v["task_id"].as_str().is_some_and(identifier)
        }
        _ => false,
    }
}

async fn incoming(
    State((t, store)): State<(Transport, Store)>,
    Json(frame): Json<Frame>,
) -> std::result::Result<Json<Frame>, axum::http::StatusCode> {
    let answer = tokio::task::spawn_blocking(move || {
        if frame.version != VERSION {
            return frame.answer("unsupported_version", json!({}));
        }
        let result = trust(&t, &frame.project_id).and_then(|scope| {
            if !frame.valid_request(TRACKER)
                || frame.sender != scope.peer_id
                || frame.recipient != scope.installation_id
                || frame.space_id != scope.space_id
                || !valid_peer_input(&frame.op, &frame.data)
            {
                return Err(hidden());
            }
            if frame.op == "capabilities" {
                let ops = TRACKER
                    .iter()
                    .copied()
                    .filter(|op| *op != "knowledge.assignment_check" || t.drafts())
                    .collect::<Vec<_>>();
                return Ok(json!({"operations":ops}));
            }
            if (frame.op == "knowledge.assignment_check" && !t.drafts())
                || (frame.op == "task.preview" && frame.data["intent"] == "manage" && !t.links())
            {
                return Err(hidden());
            }
            store
                .knowledge_peer(&scope, &frame.op, &frame.data)
                .map_err(storage)
        });
        match result {
            Ok(data) if t.active() => frame.answer("ok", data),
            _ => frame.answer("unavailable", json!({})),
        }
    })
    .await;
    answer
        .map(Json)
        .map_err(|_| axum::http::StatusCode::SERVICE_UNAVAILABLE)
}

// Called inside the same blocking job as the normal project/capability lookup.
// No request to SHARillA is needed to show the collapsed section.
pub fn discover(
    store: &Store,
    t: &Transport,
    token: &str,
    op: &str,
    project: &str,
    data: &mut Value,
) {
    if !t.active()
        || !store
            .call("whoami", token, json!({}))
            .is_ok_and(|who| who["kind"] == "human")
    {
        return;
    }
    if op == "project.list" {
        if let Some(items) = data["items"].as_array_mut() {
            for p in items {
                if p["archived"] == false
                    && let Some(space) = p["id"].as_str().and_then(|id| t.space(id))
                {
                    p["knowledge"] =
                        json!({"origin":t.web_origin(),"peer_id":t.peer_id(),"space_id":space});
                }
            }
        }
    } else if op == "capabilities"
        && t.space(project).is_some()
        && let Ok(projects) = store.call("project.list", token, json!({}))
        && let Some(p) = projects["items"].as_array().and_then(|a| {
            a.iter()
                .find(|p| p["id"] == project && p["archived"] == false)
        })
        && let Some(ops) = data["operations"].as_array_mut()
    {
        for entry in potask_ops::CATALOG
            .iter()
            .filter(|o| o.name.starts_with("knowledge."))
        {
            if entry.name != "knowledge.attest"
                && (entry.name != "knowledge.handoff" || (t.links() && p["role"] != "viewer"))
            {
                ops.push(json!(entry.name));
            }
        }
    }
}

async fn rpc(t: &Transport, scope: &KnowledgeTrust, op: &str, data: Value) -> Result<Value> {
    let req = Frame {
        version: VERSION,
        sender: scope.installation_id.clone(),
        recipient: scope.peer_id.clone(),
        project_id: scope.project_id.clone(),
        space_id: scope.space_id.clone(),
        op: op.to_owned(),
        request_id: Uuid::new_v4().to_string(),
        data,
        result: None,
    };
    if !req.valid_request(KNOWLEDGE) {
        return Err(unavailable());
    }
    let wire = t.call(json!(&req)).await?;
    let resp: Frame = serde_json::from_value(wire).map_err(|_| unavailable())?;
    if !resp.matches(&req) {
        return Err(unavailable());
    }
    match resp.result.as_deref() {
        Some("ok") => Ok(resp.data),
        Some("unavailable") => Err(hidden()),
        Some("revoked") if op != "capabilities" => {
            Err(Fault::new("knowledge_revoked", "Объект недоступен"))
        }
        Some("conflict") => Err(Fault::new(
            "knowledge_conflict",
            "Данные изменились. Обновите список.",
        )),
        _ => Err(unavailable()),
    }
}

fn validate_request(op: &str, input: &Value) -> Result<()> {
    if let Some(key) = input.get("idempotency_key")
        && !key.as_str().is_some_and(|s| Uuid::parse_str(s).is_ok())
    {
        return Err(Fault::input("Нужен UUID повтора"));
    }
    if op == "knowledge.handoff" {
        let link = input.get("link_id").is_some();
        let rev = input.get("link_revision").is_some();
        match input["intent"].as_str() {
            Some("link") if !link && !rev => (),
            Some("unlink") if link && rev => (),
            _ => return Err(Fault::input("Проверьте параметры связи")),
        }
    }
    if let Some(cursor) = input.get("cursor")
        && !cursor.as_str().is_some_and(identifier)
    {
        return Err(Fault::input("Неверный курсор"));
    }
    Ok(())
}

fn request_data(op: &str, auth: &Value, input: &Value) -> Value {
    let mut data = json!({"binding_id":auth["binding_id"],"generation":auth["generation"],"task_id":auth["task_id"]});
    if op == "links.handoff" {
        data["task_revision"] = auth["task_revision"].clone();
    }
    for key in [
        "cursor",
        "link_id",
        "link_revision",
        "revision",
        "assignment_id",
        "intent",
        "idempotency_key",
    ] {
        if let Some(value) = input.get(key) {
            data[key] = value.clone();
        }
    }
    data
}

// Only the knowledge server can attest the page, link and its permissions.
// Independently match the submitted attempt under the current viewer's consent.
// Never pass a proof, worker identity or internal attempt reference to the UI.
fn verified_draft(
    store: &Store,
    scope: &KnowledgeTrust,
    auth: &Value,
    link: &Value,
    draft: &Value,
) -> Option<Value> {
    if !exact(
        draft,
        &[
            "assignment_id",
            "generation",
            "agent_id",
            "attempt_ref",
            "task_revision",
            "status",
            "base_revision",
            "link_id",
            "link_revision",
        ],
    ) || draft["status"] != "review"
        || draft["base_revision"] != link["revision"]
        || draft["link_id"] != link["link_id"]
        || draft["link_revision"] != link["link_revision"]
        || draft["task_revision"] != auth["task_revision"]
    {
        return None;
    }
    let check = json!({
        "mode":"review", "binding_id":auth["binding_id"], "binding_generation":auth["generation"],
        "task_id":auth["task_id"],"task_revision":auth["task_revision"],
        "assignment_id":draft["assignment_id"],"generation":draft["generation"],
        "agent_id":draft["agent_id"],"attempt_ref":draft["attempt_ref"],
    });
    if !potask_ops::bridge::assignment_check(&check) {
        return None;
    }
    let verified = store
        .knowledge_peer(scope, "knowledge.assignment_check", &check)
        .ok()?;
    (verified["status"]=="submitted").then(||json!({
        "assignment_id":verified["assignment_id"], "base_revision":draft["base_revision"], "status":"review",
    }))
}

fn filter_drafts(
    store: &Store,
    scope: &KnowledgeTrust,
    auth: &Value,
    input: &Value,
    mut data: Value,
) -> Result<Value> {
    if input.get("assignment_id").is_some() {
        let draft = verified_draft(store, scope, auth, &data, &data["draft"]).ok_or_else(hidden)?;
        if draft["assignment_id"] != input["assignment_id"] {
            return Err(hidden());
        }
        data.as_object_mut().ok_or_else(hidden)?.remove("draft");
    } else if let Some(items) = data["items"].as_array_mut() {
        if items.len() > 20 {
            return Err(unavailable());
        }
        for item in items {
            if let Some(draft) = item.as_object_mut().and_then(|o| o.remove("draft"))
                && let Some(safe) = verified_draft(store, scope, auth, item, &draft)
            {
                item["draft"] = safe;
            }
        }
    }
    Ok(data)
}

fn public_result(
    op: &str,
    origin: &str,
    auth: &Value,
    input: &Value,
    data: Value,
) -> Result<Value> {
    if ["binding_id", "generation", "task_id"]
        .iter()
        .any(|k| auth[*k] != data[*k])
    {
        return Err(unavailable());
    }
    let path = match op {
        "links.list" => {
            if !exact(
                &data,
                &[
                    "binding_id",
                    "generation",
                    "task_id",
                    "items",
                    "next_cursor",
                ],
            ) {
                return Err(unavailable());
            }
            let items = data["items"].as_array().ok_or_else(unavailable)?;
            let next = &data["next_cursor"];
            if items.len() > 20
                || (!next.is_null()
                    && (!next.as_str().is_some_and(identifier)
                        || next == &input["cursor"]
                        || items.is_empty()))
            {
                return Err(unavailable());
            }
            let mut ids = HashSet::new();
            for item in items {
                let fields: &[&str] = if item.get("draft").is_some() {
                    &[
                        "link_id",
                        "link_revision",
                        "revision",
                        "title",
                        "mode",
                        "draft",
                    ]
                } else {
                    &["link_id", "link_revision", "revision", "title", "mode"]
                };
                if !exact(item, fields)
                    || !item["link_id"]
                        .as_str()
                        .is_some_and(|s| identifier(s) && ids.insert(s))
                    || !positive(&item["revision"])
                    || !positive(&item["link_revision"])
                    || !item["title"].as_str().is_some_and(|s| {
                        !s.trim().is_empty() && s.len() <= 4096 && !s.chars().any(char::is_control)
                    })
                    || !matches!(item["mode"].as_str(), Some("live" | "pinned"))
                {
                    return Err(unavailable());
                }
            }
            return Ok(json!({"items":items,"next_cursor":next,"can_manage":auth["can_manage"]}));
        }
        "links.resolve" => {
            if !exact(
                &data,
                &[
                    "binding_id",
                    "generation",
                    "task_id",
                    "link_id",
                    "link_revision",
                    "revision",
                    "path",
                ],
            ) || ["link_id", "link_revision", "revision"]
                .iter()
                .any(|k| input[*k] != data[*k])
            {
                return Err(hidden());
            }
            let mut path = format!(
                "/integrations/potask/links/{}/{}",
                input["link_id"].as_str().ok_or_else(hidden)?,
                input["revision"]
            );
            if let Some(assignment) = input["assignment_id"].as_str() {
                path.push_str("/drafts/");
                path.push_str(assignment);
            }
            path
        }
        "links.handoff" => {
            if !exact(
                &data,
                &["binding_id", "generation", "task_id", "handoff_id", "path"],
            ) {
                return Err(unavailable());
            }
            let id = data["handoff_id"]
                .as_str()
                .filter(|s| identifier(s))
                .ok_or_else(unavailable)?;
            format!("/integrations/potask/handoffs/{id}")
        }
        _ => return Err(unavailable()),
    };
    if data["path"] != path {
        return Err(unavailable());
    }
    Ok(json!({"url":format!("{origin}{path}")}))
}

pub async fn user(
    store: Store,
    t: Transport,
    op: &'static str,
    token: String,
    input: Value,
) -> Result<Value> {
    validate_request(op, &input)?;
    let scope = trust(&t, input["project_id"].as_str().ok_or_else(hidden)?)?;
    if (op == "knowledge.handoff" && !t.links())
        || ((op == "knowledge.attest" || input.get("assignment_id").is_some()) && !t.drafts())
    {
        return Err(hidden());
    }
    let authorize = || {
        let (db, scope, input, token) =
            (store.clone(), scope.clone(), input.clone(), token.clone());
        async move {
            tokio::task::spawn_blocking(move || db.knowledge_user(&scope, &token, op, &input))
                .await
                .map_err(|_| internal())?
                .map_err(storage)
        }
    };
    let auth = authorize().await?;
    if !t.active() {
        return Err(unavailable());
    }
    let method = match op {
        "knowledge.list" => "links.list",
        "knowledge.open" => "links.resolve",
        "knowledge.handoff" => "links.handoff",
        _ => return Ok(auth),
    };
    let features = rpc(&t, &scope, "capabilities", json!({})).await?;
    if !exact(&features, &["operations"])
        || !features["operations"].as_array().is_some_and(|ops| {
            ops.iter().all(Value::is_string)
                && ops.contains(&json!(method))
                && ops.contains(&json!("pinned"))
        })
    {
        return Err(unavailable());
    }
    if authorize().await? != auth {
        return Err(hidden());
    }
    let drafts = t.drafts()
        && features["operations"]
            .as_array()
            .is_some_and(|ops| ops.contains(&json!("drafts")));
    if input.get("assignment_id").is_some() && !drafts {
        return Err(hidden());
    }
    let mut request = request_data(method, &auth, &input);
    if drafts && method == "links.list" {
        request["include_drafts"] = json!(true);
    }
    let mut data = match rpc(&t, &scope, method, request).await {
        Err(err) if err.code == "knowledge_revoked" => {
            let actor = json!({"binding_id":auth["binding_id"],"generation":auth["generation"]});
            let _ = tokio::task::spawn_blocking(move || {
                store.knowledge_peer(&scope, "pair.revoke", &actor)
            })
            .await;
            return Err(hidden());
        }
        result => result?,
    };
    if method == "links.list" || input.get("assignment_id").is_some() {
        if !drafts
            && data["items"]
                .as_array()
                .is_some_and(|items| items.iter().any(|i| i.get("draft").is_some()))
        {
            return Err(unavailable());
        }
        if drafts {
            let (db, scope, auth, input) =
                (store.clone(), scope.clone(), auth.clone(), input.clone());
            data = tokio::task::spawn_blocking(move || {
                filter_drafts(&db, &scope, &auth, &input, data)
            })
            .await
            .map_err(|_| internal())??;
        }
    }
    if authorize().await? != auth || !t.active() {
        return Err(hidden());
    }
    let mut result = public_result(method, t.web_origin(), &auth, &input, data)?;
    if method == "links.list" && !t.links() {
        result["can_manage"] = json!(false);
    }
    Ok(result)
}
