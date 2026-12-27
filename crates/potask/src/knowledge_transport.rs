//! Dedicated SHARillA RPC transport. Neither browser credentials nor arbitrary URLs
//! cross this boundary. Each connection carries a single bounded HTTP/1 exchange.
use crate::{Fault, Result};
use axum::{
    Router,
    body::{Body, to_bytes},
    extract::{Request, State},
    http::{HeaderMap, StatusCode, header},
    middleware::{Next, from_fn_with_state},
    response::{IntoResponse, Response},
};
use hyper_util::{rt::TokioIo, service::TowerToHyperService};
use potask_ops::bridge::identifier;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::{
    net::{TcpListener, TcpStream},
    sync::Semaphore,
    task::{JoinHandle, JoinSet},
    time::timeout,
};
use tokio_rustls::{
    TlsAcceptor, TlsConnector,
    rustls::{
        ClientConfig, RootCertStore, ServerConfig,
        pki_types::{CertificateDer, PrivateKeyDer, ServerName, pem::PemObject},
        server::WebPkiClientVerifier,
    },
};

const RPC: &str = "/bridge/v1";
const BUDGET: Duration = Duration::from_secs(2);
const LIMIT: usize = 256 * 1024;
const PARALLEL: usize = 16;

// Files from M14/M15 did not include either field. Preserve their trust scope.
fn version_one() -> u8 {
    1
}

#[derive(Clone, Copy, Default, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Mode {
    Read,
    Links,
    #[default]
    Drafts,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Settings {
    #[serde(default = "version_one")]
    version: u8,
    #[serde(default)]
    mode: Mode,
    installation_id: String,
    peer_id: String,
    origin: String,
    web_origin: String,
    epoch: String,
    listen: SocketAddr,
    projects: BTreeMap<String, String>,
}

struct Channel {
    settings: Settings,
    path: PathBuf,
    snapshot: Vec<u8>,
    off: AtomicBool,
    peer: CertificateDer<'static>,
    host: ServerName<'static>,
    port: u16,
    client: TlsConnector,
    server: TlsAcceptor,
    outbound: Semaphore,
}

#[derive(Clone)]
pub(crate) struct Transport(Arc<Channel>);

fn invalid() -> Fault {
    Fault::input("Проверьте конфигурацию и сертификаты SHARillA")
}

fn unavailable() -> Fault {
    Fault::new("source_unavailable", "База знаний недоступна")
}

fn origin(raw: &mut String) -> Result<reqwest::Url> {
    let url = reqwest::Url::parse(raw).map_err(|_| invalid())?;
    let canonical = url.origin().ascii_serialization();
    let input = raw.strip_suffix('/').unwrap_or(raw);
    if url.scheme() != "https"
        || url.port() == Some(0)
        || (input != canonical && input.strip_suffix(":443") != Some(&canonical))
    {
        return Err(invalid());
    }
    *raw = canonical;
    Ok(url)
}

impl Transport {
    pub(crate) fn load(root: &Path) -> Result<Option<Self>> {
        let path = root.join("sharilla.json");
        let snapshot = match fs::read(&path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            data => data.map_err(|_| invalid())?,
        };
        let mut settings: Settings = serde_json::from_slice(&snapshot).map_err(|_| invalid())?;
        if settings.version != 1
            || !identifier(&settings.installation_id)
            || !identifier(&settings.peer_id)
            || settings.installation_id == settings.peer_id
            || !identifier(&settings.epoch)
            || settings.listen.port() == 0
            || settings.projects.is_empty()
            || settings
                .projects
                .iter()
                .any(|(p, s)| !identifier(p) || !identifier(s))
        {
            return Err(invalid());
        }
        let url = origin(&mut settings.origin)?;
        origin(&mut settings.web_origin)?;
        let host = url.host_str().ok_or_else(invalid)?.trim_matches(['[', ']']);
        let host = ServerName::try_from(host.to_owned()).map_err(|_| invalid())?;
        let port = url.port_or_known_default().ok_or_else(invalid)?;

        let dir = root.join("sharilla");
        let cert = CertificateDer::from_pem_file(dir.join("cert.pem")).map_err(|_| invalid())?;
        let key = PrivateKeyDer::from_pem_file(dir.join("key.pem")).map_err(|_| invalid())?;
        let peer = CertificateDer::from_pem_file(dir.join("peer.pem")).map_err(|_| invalid())?;
        if cert == peer {
            return Err(invalid());
        }
        // Consent is local to this exact trust configuration, even if an operator
        // accidentally reuses a peer alias or the configured epoch after replacement.
        let mut scope = json!([
            settings.installation_id,
            settings.peer_id,
            settings.epoch,
            settings.origin,
            settings.web_origin,
            settings.projects,
            format!("{:x}", Sha256::digest(cert.as_ref())),
            format!("{:x}", Sha256::digest(peer.as_ref()))
        ]);
        scope = match settings.mode {
            Mode::Read => json!(["read", scope]),
            Mode::Links => json!(["links", scope]),
            Mode::Drafts => scope,
        };
        settings.epoch = format!("{:x}", Sha256::digest(scope.to_string()));

        let mut roots = RootCertStore::empty();
        roots.add(peer.clone()).map_err(|_| invalid())?;
        #[expect(
            deprecated,
            reason = "use the same ring provider as POTaskUHA HTTPS, without PQ support"
        )]
        let provider = Arc::new(tokio_rustls::rustls::crypto::ring::default_provider());
        let verifier =
            WebPkiClientVerifier::builder_with_provider(Arc::new(roots.clone()), provider.clone())
                .build()
                .map_err(|_| invalid())?;
        let server = ServerConfig::builder_with_provider(provider.clone())
            .with_safe_default_protocol_versions()
            .map_err(|_| invalid())?
            .with_client_cert_verifier(verifier)
            .with_single_cert(vec![cert.clone()], key.clone_key())
            .map_err(|_| invalid())?;
        let client = ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .map_err(|_| invalid())?
            .with_root_certificates(roots)
            .with_client_auth_cert(vec![cert], key)
            .map_err(|_| invalid())?;
        Ok(Some(Self(Arc::new(Channel {
            settings,
            path,
            snapshot,
            off: AtomicBool::new(false),
            peer,
            host,
            port,
            server: TlsAcceptor::from(Arc::new(server)),
            client: TlsConnector::from(Arc::new(client)),
            outbound: Semaphore::new(PARALLEL),
        }))))
    }

    pub(crate) fn installation_id(&self) -> &str {
        &self.0.settings.installation_id
    }
    pub(crate) fn peer_id(&self) -> &str {
        &self.0.settings.peer_id
    }
    pub(crate) fn epoch(&self) -> &str {
        &self.0.settings.epoch
    }
    pub(crate) fn origin(&self) -> &str {
        &self.0.settings.origin
    }
    pub(crate) fn web_origin(&self) -> &str {
        &self.0.settings.web_origin
    }
    pub(crate) fn space(&self, project: &str) -> Option<&str> {
        self.0.settings.projects.get(project).map(String::as_str)
    }
    pub(crate) fn links(&self) -> bool {
        self.0.settings.mode != Mode::Read
    }
    pub(crate) fn drafts(&self) -> bool {
        self.0.settings.mode == Mode::Drafts
    }

    pub(crate) fn active(&self) -> bool {
        if self.0.off.load(Ordering::Acquire) {
            return false;
        }
        if !fs::read(&self.0.path).is_ok_and(|data| data == self.0.snapshot) {
            self.0.off.store(true, Ordering::Release);
        }
        !self.0.off.load(Ordering::Acquire)
    }

    fn trusted(&self, chain: Option<&[CertificateDer<'_>]>) -> bool {
        chain.and_then(|c| c.first()) == Some(&self.0.peer) && self.active()
    }

    pub(crate) async fn call(&self, request: Value) -> Result<Value> {
        let _slot = self.0.outbound.try_acquire().map_err(|_| unavailable())?;
        if !self.active() {
            return Err(unavailable());
        }
        timeout(BUDGET, self.exchange(request))
            .await
            .ok()
            .flatten()
            .filter(|_| self.active())
            .ok_or_else(unavailable)
    }

    async fn exchange(&self, request: Value) -> Option<Value> {
        let host = self.0.host.clone();
        let body = serde_json::to_vec(&request).ok()?;
        if body.len() > LIMIT {
            return None;
        }
        let tcp = TcpStream::connect((host.to_str().as_ref(), self.0.port))
            .await
            .ok()?;
        let tls = self.0.client.connect(host, tcp).await.ok()?;
        if !self.trusted(tls.get_ref().1.peer_certificates()) {
            return None;
        }
        let (mut client, connection) = hyper::client::conn::http1::handshake(TokioIo::new(tls))
            .await
            .ok()?;
        // Dropping the exchange on timeout also aborts its socket driver.
        let mut driver = JoinSet::new();
        driver.spawn(connection);
        let req = Request::post(RPC)
            .header(header::HOST, self.origin().strip_prefix("https://")?)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::CONNECTION, "close")
            .body(Body::from(body))
            .ok()?;
        let res = client.send_request(req).await.ok()?;
        if res.status() != StatusCode::OK || !json_body(res.headers()) {
            return None;
        }
        let body = to_bytes(Body::new(res.into_body()), LIMIT).await.ok()?;
        serde_json::from_slice(&body).ok()
    }

    pub(crate) fn listen(
        &self,
        router: Router,
        on_disable: impl FnOnce() + Send + 'static,
    ) -> Result<JoinHandle<()>> {
        let socket = std::net::TcpListener::bind(self.0.settings.listen)
            .map_err(|_| Fault::new("listen_unavailable", "Порт SHARillA недоступен"))?;
        socket.set_nonblocking(true).map_err(|_| invalid())?;
        let listener = TcpListener::from_std(socket).map_err(|_| invalid())?;
        let service = router.layer(from_fn_with_state(self.clone(), guard));
        let transport = self.clone();
        Ok(tokio::spawn(async move {
            let mut workers = JoinSet::new();
            let mut monitor = tokio::time::interval(Duration::from_millis(500));
            loop {
                tokio::select! {
                    _ = monitor.tick() => if !transport.active() {
                        workers.shutdown().await;
                        let _ = tokio::task::spawn_blocking(on_disable).await;
                        break;
                    },
                    Some(_) = workers.join_next(), if !workers.is_empty() => (),
                    accepted = listener.accept() => {
                        let Ok((socket, _)) = accepted else { break };
                        if workers.len() >= PARALLEL { continue; }
                        let bridge = transport.clone();
                        let router = service.clone();
                        workers.spawn(async move {
                            let _ = timeout(BUDGET, bridge.serve(socket, router)).await;
                        });
                    }
                }
            }
        }))
    }

    async fn serve(&self, socket: TcpStream, router: Router) {
        let Ok(tls) = self.0.server.accept(socket).await else {
            return;
        };
        if !self.trusted(tls.get_ref().1.peer_certificates()) {
            return;
        }
        let _ = hyper::server::conn::http1::Builder::new()
            .keep_alive(false)
            .serve_connection(TokioIo::new(tls), TowerToHyperService::new(router))
            .await;
    }
}

fn json_body(headers: &HeaderMap) -> bool {
    !headers.contains_key(header::CONTENT_ENCODING)
        && headers
            .get(header::CONTENT_TYPE)
            .and_then(|h| h.to_str().ok())
            .is_some_and(|s| {
                s.split(';')
                    .next()
                    .is_some_and(|v| v.trim().eq_ignore_ascii_case("application/json"))
            })
}

async fn guard(State(bridge): State<Transport>, req: Request, next: Next) -> Response {
    if req.method() != "POST"
        || req.uri() != RPC
        || !json_body(req.headers())
        || [header::AUTHORIZATION, header::COOKIE, header::ORIGIN]
            .iter()
            .any(|k| req.headers().contains_key(k))
    {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let (parts, body) = req.into_parts();
    let Ok(data) = to_bytes(body, LIMIT).await else {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    };
    if !bridge.active() {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    let res = next.run(Request::from_parts(parts, Body::from(data))).await;
    let (mut parts, body) = res.into_parts();
    let Ok(data) = to_bytes(body, LIMIT).await else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    if !bridge.active() {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    parts.headers.insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    Response::from_parts(parts, Body::from(data))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Json, response::Redirect, routing::post};
    use tempfile::TempDir;

    fn identity() -> TempDir {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("sharilla");
        fs::create_dir(&dir).unwrap();
        let id = rcgen::generate_simple_self_signed(vec!["127.0.0.1".into()]).unwrap();
        fs::write(dir.join("cert.pem"), id.cert.pem()).unwrap();
        fs::write(dir.join("key.pem"), id.signing_key.serialize_pem()).unwrap();
        root
    }

    fn pair() -> (TempDir, TempDir) {
        let left = identity();
        let right = identity();
        let a = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let b = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let config = |here: &TempDir,
                      there: &TempDir,
                      local: SocketAddr,
                      remote: SocketAddr,
                      id: &str,
                      peer: &str| {
            fs::copy(
                there.path().join("sharilla/cert.pem"),
                here.path().join("sharilla/peer.pem"),
            )
            .unwrap();
            let settings = json!({
                "installation_id":id, "peer_id":peer, "listen":local,
                "origin":format!("https://{remote}"), "web_origin":"https://wiki.example/",
                "epoch":"test", "projects":{"project":"space"}
            });
            fs::write(here.path().join("sharilla.json"), settings.to_string()).unwrap();
        };
        let (a_addr, b_addr) = (a.local_addr().unwrap(), b.local_addr().unwrap());
        config(&left, &right, a_addr, b_addr, "tide", "studio");
        config(&right, &left, b_addr, a_addr, "studio", "tide");
        (left, right)
    }

    fn load(root: &TempDir) -> Transport {
        Transport::load(root.path()).unwrap().unwrap()
    }

    #[test]
    fn versioned_rollout_preserves_legacy_and_separates_consent() {
        let (a, _b) = pair();
        let legacy = load(&a);
        let file = a.path().join("sharilla.json");
        let mut cfg: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        let write = |v: &Value| fs::write(&file, v.to_string()).unwrap();
        cfg["version"] = json!(1);
        cfg["mode"] = json!("drafts");
        write(&cfg);
        let all = load(&a);
        assert!(all.links() && all.drafts());
        assert_eq!(legacy.epoch(), all.epoch());
        cfg["mode"] = json!("links");
        write(&cfg);
        let links = load(&a);
        assert!(links.links() && !links.drafts());
        assert_ne!(all.epoch(), links.epoch());
        cfg["mode"] = json!("read");
        write(&cfg);
        let read = load(&a);
        assert!(!read.links() && !read.drafts());
        assert_ne!(links.epoch(), read.epoch());
        assert_ne!(all.epoch(), read.epoch());
        for (k, v) in [
            ("mode", json!("admin")),
            ("mode", Value::Null),
            ("version", json!(2)),
            ("version", Value::Null),
        ] {
            let mut invalid = cfg.clone();
            invalid[k] = v;
            write(&invalid);
            assert!(Transport::load(a.path()).is_err());
        }
    }

    #[test]
    fn exact_origin_and_configuration_scope() {
        for raw in [
            "http://wiki",
            "https://u:pw@wiki",
            "https://wiki/api",
            "https://wiki?q",
            "https://wiki#x",
            "https://wiki/..",
            "https://wiki:0",
            "https://wiki//",
        ] {
            assert!(origin(&mut raw.to_owned()).is_err());
        }
        let (a, _b) = pair();
        let client = load(&a);
        assert!(client.active());
        assert_eq!(client.installation_id(), "tide");
        assert_eq!(client.peer_id(), "studio");
        assert_eq!(client.space("project"), Some("space"));
        assert_eq!(client.space("other"), None);
        assert_eq!(client.web_origin(), "https://wiki.example");
        let file = a.path().join("sharilla.json");
        let cfg = fs::read(&file).unwrap();
        for value in ["tide", "peer.example", "peer/other", ""] {
            let mut altered: Value = serde_json::from_slice(&cfg).unwrap();
            altered["peer_id"] = json!(value);
            fs::write(&file, altered.to_string()).unwrap();
            assert!(Transport::load(a.path()).is_err());
        }
        for field in [
            "installation_id",
            "peer_id",
            "origin",
            "web_origin",
            "epoch",
            "projects",
        ] {
            let mut altered: Value = serde_json::from_slice(&cfg).unwrap();
            altered[field] = match field {
                "origin" | "web_origin" => json!("https://other.example"),
                "projects" => json!({"project":"changed"}),
                _ => json!("changed"),
            };
            fs::write(&file, altered.to_string()).unwrap();
            assert_ne!(load(&a).epoch(), client.epoch());
        }
        assert!(!client.active());
        fs::write(&file, cfg).unwrap();
        assert!(!client.active());
        assert_eq!(load(&a).epoch(), client.epoch());
        let third = identity();
        fs::copy(
            third.path().join("sharilla/cert.pem"),
            a.path().join("sharilla/peer.pem"),
        )
        .unwrap();
        assert_ne!(load(&a).epoch(), client.epoch());
        fs::remove_file(file).unwrap();
        assert!(Transport::load(a.path()).unwrap().is_none());
    }

    #[tokio::test]
    async fn pinned_tls_refuses_unknown_peers_redirects_and_oversized_messages() {
        let (a, b) = pair();
        let client = load(&a);
        let server = load(&b);
        let endpoint = Router::new().route(
            RPC,
            post(|Json(v): Json<Value>| async move {
                match v["command"].as_str() {
                    Some("redirect") => {
                        Redirect::temporary("https://elsewhere.invalid").into_response()
                    }
                    Some("large") => Json("x".repeat(LIMIT)).into_response(),
                    Some("stall") => std::future::pending().await,
                    _ => Json(v).into_response(),
                }
            }),
        );
        let listener = server.listen(endpoint, || {}).unwrap();
        let msg = json!({"command":"echo"});
        assert_eq!(client.call(msg.clone()).await.unwrap(), msg);
        for command in ["redirect", "large", "stall"] {
            let err = client.call(json!({"command":command})).await.unwrap_err();
            assert_eq!(err.code, "source_unavailable");
        }
        assert!(client.call(json!("x".repeat(LIMIT))).await.is_err());
        let third = identity();
        // Keep the correct client certificate but trust the wrong server.
        let peer = a.path().join("sharilla/peer.pem");
        fs::copy(third.path().join("sharilla/cert.pem"), &peer).unwrap();
        assert!(load(&a).call(msg.clone()).await.is_err());
        fs::copy(b.path().join("sharilla/cert.pem"), peer).unwrap();
        // Keep the correct server pin but present an untrusted client certificate.
        for name in ["cert.pem", "key.pem"] {
            fs::copy(
                third.path().join("sharilla").join(name),
                a.path().join("sharilla").join(name),
            )
            .unwrap();
        }
        assert!(load(&a).call(msg.clone()).await.is_err());
        assert_eq!(client.call(msg.clone()).await.unwrap(), msg);
        let all_slots = client.0.outbound.try_acquire_many(PARALLEL as u32).unwrap();
        assert!(client.call(msg).await.is_err());
        drop(all_slots);
        listener.abort();
    }

    #[tokio::test]
    async fn only_service_identity_and_dedicated_post_reach_the_handler() {
        let (a, b) = pair();
        let server = load(&b);
        let listener = server
            .listen(Router::new().fallback(|| async { Json(json!({})) }), || {})
            .unwrap();
        let endpoint = format!("{}{}", load(&a).origin(), RPC);
        let pem = |name| fs::read(a.path().join("sharilla").join(name)).unwrap();
        let client = || {
            reqwest::Client::builder()
                .no_proxy()
                .timeout(BUDGET)
                .http1_only()
                .tls_built_in_root_certs(false)
                .add_root_certificate(reqwest::Certificate::from_pem(&pem("peer.pem")).unwrap())
        };
        let anonymous = client().build().unwrap();
        assert!(
            anonymous
                .post(&endpoint)
                .json(&json!({}))
                .send()
                .await
                .is_err()
        );
        let key = reqwest::Identity::from_pem(&[pem("cert.pem"), pem("key.pem")].concat()).unwrap();
        let authenticated = client().identity(key).build().unwrap();
        let post = || authenticated.post(&endpoint).json(&json!({}));
        let ok = post().send().await.unwrap();
        assert_eq!(ok.status(), StatusCode::OK);
        assert_eq!(ok.headers()[header::CACHE_CONTROL], "no-store");
        for invalid in [
            post().bearer_auth("test"),
            post().header(header::COOKIE, "test=1"),
            post().header(header::ORIGIN, "https://wiki.example"),
            authenticated.get(&endpoint).json(&json!({})),
            authenticated.post(&endpoint).body("plain"),
            authenticated
                .post(format!("{endpoint}?test"))
                .json(&json!({})),
        ] {
            assert_eq!(
                invalid.send().await.unwrap().status(),
                StatusCode::BAD_REQUEST
            );
        }
        listener.abort();
    }

    #[tokio::test]
    async fn disable_during_exchange_drops_late_response() {
        let (a, b) = pair();
        let client = load(&a);
        let server = load(&b);
        let file = a.path().join("sharilla.json");
        let endpoint = Router::new().route(
            RPC,
            post(move || async move {
                fs::remove_file(file).unwrap();
                Json(json!({"title":"late response"}))
            }),
        );
        let listener = server.listen(endpoint, || {}).unwrap();
        assert!(client.call(json!({})).await.is_err());
        assert!(!client.active());
        assert!(client.call(json!({})).await.is_err());
        listener.abort();
    }
}
