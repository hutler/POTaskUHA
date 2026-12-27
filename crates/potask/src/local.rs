use crate::{Args, Fault, Result, internal, storage};
use axum_server::tls_rustls::RustlsConfig;
use potask_store::Store;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::Write,
    net::TcpListener,
    path::Path,
};
use tokio_rustls::rustls::pki_types::{CertificateDer, pem::PemObject};
use uuid::Uuid;

const REQUIRED: [&str; 4] = ["potask.db", "cert.pem", "key.pem", "installation.json"];

#[cfg(windows)]
pub(crate) fn private(path: &Path) -> Result<()> {
    use std::process::Command;
    let sys = std::env::var_os("SystemRoot")
        .map(std::path::PathBuf::from)
        .ok_or_else(internal)?
        .join("System32");
    let who = Command::new(sys.join("whoami.exe"))
        .args(["/user", "/fo", "csv", "/nh"])
        .output()
        .map_err(|_| internal())?;
    let who = String::from_utf8_lossy(&who.stdout);
    let sid = who
        .trim()
        .split(',')
        .next_back()
        .unwrap_or("")
        .trim_matches('"');
    if !sid.starts_with("S-1-") || !sid[2..].bytes().all(|b| b.is_ascii_digit() || b == b'-') {
        return Err(internal());
    }
    let perm = if path.is_dir() { "(OI)(CI)F" } else { "F" };
    let acl = Command::new(sys.join("icacls.exe"))
        .arg(path)
        .args(["/inheritance:r", "/grant:r", &format!("*{sid}:{perm}")])
        .output()
        .map_err(|_| internal())?;
    if !acl.status.success() {
        return Err(Fault::new(
            "forbidden",
            "Не удалось ограничить доступ к данным",
        ));
    }
    Ok(())
}
#[cfg(unix)]
pub(crate) fn private(path: &Path) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(
        path,
        fs::Permissions::from_mode(if path.is_dir() { 0o700 } else { 0o600 }),
    )
    .map_err(|_| internal())
}

pub fn new_file(path: &Path) -> Result<File> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let file = opts
        .open(path)
        .map_err(|_| Fault::input("Нужен новый файл с доступом на запись"))?;
    private(path)?;
    Ok(file)
}
pub(crate) fn write(root: &Path, name: &str, s: &str) -> Result<()> {
    let mut file = new_file(&root.join(name))?;
    file.write_all(s.as_bytes())
        .and_then(|_| file.sync_all())
        .map_err(|_| internal())
}
fn incomplete() -> Fault {
    Fault::new(
        "incomplete_installation",
        "Каталог неполон или повреждён. Не перезаписывайте данные.",
    )
}
pub(crate) fn locked(root: &Path) -> Result<File> {
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(root.join("serve.lock"))
        .map_err(|_| internal())?;
    lock.try_lock()
        .map_err(|_| Fault::new("data_dir_busy", "Каталог уже занят другим процессом"))?;
    Ok(lock)
}
pub(crate) fn check(root: &Path) -> Result<String> {
    if !root.exists() {
        return Err(Fault::new(
            "not_initialized",
            "Сначала выполните potask init",
        ));
    }
    for name in REQUIRED {
        if !root.join(name).is_file() {
            return Err(incomplete());
        }
    }
    let manifest: Value = serde_json::from_slice(
        &fs::read(root.join("installation.json")).map_err(|_| incomplete())?,
    )
    .map_err(|_| incomplete())?;
    let fingerprint = format!(
        "{:x}",
        Sha256::digest(fs::read(root.join("cert.pem")).map_err(|_| incomplete())?)
    );
    if manifest["cert_pem_sha256"] != fingerprint || manifest["version"] != 1 {
        return Err(incomplete());
    }
    let mut sig = [0; 16];
    use std::io::Read;
    File::open(root.join("potask.db"))
        .and_then(|mut f| f.read_exact(&mut sig))
        .map_err(|_| incomplete())?;
    if &sig != b"SQLite format 3\0" {
        return Err(incomplete());
    }
    Ok(fingerprint)
}
// Browsers display the leaf certificate fingerprint, not the digest of the PEM file.
fn cert_der_sha256(root: &Path) -> Result<String> {
    let leaf = CertificateDer::from_pem_file(root.join("cert.pem")).map_err(|_| incomplete())?;
    Ok(format!("{:x}", Sha256::digest(leaf.as_ref())))
}

pub(crate) async fn tls(root: &Path) -> Result<RustlsConfig> {
    RustlsConfig::from_pem_file(root.join("cert.pem"), root.join("key.pem"))
        .await
        .map_err(|_| Fault::new("tls_invalid", "Проверьте сертификат и ключ сервера"))
}
pub async fn init(args: &Args) -> Result<Value> {
    let root = &args.data_dir;
    fs::create_dir_all(root).map_err(|_| internal())?;
    if fs::read_dir(root).map_err(|_| internal())?.next().is_some() {
        let hash = check(root)?;
        tls(root).await?;
        return Ok(json!({"status":"unchanged","cert_pem_sha256":hash,
            "cert_der_sha256":cert_der_sha256(root)?}));
    }
    private(root)?;
    let _lock = locked(root)?;
    if REQUIRED.iter().any(|name| root.join(name).exists()) {
        return Err(incomplete());
    }
    let activation = activation_code();
    Store::init(root, &activation).map_err(storage)?;
    identity(args, &activation)
}

pub(crate) fn identity(args: &Args, activation: &str) -> Result<Value> {
    let root = &args.data_dir;
    let mut names = vec!["localhost".to_string(), "127.0.0.1".into(), "::1".into()];
    let ip = args.listen.ip();
    if !ip.is_loopback() && !ip.is_unspecified() {
        names.push(ip.to_string())
    }
    let identity = rcgen::generate_simple_self_signed(names).map_err(|_| internal())?;
    let cert = identity.cert.pem();
    let hash = format!("{:x}", Sha256::digest(cert.as_bytes()));
    write(root, "cert.pem", &cert)?;
    write(root, "key.pem", &identity.signing_key.serialize_pem())?;
    write(root, "activation.txt", activation)?;
    write(
        root,
        "installation.json",
        &json!({"version":1,"cert_pem_sha256":hash}).to_string(),
    )?;
    Ok(json!({
        "status":"initialized",
        "cert_pem_sha256":check(root)?,
        "cert_der_sha256":cert_der_sha256(root)?,
        "activation_file":"activation.txt",
        "activation_valid_hours":24
    }))
}
pub(crate) fn activation_code() -> String {
    Uuid::new_v4().simple().to_string() + &Uuid::new_v4().simple().to_string()
}

// Recovery before the first account exists. Never rotate credentials during init.
pub fn renew(args: &Args) -> Result<Value> {
    let root = &args.data_dir;
    check(root)?;
    let _lock = locked(root)?;
    let path = args
        .out
        .as_ref()
        .ok_or_else(|| Fault::input("Укажите --out для нового кода"))?;
    let code = activation_code();
    let mut f = new_file(path)?;
    f.write_all(code.as_bytes())
        .and_then(|_| f.sync_all())
        .map_err(|_| internal())?;
    drop(f);
    if let Err(e) = Store::renew_activation(root, &code) {
        let _ = fs::remove_file(path);
        return Err(storage(e));
    }
    Ok(json!({"status":"renewed","activation_valid_hours":24}))
}
pub async fn start(args: &Args, run_server: bool) -> Result<Value> {
    if run_server {
        serve(args, axum_server::Handle::new()).await
    } else {
        start_with(args, None).await
    }
}

pub(crate) async fn serve(
    args: &Args,
    handle: axum_server::Handle<std::net::SocketAddr>,
) -> Result<Value> {
    start_with(args, Some(handle)).await
}

async fn start_with(
    args: &Args,
    handle: Option<axum_server::Handle<std::net::SocketAddr>>,
) -> Result<Value> {
    let root = &args.data_dir;
    let hash = check(root)?;
    let _lock = locked(root)?;
    let config = tls(root).await?;
    crate::update::ready(root)?;
    if potask_store::backup::paused(root).map_err(storage)? && !args.listen.ip().is_loopback() {
        return Err(Fault::new(
            "recovery_pending",
            "До подтверждения восстановления используйте локальный адрес.",
        ));
    }
    let version = crate::maintenance::schema(&crate::maintenance::open(root, false)?)?;
    let listener = TcpListener::bind(args.listen)
        .map_err(|_| Fault::new("listen_unavailable", "Порт занят или адрес недоступен"))?;
    let Some(handle) = handle else {
        return Ok(
            json!({"status":"ready","cert_pem_sha256":hash,"listen":args.listen.to_string(),"schema":version,
                "cert_der_sha256":cert_der_sha256(root)?,
                "migration_required":version!=potask_store::SCHEMA_VERSION,"version":env!("CARGO_PKG_VERSION")}),
        );
    };
    let store = Store::open_service(root).map_err(storage)?;
    // The listener handed off to Tokio must not block a runtime worker on accept.
    listener.set_nonblocking(true).map_err(|_| internal())?;
    let addr = listener.local_addr().map_err(|_| internal())?;
    // The adapter is optional. Its listener lives only as long as this invocation of serve.
    let adapter = crate::knowledge::start(root, &store).unwrap_or_else(|_| {
        eprintln!("SHARillA отключена. Проверьте конфигурацию адаптера и выделенный порт.");
        None
    });
    if adapter.is_none() {
        crate::knowledge::disable(&store);
    }
    let transport = adapter.as_ref().map(|(transport, _)| transport.clone());
    let psina = crate::psina::Supervisor::connect(&store, addr)?;
    eprintln!("POTaskUHA {} https://{addr}", env!("CARGO_PKG_VERSION"));
    axum_server::from_tcp_rustls(listener, config)
        .map_err(|_| internal())?
        .handle(handle)
        .serve(crate::http::router(store, transport, psina).into_make_service())
        .await
        .map_err(|_| internal())?;
    Ok(json!({"status":"stopped"}))
}
