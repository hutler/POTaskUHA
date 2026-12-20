//! Local, operator-approved first installation. Existing data are never migrated,
//! re-keyed or adopted by a different service from this command.
use crate::{Args, Fault, Result, internal, local, storage};
use potask_store::SCHEMA_VERSION;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    io::Read,
    net::{SocketAddr, TcpListener},
    path::{Component, Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const RECEIPT: &str = "deployment.json";
const VERSION: &str = env!("CARGO_PKG_VERSION");
const MIN_SPACE: u64 = 64 << 20;

fn conflict() -> Fault {
    Fault::new(
        "deployment_conflict",
        "Условия развёртывания изменились. Проверьте установку и составьте новый план.",
    )
}
fn service_error() -> Fault {
    Fault::new(
        "service_unavailable",
        "Проверьте права, учётную запись и состояние регистрации службы. Не удаляйте каталог данных.",
    )
}
fn unavailable() -> Fault {
    Fault::new(
        "listen_unavailable",
        "Порт занят или адрес недоступен. Проверьте адрес и доверие TLS.",
    )
}
fn digest(data: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(data))
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
fn fields(input: &Value, allowed: &[&str]) -> Result<()> {
    if !input
        .as_object()
        .is_some_and(|o| o.keys().all(|k| allowed.contains(&k.as_str())))
    {
        return Err(Fault::input("Проверьте состав полей deploy."));
    }
    Ok(())
}
fn path_text(p: &Path) -> Result<&str> {
    p.to_str()
        .filter(|s| !s.chars().any(char::is_control))
        .ok_or_else(|| Fault::input("Нужен локальный путь в UTF-8."))
}
fn regular(p: &Path) -> Result<Option<fs::Metadata>> {
    match fs::symlink_metadata(p) {
        Ok(meta) => {
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if meta.file_attributes() & 0x400 != 0 {
                    return Err(conflict());
                }
            }
            if meta.is_symlink() {
                Err(conflict())
            } else {
                Ok(Some(meta))
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(internal()),
    }
}
fn target(path: &Path) -> Result<PathBuf> {
    if path.as_os_str().is_empty() || path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(conflict());
    }
    let root = std::path::absolute(path).map_err(|_| internal())?;
    if root.parent().is_none() || !root.parent().is_some_and(Path::is_dir) {
        return Err(Fault::input(
            "Укажите отдельный каталог внутри существующего каталога.",
        ));
    }
    let text = path_text(&root)?;
    #[cfg(windows)]
    if text.starts_with(r"\\") || text.get(2..).is_none_or(|s| s.contains(':')) {
        return Err(conflict());
    }
    if text.is_empty() {
        return Err(conflict());
    }
    for path in root.ancestors() {
        regular(path)?;
    }
    Ok(root)
}
fn identity(path: &Path) -> Result<String> {
    let metadata = fs::metadata(path).map_err(|_| internal())?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        Ok(format!(
            "{}-{}",
            metadata.creation_time(),
            metadata.file_attributes()
        ))
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok(format!(
            "{}-{}-{}-{}",
            metadata.dev(),
            metadata.ino(),
            metadata.uid(),
            metadata.mode()
        ))
    }
}

struct Config {
    root: PathBuf,
    binary: PathBuf,
    listen: SocketAddr,
}
impl Config {
    fn new(args: &Args) -> Result<Self> {
        if args.listen.port() == 0 {
            return Err(Fault::input("Выберите постоянный ненулевой порт."));
        }
        let binary = env::current_exe().map_err(|_| internal())?;
        path_text(&binary)?;
        Ok(Self {
            root: target(&args.data_dir)?,
            binary,
            listen: args.listen,
        })
    }
    fn bind(&self) -> Result<TcpListener> {
        TcpListener::bind(self.listen).map_err(|_| unavailable())
    }
    async fn probe(&self) -> Result<()> {
        let cert = reqwest::Certificate::from_pem(
            &fs::read(self.root.join("cert.pem")).map_err(|_| internal())?,
        )
        .map_err(|_| conflict())?;
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .tls_built_in_root_certs(false)
            .add_root_certificate(cert)
            .timeout(Duration::from_secs(2))
            .build()
            .map_err(|_| internal())?;
        let mut addr = self.listen;
        if addr.ip().is_unspecified() {
            addr.set_ip(if addr.is_ipv4() {
                std::net::Ipv4Addr::LOCALHOST.into()
            } else {
                std::net::Ipv6Addr::LOCALHOST.into()
            });
        }
        let res = client
            .get(format!("https://{addr}/health"))
            .send()
            .await
            .map_err(|_| unavailable())?;
        if !res.status().is_success() || res.content_length().is_none_or(|n| n > 4096) {
            return Err(unavailable());
        }
        let health: Value = res.json().await.map_err(|_| unavailable())?;
        if health["status"] != "ok" || health["version"] != VERSION {
            return Err(conflict());
        }
        Ok(())
    }
}

struct Inspection {
    status: &'static str,
    fingerprint: String,
    cert: Option<String>,
    receipt: Option<Value>,
    service: bool,
    free: u64,
}
impl Inspection {
    fn existing(&self) -> bool {
        self.cert.is_some()
    }
}

async fn inspect(cfg: &Config, want: Option<bool>) -> Result<Inspection> {
    let root = &cfg.root;
    let exists = regular(root)?.is_some();
    let location = if exists {
        root.as_path()
    } else {
        root.parent().ok_or_else(conflict)?
    };
    let free = potask_store::backup::free_space(location).map_err(storage)?;
    let mut status = if exists { "empty" } else { "missing" };
    let mut receipt = None;
    let mut cert = None;
    if exists && fs::read_dir(root).map_err(|_| conflict())?.next().is_some() {
        for name in [
            "cert.pem",
            "key.pem",
            "potask.db",
            "installation.json",
            RECEIPT,
            "serve.lock",
        ] {
            if let Some(meta) = regular(&root.join(name))?
                && !meta.is_file()
            {
                return Err(conflict());
            }
        }
        let hash = local::check(root)?;
        local::tls(root).await?;
        // Never open the store for a deploy probe: even a read-only SQLite
        // connection can create -shm beside an existing WAL database.
        let mut header = [0u8; 100];
        fs::File::open(root.join("potask.db"))
            .and_then(|mut f| f.read_exact(&mut header))
            .map_err(|_| conflict())?;
        let schema = i32::from_be_bytes(header[60..64].try_into().unwrap());
        if i64::from(schema) != SCHEMA_VERSION {
            return Err(Fault::new(
                "unsupported_version",
                "Нужен отдельный план обновления или восстановления данных.",
            ));
        }
        let file = root.join(RECEIPT);
        if file.exists() {
            let v: Value = serde_json::from_slice(&fs::read(file).map_err(|_| conflict())?)
                .map_err(|_| conflict())?;
            if v["cert_pem_sha256"] != hash
                || v["listen"] != cfg.listen.to_string()
                || !v["service"].is_boolean()
            {
                return Err(conflict());
            }
            receipt = Some(v);
        }
        cert = Some(hash);
        let process_lock = match fs::File::open(root.join("serve.lock")) {
            Ok(file) => match file.try_lock() {
                Ok(()) => false,
                Err(fs::TryLockError::WouldBlock) => true,
                Err(fs::TryLockError::Error(_)) => return Err(internal()),
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
            Err(_) => return Err(internal()),
        };
        if cfg.bind().is_ok() {
            if process_lock {
                return Err(Fault::new(
                    "data_dir_busy",
                    "Каталог занят, но сервер на указанном адресе не запущен.",
                ));
            }
            status = "ready"
        } else {
            if !process_lock {
                return Err(unavailable());
            }
            cfg.probe().await?;
            status = "running"
        }
    } else {
        cfg.bind()?;
        if free < MIN_SPACE {
            return Err(Fault::new(
                "insufficient_space",
                "Для установки требуется 64 МиБ свободного места.",
            ));
        }
    }
    let installed = receipt.as_ref().is_some_and(|r| r["service"] == true);
    let service = want.unwrap_or(installed);
    if cert.is_some() && service != installed {
        return Err(conflict());
    }
    if service {
        if cfg.listen.port() < 1024 || cfg.binary.starts_with(root) {
            return Err(conflict());
        }
        platform::verify(cfg, installed, status == "running")?;
    }
    let database = if cert.is_some() {
        Some(identity(&root.join("potask.db"))?)
    } else {
        None
    };
    let fingerprint =
        digest(json!([status, identity(location)?, database, cert, receipt]).to_string());
    Ok(Inspection {
        status,
        fingerprint,
        cert,
        receipt,
        service,
        free,
    })
}

fn plan(
    cfg: &Config,
    s: &Inspection,
    issued: u64,
    expires: u64,
    observed_free: u64,
) -> Result<Value> {
    let binary = fs::read(&cfg.binary).map_err(|_| internal())?;
    let mut added = Vec::new();
    let mut changed = Vec::new();
    let mut unchanged = vec!["binary", "firewall", "system_trust"];
    if s.existing() {
        unchanged.extend(["database", "tls", "accounts", "projects", "service"])
    } else {
        if s.status == "missing" {
            added.push("directory")
        } else {
            changed.push("directory_permissions")
        }
        added.extend([
            "potask.db",
            "cert.pem",
            "key.pem",
            "installation.json",
            "activation.txt",
            "serve.lock",
            RECEIPT,
        ]);
        if s.service {
            added.push("service");
            changed.push("service_access")
        }
    }
    Ok(json!({
        "format":1,"version":VERSION,"binary":cfg.binary,"binary_sha256":digest(binary),
        "host":platform::host()?,"os":env::consts::OS,"target":cfg.root,"listen":cfg.listen.to_string(),
        "state":s.status,"state_sha256":s.fingerprint,"issued_at":issued,"expires_at":expires,
        "service":s.service,"account":if s.service{platform::ACCOUNT}else{"operator"},
        "tls":if s.existing(){"preserve"}else{"generate_self_signed"},
        "cert_pem_sha256":s.cert,"schema_version":SCHEMA_VERSION,
        "free_bytes":observed_free,"minimum_free_bytes":if s.existing(){0}else{MIN_SPACE},
        "migrations":[],"backup":"none","rollback":if s.existing(){"none"}else if s.service{"stop_unregister_keep_data"}else{"stop_keep_data"},
        "added":added,"changed":changed,"unchanged":unchanged,
    }))
}
fn boolean(v: &Value, key: &str) -> Result<Option<bool>> {
    v.get(key)
        .map(|s| {
            s.as_bool()
                .ok_or_else(|| Fault::input("Нужно логическое значение."))
        })
        .transpose()
}

pub(crate) async fn run(args: &Args, action: &str, input: &Value) -> Result<Value> {
    let cfg = Config::new(args)?;
    match action {
        "plan" => {
            fields(input, &["service", "ttl_seconds"])?;
            let ttl = match input.get("ttl_seconds") {
                None => 900,
                Some(t) => t
                    .as_u64()
                    .filter(|t| (1..=3600).contains(t))
                    .ok_or_else(|| Fault::input("Срок плана от 1 до 3600 секунд."))?,
            };
            let state = inspect(&cfg, boolean(input, "service")?).await?;
            let issued = now();
            let body = plan(&cfg, &state, issued, issued + ttl, state.free)?;
            let hash = digest(body.to_string());
            Ok(
                json!({"status":if state.existing(){"unchanged"}else{"planned"},"plan":body,"sha256":hash}),
            )
        }
        "check" => {
            fields(input, &[])?;
            let s = inspect(&cfg, None).await?;
            if !s.existing() {
                return Err(Fault::new("not_initialized", "Установка не найдена."));
            }
            Ok(
                json!({"status":s.status,"service":s.service,"version":VERSION,"schema_version":SCHEMA_VERSION,
                "listen":cfg.listen.to_string(),"cert_pem_sha256":s.cert,"health_checked":s.status=="running",
                "free_bytes":s.free,"account":if s.service{platform::ACCOUNT}else{"operator"}}),
            )
        }
        "apply" => apply(args, &cfg, input).await,
        _ => Err(Fault::input("Ожидается deploy plan, apply или check.")),
    }
}

async fn apply(args: &Args, cfg: &Config, input: &Value) -> Result<Value> {
    fields(input, &["plan", "approval", "register_service"])?;
    let body = &input["plan"];
    let hash = digest(body.to_string());
    if !body.is_object() || input["approval"] != hash {
        return Err(conflict());
    }
    let service = body["service"].as_bool().ok_or_else(conflict)?;
    if boolean(input, "register_service")?.unwrap_or(false) != service {
        return Err(Fault::new(
            "forbidden",
            "Для службы требуется отдельное решение register_service.",
        ));
    }
    let issued = body["issued_at"].as_u64().ok_or_else(conflict)?;
    let expires = body["expires_at"].as_u64().ok_or_else(conflict)?;
    let free = body["free_bytes"].as_u64().ok_or_else(conflict)?;
    let time = now();
    if issued > time || time >= expires || expires.saturating_sub(issued) > 3600 {
        return Err(Fault::new(
            "approval_expired",
            "Истёк срок решения. Подготовьте новый план.",
        ));
    }
    let state = inspect(cfg, Some(service)).await?;
    let fresh = plan(cfg, &state, issued, expires, free)?;
    let replay = state
        .receipt
        .as_ref()
        .is_some_and(|r| r["approval"] == hash)
        && [
            "host",
            "os",
            "target",
            "listen",
            "binary",
            "binary_sha256",
            "version",
            "service",
            "account",
            "schema_version",
        ]
        .iter()
        .all(|k| fresh[*k] == body[*k]);
    if !replay && fresh != *body {
        return Err(conflict());
    }
    if state.existing() {
        return Ok(json!({"status":"unchanged","service":service,"cert_pem_sha256":state.cert}));
    }
    let reserved = cfg.bind()?;
    if now() >= expires {
        return Err(Fault::new("approval_expired", "Истёк срок решения."));
    }
    if state.status == "missing" {
        fs::create_dir(&cfg.root).map_err(|_| conflict())?;
    } else if !regular(&cfg.root)?.is_some_and(|meta| meta.is_dir())
        || fs::read_dir(&cfg.root)
            .map_err(|_| conflict())?
            .next()
            .is_some()
    {
        return Err(conflict());
    }
    let created = local::init(args).await?;
    if created["status"] != "initialized" {
        return Err(conflict());
    }
    let cert = &created["cert_pem_sha256"];
    local::write(
        &cfg.root,
        RECEIPT,
        &json!({"approval":hash,"listen":cfg.listen.to_string(),
        "service":service,"cert_pem_sha256":cert})
        .to_string(),
    )?;
    drop(reserved);
    if service {
        platform::register(cfg)?;
        for _ in 0..40 {
            if cfg.probe().await.is_ok() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        cfg.probe().await?;
        platform::verify(cfg, true, true)?;
    }
    Ok(
        json!({"status":"installed","cert_pem_sha256":cert,"service":service,"activation_file":"activation.txt"}),
    )
}

#[cfg(windows)]
pub(crate) use platform::service;

#[cfg(windows)]
mod platform {
    use super::*;
    use clap::Parser;
    use std::{
        ffi::c_void,
        process::Command,
        ptr::{null, null_mut},
        sync::{
            OnceLock,
            atomic::{AtomicPtr, Ordering},
        },
    };
    use windows_sys::Win32::{
        Foundation::{ERROR_CALL_NOT_IMPLEMENTED, ERROR_SERVICE_DOES_NOT_EXIST, GetLastError},
        System::{
            Services::*,
            SystemInformation::{ComputerNameDnsHostname, GetComputerNameExW, GetSystemDirectoryW},
        },
    };

    const NAME: &str = "POTaskUHA";
    pub(super) const ACCOUNT: &str = r"NT SERVICE\POTaskUHA";
    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain([0]).collect()
    }
    pub(super) fn host() -> Result<String> {
        let mut buf = [0u16; 256];
        let mut n = buf.len() as u32;
        // SAFETY: n is the capacity in UTF-16 code units, overwritten with length.
        if unsafe { GetComputerNameExW(ComputerNameDnsHostname, buf.as_mut_ptr(), &mut n) } == 0 {
            return Err(internal());
        }
        String::from_utf16(&buf[..n as usize]).map_err(|_| internal())
    }
    fn command(c: &Config) -> Result<String> {
        let exe = path_text(&c.binary)?;
        let data = path_text(&c.root)?;
        if exe.contains(['"', '%']) || data.contains(['"', '%']) {
            return Err(conflict());
        }
        Ok(format!(
            r#""{exe}" --data-dir "{data}" --listen {} service"#,
            c.listen
        ))
    }
    struct Handle(SC_HANDLE);
    impl Drop for Handle {
        fn drop(&mut self) {
            // SAFETY: this wrapper owns a single successful SCM handle.
            unsafe {
                CloseServiceHandle(self.0);
            }
        }
    }
    fn manager(create: bool) -> Result<Handle> {
        let mask = if create {
            SC_MANAGER_CREATE_SERVICE
        } else {
            SC_MANAGER_CONNECT
        };
        // SAFETY: both null names select the current machine's active database.
        let h = unsafe { OpenSCManagerW(null(), null(), mask) };
        if h.is_null() {
            return Err(service_error());
        }
        Ok(Handle(h))
    }

    pub(super) fn verify(c: &Config, installed: bool, running: bool) -> Result<()> {
        let expected = command(c)?;
        let scm = manager(!installed)?;
        // SAFETY: a valid SCM handle and live NUL-terminated name are passed.
        let h = unsafe {
            OpenServiceW(
                scm.0,
                wide(NAME).as_ptr(),
                SERVICE_QUERY_STATUS | SERVICE_QUERY_CONFIG,
            )
        };
        if h.is_null() {
            // SAFETY: no other Windows call has run since OpenServiceW.
            return if !installed && unsafe { GetLastError() } == ERROR_SERVICE_DOES_NOT_EXIST {
                Ok(())
            } else {
                Err(service_error())
            };
        }
        let service = Handle(h);
        if !installed {
            return Err(conflict());
        }
        let mut state = SERVICE_STATUS::default();
        // QueryServiceConfigW returns strings inside its aligned output buffer.
        let mut buf = [0usize; 1024];
        let mut needed = 0;
        let raw = buf.as_mut_ptr().cast::<QUERY_SERVICE_CONFIGW>();
        // SAFETY: valid service handle, aligned 8 KiB buffer on Windows x64, and
        // live out-parameters. Compare strings without reading outside the buffer.
        let config = unsafe {
            if QueryServiceConfigW(service.0, raw, size_of_val(&buf) as u32, &mut needed) == 0
                || QueryServiceStatus(service.0, &mut state) == 0
            {
                return Err(service_error());
            }
            *raw
        };
        let matches = |p: *mut u16, s: &str| {
            let expected = wide(s);
            let start = p as usize;
            let end = buf.as_ptr() as usize + size_of_val(&buf);
            if start < buf.as_ptr() as usize
                || start.saturating_add(expected.len() * 2) > end
                || !p.is_aligned()
            {
                return false;
            }
            // SAFETY: checked containment and alignment; buf is still alive.
            unsafe { std::slice::from_raw_parts(p, expected.len()) == expected }
        };
        if !matches(config.lpServiceStartName, ACCOUNT)
            || !matches(config.lpBinaryPathName, &expected)
            || config.dwStartType != SERVICE_AUTO_START
            || config.dwServiceType != SERVICE_WIN32_OWN_PROCESS
            || state.dwCurrentState
                != if running {
                    SERVICE_RUNNING
                } else {
                    SERVICE_STOPPED
                }
        {
            return Err(conflict());
        }
        Ok(())
    }

    fn grant(root: &Path) -> Result<()> {
        let mut buf = [0u16; 1024];
        // SAFETY: GetSystemDirectoryW accepts the capacity in UTF-16 units.
        let n = unsafe { GetSystemDirectoryW(buf.as_mut_ptr(), buf.len() as u32) } as usize;
        if n == 0 || n >= buf.len() {
            return Err(service_error());
        }
        let tool = PathBuf::from(String::from_utf16(&buf[..n]).map_err(|_| service_error())?)
            .join("icacls.exe");
        for (file, mode) in [
            ("", "(OI)(CI)M"),
            ("cert.pem", "R"),
            ("key.pem", "R"),
            ("installation.json", "R"),
            ("potask.db", "M"),
            ("serve.lock", "M"),
        ] {
            let path = if file.is_empty() {
                root.to_owned()
            } else {
                root.join(file)
            };
            if !Command::new(&tool)
                .arg(path)
                .arg("/grant:r")
                .arg(format!("{ACCOUNT}:{mode}"))
                .output()
                .is_ok_and(|o| o.status.success())
            {
                return Err(service_error());
            }
        }
        Ok(())
    }
    pub(super) fn register(c: &Config) -> Result<()> {
        let scm = manager(true)?;
        let name = wide(NAME);
        let cmd = wide(&command(c)?);
        let user = wide(ACCOUNT);
        // SAFETY: all pointers are either optional null fields or live strings.
        // CreateServiceW fails closed when another service took the name.
        let raw = unsafe {
            CreateServiceW(
                scm.0,
                name.as_ptr(),
                name.as_ptr(),
                SERVICE_START,
                SERVICE_WIN32_OWN_PROCESS,
                SERVICE_AUTO_START,
                SERVICE_ERROR_NORMAL,
                cmd.as_ptr(),
                null(),
                null_mut(),
                null(),
                user.as_ptr(),
                null(),
            )
        };
        if raw.is_null() {
            return Err(service_error());
        }
        let service = Handle(raw);
        grant(&c.root)?;
        // SAFETY: handle has SERVICE_START; no extra argv are passed.
        if unsafe { StartServiceW(service.0, 0, null()) } == 0 {
            return Err(service_error());
        }
        Ok(())
    }

    static SERVER: OnceLock<axum_server::Handle<SocketAddr>> = OnceLock::new();
    static CONTROL: AtomicPtr<c_void> = AtomicPtr::new(null_mut());
    fn report(state: u32, code: u32) {
        let status = SERVICE_STATUS {
            dwServiceType: SERVICE_WIN32_OWN_PROCESS,
            dwCurrentState: state,
            dwControlsAccepted: if state == SERVICE_RUNNING {
                SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN
            } else {
                0
            },
            dwWin32ExitCode: code,
            dwWaitHint: if matches!(state, SERVICE_START_PENDING | SERVICE_STOP_PENDING) {
                20000
            } else {
                0
            },
            ..Default::default()
        };
        // SAFETY: SCM supplies this handle for the duration of ServiceMain.
        unsafe {
            SetServiceStatus(CONTROL.load(Ordering::Acquire), &status);
        }
    }
    unsafe extern "system" fn control(action: u32, _: u32, _: *mut c_void, _: *mut c_void) -> u32 {
        match action {
            SERVICE_CONTROL_STOP | SERVICE_CONTROL_SHUTDOWN => {
                report(SERVICE_STOP_PENDING, 0);
                if let Some(h) = SERVER.get() {
                    h.graceful_shutdown(Some(Duration::from_secs(8)))
                }
                0
            }
            SERVICE_CONTROL_INTERROGATE => 0,
            _ => ERROR_CALL_NOT_IMPLEMENTED,
        }
    }
    fn run_server() -> Result<()> {
        let args = Args::try_parse().map_err(|_| service_error())?;
        let handle = SERVER.get_or_init(axum_server::Handle::new);
        let runtime = tokio::runtime::Runtime::new().map_err(|_| internal())?;
        runtime.block_on(async {
            let start = local::serve(&args, handle.clone());
            tokio::pin!(start);
            tokio::select! {
                result=&mut start=>result.map(|_|()),
                ready=handle.listening()=>{
                    ready.ok_or_else(service_error)?;
                    report(SERVICE_RUNNING,0);
                    start.await.map(|_|())
                }
            }
        })
    }
    unsafe extern "system" fn service_main(_: u32, _: *mut *mut u16) {
        // SAFETY: control uses only process-lifetime state and matches HandlerEx.
        let handle =
            unsafe { RegisterServiceCtrlHandlerExW(wide(NAME).as_ptr(), Some(control), null()) };
        if handle.is_null() {
            return;
        }
        CONTROL.store(handle, Ordering::Release);
        report(SERVICE_START_PENDING, 0);
        let ok = std::panic::catch_unwind(run_server).is_ok_and(|r| r.is_ok());
        report(SERVICE_STOPPED, if ok { 0 } else { 1 });
    }
    pub(crate) fn service() -> Result<Value> {
        let mut name = wide(NAME);
        let table = [
            SERVICE_TABLE_ENTRYW {
                lpServiceName: name.as_mut_ptr(),
                lpServiceProc: Some(service_main),
            },
            SERVICE_TABLE_ENTRYW::default(),
        ];
        // SAFETY: the terminated table and name live until the dispatcher returns.
        if unsafe { StartServiceCtrlDispatcherW(table.as_ptr()) } == 0 {
            return Err(service_error());
        }
        Ok(json!({"status":"stopped"}))
    }
}

#[cfg(unix)]
mod platform {
    use super::*;
    use std::{
        io::Write,
        os::unix::fs::{MetadataExt, OpenOptionsExt, chown},
        process::Command,
    };
    const UNIT: &str = "/etc/systemd/system/potask.service";
    pub(super) const ACCOUNT: &str = "potask";

    fn account_error() -> Fault {
        Fault::new(
            "service_unavailable",
            "Проверьте системного пользователя potask, одноимённую основную группу, отсутствие дополнительных групп и запрет входа.",
        )
    }

    pub(super) fn host() -> Result<String> {
        let id = fs::read_to_string("/etc/machine-id").map_err(|_| internal())?;
        let name = fs::read_to_string("/proc/sys/kernel/hostname").map_err(|_| internal())?;
        Ok(format!("{}-{}", name.trim(), &digest(id.trim())[..16]))
    }

    fn account() -> Result<(u32, u32)> {
        let users = fs::read_to_string("/etc/passwd").map_err(|_| service_error())?;
        let fields = users
            .lines()
            .find(|line| line.starts_with("potask:"))
            .ok_or_else(service_error)?
            .split(':')
            .collect::<Vec<_>>();
        let number = |s: &str| {
            s.parse::<u32>()
                .ok()
                .filter(|n| *n > 0 && *n < u32::MAX)
                .ok_or_else(service_error)
        };
        if fields.len() != 7
            || !matches!(
                fields[6],
                "/usr/sbin/nologin" | "/sbin/nologin" | "/bin/false"
            )
        {
            return Err(service_error());
        }
        let (uid, gid) = (number(fields[2])?, number(fields[3])?);
        let groups = fs::read_to_string("/etc/group").map_err(|_| service_error())?;
        let mut own_group = false;
        for line in groups.lines() {
            let group = line.split(':').collect::<Vec<_>>();
            if group.len() != 4 {
                continue;
            }
            if group[0] == ACCOUNT && group[2].parse::<u32>().ok() == Some(gid) {
                own_group = true
            } else if group[3].split(',').any(|name| name == ACCOUNT) {
                return Err(service_error());
            }
        }
        if !own_group {
            return Err(service_error());
        }
        Ok((uid, gid))
    }

    fn unit(c: &Config) -> Result<String> {
        let binary = path_text(&c.binary)?;
        let data = path_text(&c.root)?;
        for path in [binary, data] {
            // Compare components relative to the filesystem root. Adjacent
            // literals in ELF .rodata must not look like a user's home path.
            let relative = Path::new(path)
                .strip_prefix("/")
                .map_err(|_| service_error())?;
            if path.contains(['"', '%', '$', '\\'])
                || ["tmp", "var/tmp", "root", "home", "run/user"]
                    .iter()
                    .any(|base| relative.starts_with(base))
            {
                return Err(service_error());
            }
        }
        Ok(format!(
            "[Unit]\nDescription=POTaskUHA\nAfter=network.target\n\n\
            [Service]\nType=exec\nUser=potask\nGroup=potask\nUMask=0077\n\
            ExecStart=\"{binary}\" --data-dir \"{data}\" --listen {} serve\n\
            Restart=on-failure\nNoNewPrivileges=yes\nCapabilityBoundingSet=\nPrivateTmp=yes\n\
            PrivateDevices=yes\nProtectHome=yes\nProtectSystem=strict\nReadWritePaths=\"{data}\"\n\
            ProtectKernelTunables=yes\nProtectControlGroups=yes\nProtectKernelModules=yes\n\
            RestrictSUIDSGID=yes\n\n[Install]\nWantedBy=multi-user.target\n",
            c.listen
        ))
    }
    fn systemctl(args: &[&str]) -> Result<String> {
        let out = Command::new("/usr/bin/systemctl")
            .env_clear()
            .env("LC_ALL", "C")
            .arg("--system")
            .arg("--no-pager")
            .args(args)
            .output()
            .map_err(|_| service_error())?;
        let text = String::from_utf8(out.stdout).map_err(|_| service_error())?;
        let missing = args.first() == Some(&"show")
            && out.status.code() == Some(4)
            && text.lines().any(|line| line == "LoadState=not-found");
        if !out.status.success() && !missing {
            return Err(Fault::new(
                "service_unavailable",
                "systemctl не подтвердил состояние службы. Проверьте системный экземпляр systemd и доступ к нему.",
            ));
        }
        Ok(text)
    }
    pub(super) fn verify(c: &Config, installed: bool, running: bool) -> Result<()> {
        let (uid, gid) = account().map_err(|_| account_error())?;
        if !installed
            && fs::metadata("/proc/self")
                .map_err(|_| service_error())?
                .uid()
                != 0
        {
            return Err(Fault::new(
                "service_unavailable",
                "Для регистрации службы нужны полномочия root.",
            ));
        }
        let text = unit(c).map_err(|_| {
            Fault::new(
                "service_unavailable",
                "Проверьте ограничения systemd для путей к программе и данным.",
            )
        })?;
        for p in c
            .binary
            .ancestors()
            .chain(c.root.parent().into_iter().flat_map(Path::ancestors))
        {
            let meta = regular(p)?.ok_or_else(service_error)?;
            if meta.uid() != 0 || meta.mode() & 0o022 != 0 {
                return Err(Fault::new(
                    "service_unavailable",
                    "Файл программы и родительские каталоги должны принадлежать root без права записи группе и остальным.",
                ));
            }
        }
        let props = systemctl(&[
            "show",
            "potask.service",
            "--property=LoadState,FragmentPath,DropInPaths,UnitFileState,NeedDaemonReload,ActiveState,User,Group,MainPID",
        ])?;
        let has = |item: &str| props.lines().any(|l| l == item);
        if installed {
            if !has("LoadState=loaded")
                || !has("User=potask")
                || !has("Group=potask")
                || !has("UnitFileState=enabled")
                || !has("NeedDaemonReload=no")
                || !has("FragmentPath=/etc/systemd/system/potask.service")
                || !has(if running {
                    "ActiveState=active"
                } else {
                    "ActiveState=inactive"
                })
                || fs::read_to_string(UNIT).map_err(|_| conflict())? != text
            {
                return Err(conflict());
            }
            if running {
                let pid = props
                    .lines()
                    .find_map(|s| s.strip_prefix("MainPID="))
                    .and_then(|s| s.parse::<u32>().ok())
                    .filter(|p| *p > 0)
                    .ok_or_else(conflict)?;
                let status =
                    fs::read_to_string(format!("/proc/{pid}/status")).map_err(|_| conflict())?;
                for (field, id) in [("Uid:", uid), ("Gid:", gid)] {
                    if status
                        .lines()
                        .find_map(|s| s.strip_prefix(field))
                        .and_then(|s| s.split_whitespace().nth(1))
                        .and_then(|s| s.parse::<u32>().ok())
                        != Some(id)
                    {
                        return Err(conflict());
                    }
                }
            }
        } else if regular(Path::new(UNIT))?.is_some() || !has("LoadState=not-found") {
            return Err(conflict());
        }
        if props
            .lines()
            .any(|l| l.starts_with("DropInPaths=") && l != "DropInPaths=")
        {
            return Err(conflict());
        }
        Ok(())
    }
    pub(super) fn register(c: &Config) -> Result<()> {
        let (uid, gid) = account()?;
        let text = unit(c)?;
        let mut file = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o644)
            .open(UNIT)
            .map_err(|_| service_error())?;
        file.write_all(text.as_bytes())
            .and_then(|_| file.sync_all())
            .map_err(|_| service_error())?;
        for name in [
            "cert.pem",
            "key.pem",
            "installation.json",
            "potask.db",
            "serve.lock",
        ] {
            chown(c.root.join(name), Some(uid), Some(gid)).map_err(|_| service_error())?;
        }
        chown(&c.root, Some(uid), Some(gid)).map_err(|_| service_error())?;
        systemctl(&["daemon-reload"])?;
        systemctl(&["enable", "--now", "potask.service"])?;
        Ok(())
    }
}
