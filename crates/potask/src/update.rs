//! Run from a separate verified distribution, with the old service stopped.
//! Keep the old binary and checkpointed DB together until operator acceptance.
use crate::{Args, Fault, Result, internal, local, maintenance::*, storage};
use potask_store::{SCHEMA_VERSION, Store, backup};
use rusqlite::Connection;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read, Write},
    net::TcpListener,
    path::{Component, Path, PathBuf},
};
use tempfile::NamedTempFile;

const JOURNAL: &str = ".potask-update.json";
const DB: &str = "potask.db";
const BIN: &str = if cfg!(windows) {
    "potask.exe"
} else {
    "potask"
};

fn invalid() -> Fault {
    Fault::new(
        "invalid_package",
        "Проверьте платформу, версию и SHA-256 дистрибутива.",
    )
}
fn pending() -> Fault {
    Fault::new(
        "update_pending",
        "Переключение не завершилось. Используйте update recover с одобренным планом.",
    )
}
pub(crate) fn ready(root: &Path) -> Result<()> {
    if root.join(JOURNAL).try_exists().map_err(|_| internal())? {
        return Err(pending());
    }
    Ok(())
}
fn regular(p: &Path) -> Result<u64> {
    let m = fs::symlink_metadata(p).map_err(|_| invalid())?;
    if !m.is_file() || m.is_symlink() {
        return Err(invalid());
    }
    Ok(m.len())
}
fn hash(p: &Path) -> Result<String> {
    regular(p)?;
    let mut f = fs::File::open(p).map_err(|_| invalid())?;
    let mut h = Sha256::new();
    let mut buf = [0; 65536];
    loop {
        let n = f.read(&mut buf).map_err(|_| internal())?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(format!("{:x}", h.finalize()))
}
fn package(expected: &str) -> Result<(PathBuf, String)> {
    let exe = std::env::current_exe().map_err(|_| internal())?;
    let dir = exe.parent().ok_or_else(invalid)?;
    let path = dir.join("manifest.json");
    if regular(&path)? > 1_048_576 {
        return Err(invalid());
    }
    let bytes = fs::read(path).map_err(|_| invalid())?;
    if hex(&bytes) != expected {
        return Err(invalid());
    }
    let m: Value = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    let binary = hash(&exe)?;
    if m["format"] != 1
        || m["version"] != env!("CARGO_PKG_VERSION")
        || m["os"] != std::env::consts::OS
        || m["arch"] != std::env::consts::ARCH
        || m["schema"] != SCHEMA_VERSION
        || m["min_schema"] != 1
        || m["binary"]["name"] != BIN
        || m["binary"]["sha256"] != binary
        || m["files"][BIN] != binary
    {
        return Err(invalid());
    }
    for (name, expected) in m["files"].as_object().ok_or_else(invalid)? {
        let mut path = dir.to_path_buf();
        for part in Path::new(name).components() {
            if !matches!(part, Component::Normal(_)) || name.contains(':') {
                return Err(invalid());
            }
            path.push(part);
            if fs::symlink_metadata(&path)
                .map_err(|_| invalid())?
                .is_symlink()
            {
                return Err(invalid());
            }
        }
        if *expected != hash(&path)? {
            return Err(invalid());
        }
    }
    Ok((exe, binary))
}
fn valid(db: &Connection) -> Result<i64> {
    let version = schema(db)?;
    let check: String = db
        .pragma_query_value(None, "integrity_check", |r| r.get(0))
        .map_err(|_| invalid())?;
    if check != "ok"
        || db
            .prepare("PRAGMA foreign_key_check")
            .and_then(|mut s| s.exists([]))
            .map_err(|_| invalid())?
    {
        return Err(invalid());
    }
    Ok(version)
}
fn installed(args: &Args, raw: &str) -> Result<PathBuf> {
    let file = absolute(Path::new(raw))?;
    let target = file.canonicalize().map_err(|_| invalid())?;
    if !file.file_name().is_some_and(|s| s == BIN)
        || target.starts_with(args.data_dir.canonicalize().map_err(|_| invalid())?)
        || target
            == std::env::current_exe()
                .and_then(fs::canonicalize)
                .map_err(|_| internal())?
    {
        return Err(Fault::input(
            "Укажите прежний бинарник вне каталога данных. Команду запустите из отдельного архива.",
        ));
    }
    regular(&file)?;
    Ok(file)
}
fn state(root: &Path, old: &Path, expected: &str, bin: &str) -> Result<Value> {
    let db = open(root, false)?;
    let version = valid(&db)?;
    let main = root.join(DB);
    let wal = root.join("potask.db-wal");
    let bytes = regular(&main)? + if wal.exists() { regular(&wal)? } else { 0 };
    let needed = bytes
        .saturating_mul(4)
        .saturating_add(regular(old)?)
        .saturating_add(64 << 20);
    if backup::free_space(root).map_err(storage)? < needed
        || backup::free_space(old.parent().ok_or_else(invalid)?).map_err(storage)?
            < regular(&std::env::current_exe().map_err(|_| internal())?)? + regular(old)?
    {
        return Err(Fault::new(
            "insufficient_space",
            "Недостаточно места для проверки и возврата.",
        ));
    }
    let previous = hash(old)?;
    Ok(
        json!({"installed":old,"manifest_sha256":expected,"from_sha256":previous,
        "to_sha256":bin,"from_schema":version,"to_schema":SCHEMA_VERSION,
        "database":hash(&main)?,"wal":if wal.exists() && regular(&wal)?>0 {hash(&wal)?}else{String::new()},
        "cert_pem_sha256":local::check(root)?,"required_bytes":needed,
        "effect":if previous==bin && version==SCHEMA_VERSION{"unchanged"}else{"trial_migrate_and_replace"}}),
    )
}
fn sync(dir: &Path) -> Result<()> {
    #[cfg(unix)]
    fs::File::open(dir)
        .and_then(|f| f.sync_all())
        .map_err(|_| internal())?;
    #[cfg(not(unix))]
    let _ = dir;
    Ok(())
}
// Atomic replacement on the target filesystem, including on Windows.
fn replace(src: &Path, dst: &Path, expected: &str) -> Result<()> {
    let dir = dst.parent().ok_or_else(internal)?;
    let mut temp = NamedTempFile::new_in(dir).map_err(|_| internal())?;
    let mut input = fs::File::open(src).map_err(|_| internal())?;
    std::io::copy(&mut input, &mut temp).map_err(|_| internal())?;
    if hash(temp.path())? != expected {
        return Err(changed());
    }
    let permissions = fs::metadata(dst)
        .or_else(|_| input.metadata())
        .map_err(|_| internal())?
        .permissions();
    temp.as_file()
        .set_permissions(permissions)
        .map_err(|_| internal())?;
    #[cfg(unix)]
    if let Ok(meta) = fs::metadata(dst) {
        use std::os::unix::fs::{MetadataExt, chown};
        let m = temp.as_file().metadata().map_err(|_| internal())?;
        if meta.uid() != m.uid() || meta.gid() != m.gid() {
            chown(temp.path(), Some(meta.uid()), Some(meta.gid())).map_err(|_| internal())?;
        }
    }
    temp.as_file().sync_all().map_err(|_| internal())?;
    temp.persist(dst).map_err(|_| internal())?;
    sync(dir)
}
fn clear(root: &Path) -> Result<()> {
    fs::remove_file(root.join(JOURNAL)).map_err(|_| pending())?;
    sync(root)
}
fn rollback(root: &Path, old: &Path, save: &Path, id: &str) -> Result<Value> {
    let journal: Value =
        serde_json::from_slice(&fs::read(root.join(JOURNAL)).map_err(|_| pending())?)
            .map_err(|_| pending())?;
    if journal["approval"] != id || journal["installed"] != json!(old) {
        return Err(changed());
    }
    for (path, name) in [(root.join(DB).as_path(), "database"), (old, "binary")] {
        let digest = hash(path)?;
        if journal[name]["old"] == digest {
            continue;
        }
        if journal[name]["new"] != digest {
            return Err(pending());
        }
        let source = save.join(if name == "database" { DB } else { BIN });
        replace(&source, path, text(&journal[name], "old")?)?;
    }
    clear(root)?;
    Ok(json!({"status":"rolled_back","backup":save}))
}
fn apply(
    args: &Args,
    src: &Path,
    old: &Path,
    save: &Path,
    id: &str,
    details: &Value,
) -> Result<Value> {
    let root = &args.data_dir;
    let live = root.join(DB);
    // Consolidate a possible WAL left by the stopped server before copying.
    let db = open(root, true)?;
    let busy: i64 = db
        .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| r.get(0))
        .map_err(|_| internal())?;
    if busy != 0 {
        return Err(changed());
    }
    drop(db);
    if root
        .join("potask.db-wal")
        .metadata()
        .is_ok_and(|m| m.len() != 0)
    {
        return Err(changed());
    }
    let before = hash(&live)?;
    let slot = tempfile::Builder::new()
        .prefix(".rollback-")
        .tempdir_in(root)
        .map_err(|_| internal())?;
    local::private(slot.path())?;
    replace(&live, &slot.path().join(DB), &before)?;
    replace(old, &slot.path().join(BIN), text(details, "from_sha256")?)?;
    let trial = tempfile::Builder::new()
        .prefix(".trial-")
        .tempdir_in(root)
        .map_err(|_| internal())?;
    replace(&live, &trial.path().join(DB), &before)?;
    // No HTTP listener, sync worker, service or project mutation in the trial.
    drop(Store::open(trial.path()).map_err(storage)?);
    let staged = trial.path().join(DB);
    if valid(&open(trial.path(), false)?)? != SCHEMA_VERSION {
        return Err(changed());
    }
    let after = hash(&staged)?;
    let journal = json!({"approval":id,"installed":old,"database":{"old":before,"new":after},
        "binary":{"old":details["from_sha256"],"new":details["to_sha256"]}});
    if save.try_exists().map_err(|_| internal())? {
        return Err(changed());
    }
    fs::rename(slot.path(), save).map_err(|_| internal())?;
    let mut entry = NamedTempFile::new_in(root).map_err(|_| internal())?;
    entry
        .write_all(journal.to_string().as_bytes())
        .and_then(|_| entry.as_file().sync_all())
        .map_err(|_| internal())?;
    entry
        .persist_noclobber(root.join(JOURNAL))
        .map_err(|_| pending())?;
    sync(root)?;
    let switch = (|| -> Result<()> {
        replace(&staged, &live, &after)?;
        replace(src, old, text(details, "to_sha256")?)?;
        if hash(old)? != details["to_sha256"]
            || hash(&live)? != after
            || local::check(root)? != details["cert_pem_sha256"]
        {
            return Err(changed());
        }
        let _port = TcpListener::bind(args.listen)
            .map_err(|_| Fault::new("listen_unavailable", "Порт занят."))?;
        Ok(())
    })();
    if let Err(e) = switch {
        rollback(root, old, save, id).map_err(|_| pending())?;
        return Err(Fault::new(
            "update_rolled_back",
            &format!(
                "Проверка не прошла ({}). Прежняя пара восстановлена.",
                e.code
            ),
        ));
    }
    clear(root)?;
    Ok(
        json!({"status":"updated","backup":save,"version":env!("CARGO_PKG_VERSION"),"schema":SCHEMA_VERSION}),
    )
}
pub(crate) async fn run(args: &Args, action: &str, input: &Value) -> Result<Value> {
    let root = &args.data_dir;
    local::check(root)?;
    let _lock = local::locked(root)?;
    local::tls(root).await?;
    if action == "update.recover" {
        fields(input, &["plan", "approval"])?;
        let p = &input["plan"];
        let id = hex(p.to_string());
        if input["approval"] != id
            || p != &plan(
                args,
                "update",
                p["details"].clone(),
                p["expires"].as_u64().ok_or_else(changed)?,
            )
        {
            return Err(changed());
        }
        let old = installed(args, text(&p["details"], "installed")?)?;
        return rollback(root, &old, &root.join(format!("rollback-{id}")), &id);
    }
    ready(root)?;
    if backup::paused(root).map_err(storage)? {
        return Err(changed());
    }
    let is_plan = action == "update.plan";
    let v = if is_plan {
        fields(input, &["installed", "manifest_sha256"])?;
        input
    } else {
        accepted(args, "update", input)?
    };
    let old = installed(args, text(v, "installed")?)?;
    let expected = text(v, "manifest_sha256")?;
    let (src, bin) = package(expected)?;
    let mut observed = state(root, &old, expected, &bin)?;
    observed["attempt"] = if is_plan {
        json!(uuid::Uuid::new_v4().to_string())
    } else {
        json!(text(v, "attempt")?)
    };
    if is_plan {
        let mut result = preview(plan(args, "update", observed.clone(), now() + 900));
        if observed["effect"] == "unchanged" {
            result["status"] = json!("unchanged")
        }
        return Ok(result);
    }
    if observed["effect"] == "unchanged" && observed["cert_pem_sha256"] == v["cert_pem_sha256"] {
        return Ok(json!({"status":"unchanged"}));
    }
    if &observed != v {
        return Err(changed());
    }
    let id = text(input, "approval")?;
    apply(
        args,
        &src,
        &old,
        &root.join(format!("rollback-{id}")),
        id,
        v,
    )
}
