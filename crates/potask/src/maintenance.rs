//! Offline operations on the service host. No API credentials, project queries
//! or user-controlled log messages belong in the diagnostics response.
use crate::{Args, Fault, Result, internal, local, storage};
use potask_store::{SCHEMA_VERSION, backup};
use rusqlite::{Connection, OpenFlags};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    time::{Instant, SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

pub(super) fn changed() -> Fault {
    Fault::new(
        "plan_changed",
        "Операция, срок или состояние изменились. Подготовьте новый план.",
    )
}
pub(super) fn fields(v: &Value, allowed: &[&str]) -> Result<()> {
    if !v
        .as_object()
        .is_some_and(|o| o.keys().all(|k| allowed.contains(&k.as_str())))
    {
        return Err(Fault::input("Проверьте поля локальной команды."));
    }
    Ok(())
}
pub(super) fn text<'a>(v: &'a Value, key: &str) -> Result<&'a str> {
    v[key]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| Fault::input(&format!("Укажите {key}.")))
}
pub(super) fn hex(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
pub(super) fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
pub(super) fn absolute(path: &Path) -> Result<PathBuf> {
    let p = std::path::absolute(path).map_err(|_| internal())?;
    if p.file_name().is_none()
        || p.to_str().is_none()
        || p.components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err(Fault::input(
            "Укажите отдельный каталог или файл без переходов ..",
        ));
    }
    Ok(p)
}
fn host() -> String {
    let id = if cfg!(windows) {
        std::env::var("COMPUTERNAME").ok()
    } else {
        fs::read_to_string("/etc/machine-id")
            .ok()
            .or_else(|| fs::read_to_string("/etc/hostname").ok())
    };
    hex(id.unwrap_or_default())
}
pub(super) fn plan(args: &Args, op: &str, details: Value, expires: u64) -> Value {
    json!({"operation":op,"version":env!("CARGO_PKG_VERSION"),"host":host(),
      "target":std::path::absolute(&args.data_dir).ok(),"listen":args.listen.to_string(),"expires":expires,"details":details})
}
pub(super) fn preview(plan: Value) -> Value {
    json!({"status":"planned","sha256":hex(plan.to_string()),"plan":plan})
}
pub(super) fn accepted<'a>(args: &Args, op: &str, input: &'a Value) -> Result<&'a Value> {
    fields(input, &["plan", "approval"])?;
    let v = &input["plan"];
    let expires = v["expires"].as_u64().ok_or_else(changed)?;
    if expires <= now()
        || expires > now() + 900
        || v != &plan(args, op, v["details"].clone(), expires)
        || input["approval"] != hex(v.to_string())
    {
        return Err(changed());
    }
    Ok(&v["details"])
}
pub(super) fn open(root: &Path, write: bool) -> Result<Connection> {
    let flags = if write {
        OpenFlags::SQLITE_OPEN_READ_WRITE
    } else {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    };
    Connection::open_with_flags(root.join("potask.db"), flags).map_err(|_| internal())
}
pub(super) fn schema(db: &Connection) -> Result<i64> {
    let n = db
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .map_err(|_| internal())?;
    if !(1..=SCHEMA_VERSION).contains(&n) {
        return Err(Fault::new(
            "unsupported_version",
            "Формат базы несовместим с этой версией.",
        ));
    }
    Ok(n)
}
fn number(db: &Connection, q: &str) -> Result<i64> {
    db.query_row(q, [], |r| r.get(0)).map_err(|_| internal())
}
fn inspect_source(binding: &potask_connectors::Binding, probe: bool) -> Value {
    use potask_connectors::Fault::*;
    let (state, retry) = if !probe {
        ("not_probed", "support probe")
    } else {
        match binding.fetch("") {
            Ok(p) if p.rejects.is_empty() => ("reachable", "none"),
            Ok(_) => ("quarantined", "check_export"),
            Err(Offline) => ("unavailable", "retry_after_source_recovery"),
            Err(Denied) => ("forbidden", "check_local_access"),
            Err(Invalid) => ("invalid", "check_profile_or_export"),
            Err(Integrity) => ("integrity", "verify_package"),
        }
    };
    json!({"service":binding.source.kind,"state":state,"retry":retry})
}
async fn support(args: &Args, v: &Value, probe: bool) -> Result<Value> {
    fields(v, &["backup"])?;
    let at = Instant::now();
    let root = &args.data_dir;
    local::check(root)?;
    local::tls(root).await?;
    let db = open(root, false)?;
    let version = schema(&db)?;
    let paused = backup::paused(root).map_err(storage)?;
    let service = match crate::deploy::run(args, "check", &json!({})).await {
        Ok(s) => s["status"].as_str().unwrap_or("unknown").to_owned(),
        Err(e) => match e.code.as_str() {
            "forbidden" => "forbidden",
            "listen_unavailable" => "unavailable",
            _ => "check_failed",
        }
        .into(),
    };
    let (config, sources) = match potask_connectors::bindings(root) {
        Ok(list) => (
            "valid",
            list.iter()
                .map(|b| inspect_source(b, probe && !paused))
                .collect::<Vec<_>>(),
        ),
        Err(_) => ("invalid", vec![]),
    };
    let queue = if version >= 3 {
        let mut stmt = db
            .prepare(
                "SELECT kind,status,count(*),max(attempts),max(max(coalesce(unixepoch()-due,0),0))
         FROM connections WHERE active GROUP BY kind,status ORDER BY kind,status",
            )
            .map_err(|_| internal())?;
        let rows=stmt.query_map([],|r|{
            let kind:String=r.get(0)?;
            let state:String=r.get(1)?;
            let kind=match kind.as_str(){"git"|"lode"|"smelter"|"shnir"=>kind.as_str(),_=>"unknown"};
            let state=match state.as_str(){"queued"|"online"|"retry"|"quarantined"|"unavailable"=>state.as_str(),_=>"unknown"};
            Ok(json!({"service":kind,"status":state,"count":r.get::<_,i64>(2)?,"attempts":r.get::<_,i64>(3)?,
                "overdue_seconds":r.get::<_,i64>(4)?}))
        }).map_err(|_|internal())?.collect::<rusqlite::Result<Vec<_>>>().map_err(|_|internal())?;
        json!({"connections":rows,"refresh":number(&db,"SELECT count(*) FROM refresh_requests")?,
          "queued":number(&db,"SELECT count(*) FROM assignments WHERE status='queued'")?,
          "running":number(&db,"SELECT count(*) FROM assignments WHERE status='running'")?,
          "oldest_seconds":number(&db,"SELECT coalesce(max(unixepoch()-unixepoch(created_at)),0) FROM assignments WHERE status='queued'")?})
    } else {
        Value::Null
    };
    let copy = if v.get("backup").is_some() {
        match backup::verify(Path::new(text(v, "backup")?)) {
            Ok(b) => {
                json!({"state":"verified","created_at":b["created_at"].as_str().filter(|s|s.len()<=32 && s.bytes().all(|c|c.is_ascii_digit()||b"T-.:Z+".contains(&c))),"bytes":b["bytes"]})
            }
            Err(_) => json!({"state":"invalid","retry":"backup verify"}),
        }
    } else {
        json!({"state":"not_supplied"})
    };
    let report = json!({"operation_id":Uuid::new_v4().to_string(),"version":env!("CARGO_PKG_VERSION"),
        "os":std::env::consts::OS,"stage":if probe{"probe"}else{"inspect"},"status":service,
        "schema":version,"expected_schema":SCHEMA_VERSION,"migration_required":version!=SCHEMA_VERSION,
        "paused":paused,"profile":config,"sources":sources,"queue":queue,"backup":copy,
        "free_bytes":backup::free_space(root).map_err(storage)?,"elapsed_ms":at.elapsed().as_millis(),
        "retry":"deploy check / support probe"});
    if let Some(p) = &args.out {
        local::new_file(p)?
            .write_all(report.to_string().as_bytes())
            .map_err(|_| internal())?
    }
    Ok(report)
}
fn restore_details(args: &Args, path: &Path) -> Result<Value> {
    let root = absolute(&args.data_dir)?;
    if !args.listen.ip().is_loopback() {
        return Err(Fault::input(
            "Пробное восстановление доступно только на локальном адресе.",
        ));
    }
    if root.try_exists().map_err(|_| internal())?
        && (!fs::symlink_metadata(&root)
            .map_err(|_| internal())?
            .is_dir()
            || fs::read_dir(&root)
                .map_err(|_| internal())?
                .next()
                .is_some())
    {
        return Err(Fault::new(
            "target_not_empty",
            "Нужен новый или пустой каталог.",
        ));
    }
    let source = absolute(path)?;
    if root.starts_with(&source) || source.starts_with(&root) {
        return Err(changed());
    }
    Ok(
        json!({"backup":source,"summary":backup::verify(&source).map_err(storage)?,"effect":"new_tls_and_activation_paused"}),
    )
}
fn rotate_details(root: &Path, db: &Connection) -> Result<Value> {
    let count = number(db, "SELECT count(*) FROM sessions")?;
    let mut sha = Sha256::new();
    let mut stmt = db
        .prepare("SELECT digest FROM sessions UNION ALL SELECT secret FROM page_secret ORDER BY 1")
        .map_err(|_| internal())?;
    for row in stmt
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(|_| internal())?
    {
        sha.update(row.map_err(|_| internal())?);
    }
    Ok(
        json!({"effect":"revoke_all_sessions_and_rotate_cursor_key","sessions":count,
        "cert_pem_sha256":local::check(root)?,"generation":format!("{:x}",sha.finalize())}),
    )
}
pub(super) async fn run(args: &Args, name: &str, v: &Value) -> Result<Value> {
    let root = &args.data_dir;
    if !matches!(
        name,
        "support" | "backup.verify" | "restore.plan" | "restore.apply"
    ) {
        crate::update::ready(root)?;
    }
    match name {
        "support" | "support.probe" => support(args, v, name.ends_with("probe")).await,
        "backup.create" => {
            fields(v, &[])?;
            local::check(root)?;
            let out = args
                .out
                .as_deref()
                .ok_or_else(|| Fault::input("Укажите --out для копии."))?;
            if absolute(out)?.starts_with(absolute(root)?) {
                return Err(Fault::input("Храните копию отдельно от установки."));
            }
            backup::create(root, out).map_err(storage)
        }
        "backup.verify" => {
            fields(v, &["backup"])?;
            backup::verify(Path::new(text(v, "backup")?)).map_err(storage)
        }
        "restore.plan" => {
            fields(v, &["backup"])?;
            Ok(preview(plan(
                args,
                "restore",
                restore_details(args, Path::new(text(v, "backup")?))?,
                now() + 900,
            )))
        }
        "restore.apply" => {
            let details = accepted(args, "restore", v)?;
            let path = Path::new(text(details, "backup")?);
            if restore_details(args, path)? != *details {
                return Err(changed());
            }
            fs::create_dir_all(root).map_err(|_| internal())?;
            local::private(root)?;
            let code = local::activation_code();
            let mut result =
                backup::restore_approved(path, root, &code, text(&details["summary"], "checksum")?)
                    .map_err(storage)?;
            let id = local::identity(args, &code)?;
            result["cert_pem_sha256"] = id["cert_pem_sha256"].clone();
            result["activation_file"] = id["activation_file"].clone();
            Ok(result)
        }
        "recovery.invite" => {
            fields(v, &["username"])?;
            local::check(root)?;
            let _lock = local::locked(root)?;
            let username = text(v, "username")?;
            let out = args
                .out
                .as_ref()
                .ok_or_else(|| Fault::input("Укажите --out для нового кода."))?;
            let code = local::activation_code();
            let mut f = local::new_file(out)?;
            f.write_all(code.as_bytes())
                .and_then(|_| f.sync_all())
                .map_err(|_| internal())?;
            drop(f);
            let result = backup::renew_owner(root, username, &code).map_err(storage);
            if result.is_err() {
                let _ = fs::remove_file(out);
            }
            result
        }
        "recovery.resume" => {
            fields(v, &["cert_pem_sha256"])?;
            let _lock = local::locked(root)?;
            if local::check(root)? != v["cert_pem_sha256"] {
                return Err(changed());
            }
            backup::resume(root).map_err(storage)
        }
        "rotate.plan" => {
            fields(v, &[])?;
            local::check(root)?;
            let _lock = local::locked(root)?;
            Ok(preview(plan(
                args,
                "rotate",
                rotate_details(root, &open(root, false)?)?,
                now() + 900,
            )))
        }
        "rotate.apply" => {
            let details = accepted(args, "rotate", v)?;
            local::check(root)?;
            let _lock = local::locked(root)?;
            let mut db = open(root, true)?;
            let tx = db
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                .map_err(|_| internal())?;
            if rotate_details(root, &tx)? != *details {
                return Err(changed());
            }
            tx.execute_batch(
                "DELETE FROM sessions; UPDATE page_secret SET secret=lower(hex(randomblob(32)));",
            )
            .map_err(|_| internal())?;
            tx.commit().map_err(|_| internal())?;
            Ok(json!({"status":"rotated","revoked":details["sessions"]}))
        }
        _ => Err(Fault::input("Неизвестная служебная операция.")),
    }
}
