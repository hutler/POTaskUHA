use crate::{Fault, Result, assets, internal, storage};
use axum::{
    Json, Router,
    body::{Body, to_bytes},
    extract::{Query, Request, State},
    http::{HeaderMap, HeaderValue, StatusCode, header::*},
    response::{
        IntoResponse, Response,
        sse::{Event, KeepAlive, Sse},
    },
};
use base64::{Engine, engine::general_purpose::STANDARD};
use potask_ops::{Operation, envelope, route};
use potask_store::Store;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::{convert::Infallible, time::Duration};
use tokio::sync::{mpsc, watch};
use uuid::Uuid;

#[derive(Clone)]
struct Server {
    store: Store,
    psina: Option<crate::psina::Supervisor>,
    knowledge: Option<crate::knowledge_transport::Transport>,
    changes: watch::Sender<()>,
}

pub fn router(
    store: Store,
    knowledge: Option<crate::knowledge_transport::Transport>,
    psina: Option<crate::psina::Supervisor>,
) -> Router {
    let server = Server {
        store,
        psina,
        knowledge,
        changes: watch::channel(()).0,
    };
    let worker = server.clone();
    tokio::spawn(async move {
        let mut refresh_at = tokio::time::Instant::now();
        loop {
            let store = worker.store.clone();
            let refresh = tokio::time::Instant::now() >= refresh_at;
            if refresh {
                refresh_at = tokio::time::Instant::now() + Duration::from_secs(300);
            }
            let result = tokio::task::spawn_blocking(move || store.reconcile(refresh)).await;
            if matches!(result, Ok(Ok(true))) {
                worker.changes.send_replace(());
            } else {
                if !matches!(result, Ok(Ok(false))) {
                    eprintln!("Не удалось завершить сверку подключений.");
                }
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
        }
    });
    Router::new().fallback(handle).with_state(server)
}
fn get<'a>(h: &'a HeaderMap, k: &str) -> Option<&'a str> {
    h.get(k).and_then(|v| v.to_str().ok())
}
fn session(h: &HeaderMap, authority: Option<&str>, op: &Operation) -> Result<(String, bool)> {
    let cookie = get(h, "cookie").and_then(|s| {
        s.split(';')
            .find_map(|s| s.trim().strip_prefix("__Host-potask="))
    });
    let bearer = get(h, "authorization").and_then(|v| v.strip_prefix("Bearer "));
    let browser = get(h, "x-potask") == Some("1");
    if op.writes() {
        if let Some(origin) = get(h, "origin")
            && (!browser
                || authority
                    .or_else(|| get(h, "host"))
                    .is_none_or(|host| origin != format!("https://{host}")))
        {
            return Err(Fault::new("forbidden", "Запрос с другого сайта запрещён"));
        }
        if cookie.is_some() && !browser && bearer.is_none() {
            return Err(Fault::new("forbidden", "Требуется заголовок X-Potask"));
        }
    }
    Ok((bearer.or(cookie).unwrap_or_default().into(), browser))
}
async fn execute(server: Server, req: Request, id: &str) -> Result<Response> {
    let (parts, body) = req.into_parts();
    let path = parts.uri.path();
    // Only the managed web routes and bundled static UI are exposed on the pilot LAN.
    if server.psina.as_ref().is_some_and(|p| p.lan()) {
        if path == "/api/v1/whoami" {
            return Err(Fault::new("unauthenticated", "Войдите через PSina"));
        }
        let expected = "tasks.studio.test:8445";
        let authority = parts.uri.authority().map(|a| a.as_str());
        let header = get(&parts.headers, "host");
        if authority.or(header) != Some(expected)
            || header.is_some_and(|h| h != expected)
            || !(matches!(
                path,
                "/" | "/app.js" | "/style.css" | "/health" | "/callback" | "/backchannel"
            ) || path.starts_with("/psina/"))
        {
            return Err(Fault::new("forbidden", "Недоступно в сетевом пилоте"));
        }
    }
    if let Some(psina) = &server.psina
        && (path.starts_with("/psina/") || matches!(path, "/callback" | "/backchannel"))
    {
        return psina.handle(parts, body).await;
    }
    if parts.method == "GET" {
        if path == "/health" {
            return Ok(
                Json(json!({"status":"ok","version":env!("CARGO_PKG_VERSION")})).into_response(),
            );
        }
        if path == "/" {
            return Ok(axum::response::Html(
                assets::INDEX
                    .replace("@VERSION@", env!("CARGO_PKG_VERSION"))
                    .replace(
                        "@PSINA@",
                        if server.psina.is_none() {
                            "off"
                        } else if crate::psina::managed(&parts.headers) {
                            "managed"
                        } else {
                            "on"
                        },
                    ),
            )
            .into_response());
        }
        let asset = match path {
            "/app.js" => Some(("text/javascript; charset=utf-8", assets::APP)),
            "/style.css" => Some(("text/css; charset=utf-8", assets::STYLE)),
            _ => None,
        };
        if let Some((ty, s)) = asset {
            return Ok(([(CONTENT_TYPE, ty)], s).into_response());
        }
    }
    if server.psina.is_some() && crate::psina::managed(&parts.headers) {
        return Err(Fault::new("forbidden", "Сначала завершите сеанс PSina"));
    }
    let (op, mut input) = route(parts.method.as_str(), path)
        .ok_or_else(|| Fault::new("not_found", "Операция не найдена"))?;
    let h = &parts.headers;
    let (token, browser) = session(h, parts.uri.authority().map(|a| a.as_str()), op)?;
    static IMPORT: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
    let _upload = if op.writes() && op.name.starts_with("import.") {
        let store = server.store.clone();
        let credential = token.clone();
        let project = input
            .get("project_id")
            .and_then(Value::as_str)
            .ok_or_else(internal)?
            .to_owned();
        tokio::task::spawn_blocking(move || store.authorize_import(&credential, &project))
            .await
            .map_err(|_| internal())?
            .map_err(storage)?;
        Some(IMPORT.acquire().await.map_err(|_| internal())?)
    } else {
        None
    };
    if op.writes() {
        let max = if op.name.starts_with("import.") {
            // Worst-case JSON quoting for an operator-supplied 50 MiB CSV.
            301 * 1024 * 1024
        } else if op.name.starts_with("extension.") {
            512 * 1024
        } else if op.name == "attachment.add" {
            36 * 1024 * 1024
        } else {
            256 * 1024
        };
        let bytes = to_bytes(body, max)
            .await
            .map_err(|_| Fault::new("payload_too_large", "Превышен размер запроса"))?;
        if !bytes.is_empty() {
            let fields: serde_json::Map<String, Value> =
                serde_json::from_slice(&bytes).map_err(|_| Fault::input("Нужен объект JSON"))?;
            for (k, v) in fields {
                if input.contains_key(&k)
                    || matches!(k.as_str(), "expected_revision" | "idempotency_key")
                {
                    return Err(Fault::input("Поле задаётся заголовком или путём"));
                }
                input.insert(k, v);
            }
        }
        if op.needs_key()
            && let Some(key) = get(h, "idempotency-key")
        {
            input.insert("idempotency_key".into(), json!(key));
        }
        if let Some(rev) = get(h, "if-match") {
            let rev = rev
                .strip_prefix('"')
                .and_then(|v| v.strip_suffix('"'))
                .unwrap_or(rev);
            input.insert(
                "expected_revision".into(),
                json!(
                    rev.parse::<i64>()
                        .map_err(|_| Fault::input("Некорректный If-Match"))?
                ),
            );
        }
    } else {
        let Query(params) = Query::<BTreeMap<String, String>>::try_from_uri(&parts.uri)
            .map_err(|_| Fault::input("Проверьте параметры"))?;
        for (k, s) in params {
            if input.contains_key(&k) {
                return Err(Fault::input("ID уже указан в пути"));
            }
            let v = match potask_ops::kind(&k) {
                "boolean" => json!(
                    s.parse::<bool>()
                        .map_err(|_| Fault::input("Ожидается true или false"))?
                ),
                "integer" => json!(
                    s.parse::<i64>()
                        .map_err(|_| Fault::input("Ожидается целое число"))?
                ),
                _ => json!(s),
            };
            input.insert(k, v);
        }
    }
    let mut payload = Value::Object(input);
    let stream = op.name == "event.read"
        && get(h, "accept").is_some_and(|s| s.contains("text/event-stream"));
    if stream && let Some(s) = get(h, "last-event-id") {
        payload["since"] = json!(
            s.parse::<i64>()
                .map_err(|_| Fault::input("Некорректный Last-Event-ID"))?
        );
    }
    op.validate(&payload)?;
    if op.name.starts_with("knowledge.") {
        let transport = server
            .knowledge
            .ok_or_else(|| Fault::new("not_found", "Операция недоступна"))?;
        let data =
            crate::knowledge::user(server.store, transport, &op.name, token, payload).await?;
        return Ok(Json(envelope(id, Ok(data))).into_response());
    }
    if stream {
        return events(server, token, payload).await;
    }
    let store = server.store;
    // Keep room for the single writer and live subscriptions when a burst of
    // board reads arrives. Waiting here does not hold a connection or a thread.
    static READS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
    let _slot = if op.writes() {
        None
    } else {
        Some(READS.acquire().await.map_err(|_| internal())?)
    };
    let preview = payload["preview"] == true;
    payload["request_id"] = json!(id);
    let (mut data, queue, writer) = tokio::task::spawn_blocking(move || {
        let project = payload["project_id"]
            .as_str()
            .unwrap_or_default()
            .to_owned();
        let mut answer = store.timed_call(&op.name, &token, payload)?;
        if op.name == "capabilities"
            && !server
                .knowledge
                .as_ref()
                .is_some_and(|t| t.active() && t.drafts() && t.space(&project).is_some())
            && let Some(ops) = answer.0["operations"].as_array_mut()
        {
            ops.retain(|name| name != "knowledge.attest");
        }
        if matches!(op.name.as_str(), "project.list" | "capabilities")
            && let Some(t) = server.knowledge
        {
            crate::knowledge::discover(&store, &t, &token, &op.name, &project, &mut answer.0);
        }
        Ok(answer)
    })
    .await
    .map_err(|_| internal())?
    .map_err(storage)?;
    if op.writes() {
        server.changes.send_replace(());
    }
    if op.name == "attachment.get" {
        let bytes = STANDARD
            .decode(data["content_base64"].as_str().ok_or_else(internal)?)
            .map_err(|_| internal())?;
        let mut response = Body::from(bytes).into_response();
        let hs = response.headers_mut();
        hs.insert(
            CONTENT_TYPE,
            HeaderValue::from_static(if preview {
                "image/png"
            } else {
                "application/octet-stream"
            }),
        );
        hs.insert(
            CONTENT_DISPOSITION,
            HeaderValue::from_static(if preview { "inline" } else { "attachment" }),
        );
        return Ok(response);
    }
    let cookie = if browser && matches!(op.name.as_str(), "auth.activate" | "auth.login") {
        let secret = data
            .as_object_mut()
            .and_then(|o| o.remove("token"))
            .ok_or_else(internal)?;
        Some(format!(
            "__Host-potask={}; Secure; HttpOnly; SameSite=Strict; Path=/",
            secret.as_str().ok_or_else(internal)?
        ))
    } else if browser && op.name == "auth.logout" {
        Some("__Host-potask=; Max-Age=0; Secure; HttpOnly; SameSite=Strict; Path=/".into())
    } else {
        None
    };
    let mut response = Json(envelope(id, Ok(data))).into_response();
    if op.writes() {
        let timing = format!(
            "queue;dur={:.3}, writer;dur={:.3}",
            queue.as_secs_f64() * 1000.,
            writer.as_secs_f64() * 1000.
        );
        response.headers_mut().insert(
            "server-timing",
            HeaderValue::from_str(&timing).map_err(|_| internal())?,
        );
    }
    if let Some(value) = cookie {
        response.headers_mut().insert(
            SET_COOKIE,
            HeaderValue::from_str(&value).map_err(|_| internal())?,
        );
    }
    Ok(response)
}
async fn read_events(store: &Store, token: &str, payload: &Value) -> Result<Value> {
    // All subscribers wake on the same watch notification. Bound simultaneous
    // SQLite calls while checking each subscriber's own access and cursor.
    static FEED: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let _slot = FEED.acquire().await.map_err(|_| internal())?;
    let (store, token, input) = (store.clone(), token.to_owned(), payload.clone());
    tokio::task::spawn_blocking(move || store.call("event.read", &token, input))
        .await
        .map_err(|_| internal())?
        .map_err(storage)
}

// Subscribe before taking the snapshot. Watch notifications may coalesce because
// the database, not the channel, is the source of ordered, committed events.
async fn events(server: Server, token: String, mut payload: Value) -> Result<Response> {
    let mut changes = server.changes.subscribe();
    let mut batch = read_events(&server.store, &token, &payload).await?;
    let (tx, rx) = mpsc::channel::<Event>(16);
    tokio::spawn(async move {
        let mut initial = true;
        loop {
            let last = batch["sequence"].to_string();
            if batch["resync_required"] == true {
                if tx
                    .send(
                        Event::default()
                            .event("resync_required")
                            .id(&last)
                            .data("{}"),
                    )
                    .await
                    .is_err()
                {
                    return;
                }
            } else {
                for item in batch["items"].as_array().into_iter().flatten() {
                    let event = Event::default()
                        .id(item["sequence"].to_string())
                        .data(item.to_string());
                    if tx.send(event).await.is_err() {
                        return;
                    }
                }
            }
            if initial
                && tx
                    .send(Event::default().event("ready").id(&last).data("{}"))
                    .await
                    .is_err()
            {
                return;
            }
            initial = false;
            payload["since"] = batch["sequence"].clone();
            tokio::select! {
                _ = tx.closed() => return,
                _ = tokio::time::sleep(Duration::from_secs(10)) => {},
                _ = changes.changed() => {
                    // Coalesce concurrent commits before reading the durable event log.
                    tokio::time::sleep(Duration::from_millis(170)).await;
                    changes.borrow_and_update();
                },
            }
            batch = match read_events(&server.store, &token, &payload).await {
                Ok(v) => v,
                Err(e) => {
                    if matches!(e.status(), 401 | 403 | 404) {
                        let _ = tx
                            .send(Event::default().event("access_revoked").data("{}"))
                            .await;
                    }
                    return;
                }
            };
        }
    });
    let stream = futures_util::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|ev| (Ok::<_, Infallible>(ev), rx))
    });
    Ok(Sse::new(stream)
        .keep_alive(KeepAlive::default())
        .into_response())
}

async fn handle(State(store): State<Server>, req: Request) -> Response {
    // A mode change revokes old local sessions. Clear only a rejected
    // same-origin browser credential before offering a different sign-in.
    let local_probe = store.psina.is_some()
        && req.method() == "GET"
        && req.uri().path() == "/api/v1/whoami"
        && !req.headers().contains_key(AUTHORIZATION)
        && get(req.headers(), "sec-fetch-site") == Some("same-origin")
        && req.headers().get_all(COOKIE).iter().any(|v| {
            v.to_str()
                .is_ok_and(|s| s.split(';').any(|c| c.trim().starts_with("__Host-potask=")))
        });
    let id = get(req.headers(), "x-request-id")
        .and_then(|v| Uuid::parse_str(v).ok())
        .unwrap_or_else(Uuid::new_v4)
        .to_string();
    let mut response = match execute(store, req, &id).await {
        Ok(r) => r,
        Err(e) => (
            StatusCode::from_u16(e.status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            Json(envelope(&id, Err(e))),
        )
            .into_response(),
    };
    if local_probe && response.status() == StatusCode::UNAUTHORIZED {
        response.headers_mut().append(
            SET_COOKIE,
            HeaderValue::from_static(
                "__Host-potask=; Max-Age=0; Secure; HttpOnly; SameSite=Strict; Path=/",
            ),
        );
    }
    let headers = response.headers_mut();
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    headers.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    headers.insert(CONTENT_SECURITY_POLICY,HeaderValue::from_static("default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"));
    response
}
