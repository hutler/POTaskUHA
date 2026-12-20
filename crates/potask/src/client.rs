use crate::{Args, Fault, Result, internal, local};
use base64::{Engine, engine::general_purpose::STANDARD};
use potask_ops::{Operation, read_envelope};
use reqwest::{Certificate, Client, Method, Url};
use serde_json::{Value, json};
use std::{fs, io::Write, time::Duration};

pub struct Remote {
    client: Client,
    server: Url,
    token: Option<String>,
}
fn offline() -> Fault {
    Fault::new(
        "source_unavailable",
        "Нет соединения. Проверьте адрес сервера и доверие TLS.",
    )
}
impl Remote {
    pub fn new(args: &Args) -> Result<Self> {
        let server =
            Url::parse(&args.server).map_err(|_| Fault::input("Проверьте адрес сервера"))?;
        if server.scheme() != "https"
            || !server.username().is_empty()
            || server.password().is_some()
            || server.path() != "/"
            || server.query().is_some()
            || server.fragment().is_some()
        {
            return Err(Fault::input("Укажите HTTPS-адрес без пути и ключей"));
        }
        let ca = args
            .ca
            .clone()
            .unwrap_or_else(|| args.data_dir.join("cert.pem"));
        let ca = Certificate::from_pem(
            &fs::read(ca).map_err(|_| Fault::input("Не удалось прочитать сертификат --ca"))?,
        )
        .map_err(|_| Fault::input("Неверный сертификат"))?;
        let client = Client::builder()
            .https_only(true)
            .no_proxy()
            .tls_built_in_root_certs(false)
            .add_root_certificate(ca)
            .timeout(Duration::from_secs(60))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| offline())?;
        let token = args
            .token_file
            .as_ref()
            .map(|path| {
                fs::read_to_string(path)
                    .map(|s| s.trim().to_owned())
                    .map_err(|_| Fault::input("Проверьте --token-file"))
            })
            .transpose()?;
        Ok(Self {
            client,
            server,
            token,
        })
    }
    pub async fn call(&self, op: &Operation, input: Value) -> Result<Value> {
        self.traced(op, input, &uuid::Uuid::new_v4().to_string())
            .await
    }
    pub async fn traced(
        &self,
        op: &Operation,
        mut input: Value,
        request_id: &str,
    ) -> Result<Value> {
        op.validate(&input)?;
        let obj = input.as_object_mut().ok_or_else(internal)?;
        let mut path = op.path.clone();
        for field in op.path.split('/').filter(|k| k.starts_with('{')) {
            let key = field.trim_matches(['{', '}']);
            let val = obj.remove(key).ok_or_else(internal)?;
            path = path.replace(field, val.as_str().ok_or_else(internal)?);
        }
        let mut url = self.server.clone();
        url.set_path(&format!("/api/v1{path}"));
        let mut req = self.client.request(
            Method::from_bytes(op.method.as_bytes()).map_err(|_| internal())?,
            url,
        );
        req = req.header("X-Request-ID", request_id);
        if let Some(t) = &self.token {
            req = req.bearer_auth(t)
        }
        if let Some(k) = obj.remove("idempotency_key") {
            req = req.header("Idempotency-Key", k.as_str().ok_or_else(internal)?)
        }
        if let Some(v) = obj.remove("expected_revision") {
            req = req.header("If-Match", format!("\"{v}\""))
        }
        if op.writes() {
            req = req.json(&obj)
        } else {
            req = req.query(&obj)
        }
        let resp = req.send().await.map_err(|_| offline())?;
        if resp.status().is_success() && op.name == "attachment.get" {
            return Ok(
                json!({"content_base64":STANDARD.encode(resp.bytes().await.map_err(|_|offline())?)}),
            );
        }
        read_envelope(resp.json().await.map_err(|_| offline())?)
    }
}
pub(crate) fn read_input(args: &Args) -> Result<Value> {
    Ok(match args.input.as_deref() {
        Some("-") => serde_json::from_reader(std::io::stdin())
            .map_err(|_| Fault::input("Проверьте JSON в stdin"))?,
        Some(path) => serde_json::from_slice(
            &fs::read(path).map_err(|_| Fault::input("Не удалось прочитать --input"))?,
        )
        .map_err(|_| Fault::input("Проверьте входной JSON"))?,
        None => json!({}),
    })
}
pub async fn cli(args: &Args, op: &Operation, request_id: &str) -> Result<Value> {
    let mut input = read_input(args)?;
    let obj = input
        .as_object_mut()
        .ok_or_else(|| Fault::input("Ожидается объект JSON"))?;
    for (k, v) in [
        ("project_id", &args.project),
        ("task_id", &args.task),
        ("idempotency_key", &args.idempotency_key),
    ] {
        if let Some(v) = v {
            obj.insert(k.into(), json!(v));
        }
    }
    if let Some(rev) = args.expected_revision {
        obj.insert("expected_revision".into(), json!(rev));
    }
    if op.needs_key() {
        obj.entry("idempotency_key")
            .or_insert_with(|| json!(uuid::Uuid::new_v4().to_string()));
    }
    let secret = matches!(
        op.name.as_str(),
        "auth.login" | "auth.activate" | "agent.create" | "member.add" | "extension.token"
    );
    let file = op.name == "attachment.get";
    if (file || secret) && args.out.is_none() {
        return Err(Fault::input("Укажите --out для нового защищённого файла"));
    }
    let client = Remote::new(args)?;
    if let Some(out) = &args.out
        && out.exists()
    {
        return Err(Fault::input("Файл --out уже существует"));
    }
    let mut v = client.traced(op, input, request_id).await?;
    if let Some(path) = &args.out {
        let bytes = if file {
            STANDARD
                .decode(v["content_base64"].as_str().ok_or_else(internal)?)
                .map_err(|_| internal())?
        } else if secret {
            let field = if op.name == "member.add" {
                "code"
            } else {
                "token"
            };
            let token = v.as_object_mut().ok_or_else(internal)?.remove(field);
            if token.is_none() && (field == "code" || v["secret_issued"] == true) {
                return Ok(v);
            }
            token
                .as_ref()
                .and_then(Value::as_str)
                .ok_or_else(internal)?
                .as_bytes()
                .to_vec()
        } else {
            serde_json::to_vec_pretty(&v).map_err(|_| internal())?
        };
        let mut f = local::new_file(path)?;
        f.write_all(&bytes)
            .and_then(|_| f.sync_all())
            .map_err(|_| internal())?;
        if file {
            v = json!({"size":bytes.len()})
        }
    }
    Ok(v)
}
