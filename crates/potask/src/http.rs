use crate::{Fault, Result, assets, internal, storage};
use axum::{
    Json, Router,
    body::{Body, to_bytes},
    extract::{Query, Request, State},
    http::{HeaderMap, HeaderValue, StatusCode, header::*},
    response::{IntoResponse, Response},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use potask_ops::{Operation, envelope, route};
use potask_store::Store;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use uuid::Uuid;

pub fn router(store: Store) -> Router {
    Router::new().fallback(handle).with_state(store)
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
async fn execute(store: Store, req: Request, id: &str) -> Result<Response> {
    let (parts, body) = req.into_parts();
    let path = parts.uri.path();
    if parts.method == "GET" {
        let asset = match path {
            "/" => Some(("text/html; charset=utf-8", assets::INDEX)),
            "/app.js" => Some(("text/javascript; charset=utf-8", assets::APP)),
            "/style.css" => Some(("text/css; charset=utf-8", assets::STYLE)),
            _ => None,
        };
        if let Some((ty, s)) = asset {
            return Ok(([(CONTENT_TYPE, ty)], s).into_response());
        }
    }
    let (op, mut input) = route(parts.method.as_str(), path)
        .ok_or_else(|| Fault::new("not_found", "Операция не найдена"))?;
    let h = &parts.headers;
    let (token, browser) = session(h, parts.uri.authority().map(|a| a.as_str()), op)?;
    if op.writes() {
        let max = if op.name == "attachment.add" {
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
            let v = if matches!(k.as_str(), "archived" | "preview") {
                json!(
                    s.parse::<bool>()
                        .map_err(|_| Fault::input("Ожидается true или false"))?
                )
            } else {
                json!(s)
            };
            input.insert(k, v);
        }
    }
    let mut payload = Value::Object(input);
    op.validate(&payload)?;
    let preview = payload["preview"] == true;
    payload["request_id"] = json!(id);
    let mut data = tokio::task::spawn_blocking(move || store.call(&op.name, &token, payload))
        .await
        .map_err(|_| internal())?
        .map_err(storage)?;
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
    if let Some(value) = cookie {
        response.headers_mut().insert(
            SET_COOKIE,
            HeaderValue::from_str(&value).map_err(|_| internal())?,
        );
    }
    Ok(response)
}
async fn handle(State(store): State<Store>, req: Request) -> Response {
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
    let headers = response.headers_mut();
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    headers.insert(CONTENT_SECURITY_POLICY,HeaderValue::from_static("default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"));
    response
}
