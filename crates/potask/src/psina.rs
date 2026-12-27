//! Optional private supervisor. Only the trusted parent can call the store.
//! HTTP never chooses a storage command, identity, team or authorization deadline.
use crate::{Fault, Result, internal};
use axum::{
    Json,
    body::{Body, to_bytes},
    http::{HeaderMap, StatusCode, header::*, request::Parts},
    response::{IntoResponse, Response},
};
use potask_store::Store;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io::{BufRead, IsTerminal, Read, Write},
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

type Pending = Arc<Mutex<HashMap<String, oneshot::Sender<Value>>>>;

pub fn managed(headers: &HeaderMap) -> bool {
    cookie(headers, "__Host-potask-managed").is_ok_and(|id| !id.is_empty())
}

#[derive(Clone)]
pub struct Supervisor {
    host: String,
    output: mpsc::Sender<Value>,
    pending: Pending,
}

fn denied() -> Fault {
    Fault::new("unauthenticated", "Вход через PSina недоступен")
}

fn cookie(headers: &HeaderMap, name: &str) -> Result<String> {
    let mut found = None;
    for header in headers.get_all(COOKIE) {
        for field in header.to_str().map_err(|_| denied())?.split(';') {
            if let Some((key, value)) = field.trim().split_once('=')
                && key == name
            {
                if found.is_some() || !opaque(value) {
                    return Err(denied());
                }
                found = Some(value.to_owned());
            }
        }
    }
    Ok(found.unwrap_or_default())
}
fn opaque(id: &str) -> bool {
    id.len() == 43
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}
fn set(response: &mut Response, name: &str, id: &str) -> Result<()> {
    if !id.is_empty() && !opaque(id) {
        return Err(denied());
    }
    let ttl = if id.is_empty() { 0 } else { 300 };
    let text = format!("{name}={id}; Max-Age={ttl}; Path=/; Secure; HttpOnly; SameSite=Lax");
    response
        .headers_mut()
        .append(SET_COOKIE, text.parse().map_err(|_| internal())?);
    Ok(())
}

impl Supervisor {
    pub fn connect(store: &Store, addr: SocketAddr) -> Result<Option<Self>> {
        let Some(origin) = std::env::var_os("POTASK_PSINA_ORIGIN") else {
            return Ok(None);
        };
        if !addr.ip().is_loopback()
            || origin != format!("https://{addr}").as_str()
            || std::io::stdin().is_terminal()
            || std::io::stdout().is_terminal()
        {
            return Err(Fault::input(
                "Для PSina нужен локальный сервер с закрытыми каналами",
            ));
        }
        let (output, mut rx) = mpsc::channel::<Value>(64);
        let pending = Pending::default();
        let server = Self {
            host: addr.to_string(),
            output: output.clone(),
            pending: pending.clone(),
        };
        let store = store.clone();
        std::thread::spawn(move || {
            let mut out = std::io::stdout().lock();
            while let Some(value) = rx.blocking_recv() {
                if writeln!(out, "{value}").and_then(|_| out.flush()).is_err() {
                    break;
                }
            }
        });
        std::thread::spawn(move || {
            let mut input = std::io::stdin().lock();
            loop {
                let mut line = String::new();
                if input
                    .by_ref()
                    .take(4 * 1024 * 1024)
                    .read_line(&mut line)
                    .is_err()
                    || !line.ends_with('\n')
                {
                    break;
                }
                let Ok(msg) = serde_json::from_str::<Value>(&line) else {
                    break;
                };
                if let Some(id) = msg["reply"].as_str() {
                    if let Some(tx) = pending.lock().unwrap().remove(id) {
                        let _ = tx.send(msg["result"].clone());
                    }
                } else if let (Some(id), Some(op)) =
                    (msg["call"].as_str(), msg["operation"].as_str())
                {
                    if !matches!(op, "identify" | "link" | "mode" | "task.list" | "task.get") {
                        break;
                    }
                    let result = store.psina(op, msg["input"].clone()).ok();
                    if output
                        .blocking_send(json!({"return":id,"result":result}))
                        .is_err()
                    {
                        break;
                    }
                } else {
                    break;
                }
            }
            pending.lock().unwrap().clear();
            // The supervisor owns this process. No managed service survives it.
            std::process::exit(1)
        });
        Ok(Some(server))
    }

    async fn request(&self, action: &str, fields: Value) -> Result<Value> {
        let id = Uuid::new_v4().simple().to_string();
        let (tx, rx) = oneshot::channel();
        {
            let mut waiting = self.pending.lock().map_err(|_| internal())?;
            waiting.retain(|_, t| !t.is_closed());
            if waiting.len() >= 64 {
                return Err(denied());
            }
            waiting.insert(id.clone(), tx);
        }
        self.output
            .try_send(json!({"request":id,"action":action,"fields":fields}))
            .map_err(|_| denied())?;
        let data = tokio::time::timeout(Duration::from_secs(10), rx)
            .await
            .map_err(|_| denied())?
            .map_err(|_| denied())?;
        if data.is_null() {
            return Err(denied());
        }
        Ok(data)
    }

    pub async fn handle(&self, p: Parts, body: Body) -> Result<Response> {
        let headers = &p.headers;
        let get = |key: &str| headers.get(key).and_then(|v| v.to_str().ok());
        let origin = format!("https://{}", self.host);
        if p.uri
            .authority()
            .map(|a| a.as_str())
            .or_else(|| get("host"))
            != Some(self.host.as_str())
            || headers.contains_key(AUTHORIZATION)
        {
            return Err(denied());
        }
        let ui = get("x-potask") == Some("1");
        let post = ui && get("origin") == Some(origin.as_str());
        let session = "__Host-potask-managed";
        let flow = "__Host-potask-flow";
        let id = cookie(headers, session)?;
        match (p.method.as_str(), p.uri.path()) {
            ("POST", "/psina/start") if post => {
                if !id.is_empty()
                    || headers.get_all(COOKIE).iter().any(|h| {
                        h.to_str()
                            .unwrap_or("")
                            .split(';')
                            .any(|c| c.trim().starts_with("__Host-potask="))
                    })
                {
                    return Err(denied());
                }
                let data = self.request("start", json!({})).await?;
                let mut r = Json(json!({"url":data["url"]})).into_response();
                set(&mut r, flow, data["flow"].as_str().ok_or_else(denied)?)?;
                Ok(r)
            }
            ("GET", "/callback") => {
                let nonce = cookie(headers, flow)?;
                let q = p.uri.query().unwrap_or("");
                let result =
                    if !nonce.is_empty() && id.is_empty() && !q.is_empty() && q.len() <= 8192 {
                        self.request("finish", json!({"flow":nonce,"query":q}))
                            .await
                            .ok()
                    } else {
                        None
                    };
                let mut r = StatusCode::SEE_OTHER.into_response();
                set(&mut r, flow, "")?;
                let dest = if let Some(token) = result.as_ref().and_then(|v| v["session"].as_str())
                {
                    set(&mut r, session, token)?;
                    "/#/psina"
                } else {
                    "/#/denied"
                };
                r.headers_mut()
                    .insert(LOCATION, HeaderValue::from_static(dest));
                Ok(r)
            }
            ("POST", "/backchannel")
                if get("content-type").and_then(|v| v.split(';').next())
                    == Some("application/x-www-form-urlencoded") =>
            {
                let bytes = to_bytes(body, 32768).await.map_err(|_| denied())?;
                self.request(
                    "backchannel",
                    json!({"form":std::str::from_utf8(&bytes).map_err(|_|denied())?}),
                )
                .await?;
                Ok(StatusCode::OK.into_response())
            }
            ("GET", "/psina/tasks") if ui && !id.is_empty() => {
                let data = self.request("tasks", json!({"session":id})).await?;
                Ok(Json(json!({"items":data["items"]})).into_response())
            }
            ("POST", "/psina/logout") if post => {
                let ended = self.request("logout", json!({"session":id})).await.is_ok();
                let mut r = Json(json!({"ended":ended})).into_response();
                set(&mut r, session, "")?;
                set(&mut r, flow, "")?;
                Ok(r)
            }
            _ => Err(denied()),
        }
    }
}
