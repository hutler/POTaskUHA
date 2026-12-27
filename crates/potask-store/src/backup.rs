//! Online, data-only backups. A snapshot never contains a host profile,
//! TLS keys, account credentials, session digests or cursor signing keys.
use super::*;
use manifest::{Manifest, inventory};
use std::fs::{self, File};
use storage::{capacity, dir, regular};

mod manifest;
mod storage;

const DB: &str = "potask.db";
const BLOBS: &str = "attachments";
const MANIFEST: &str = "manifest.json";
const PAUSE: &str = "recovery-paused";
const SCHEMA: i64 = SCHEMA_VERSION;

fn invalid() -> Error {
    Error::new(
        "backup_invalid",
        "Копия повреждена или не совпадает с манифестом.",
    )
}
fn unsupported() -> Error {
    Error::new(
        "unsupported_version",
        "Неподдерживаемая версия резервной копии или схемы.",
    )
}
fn pending() -> Error {
    Error::new(
        "recovery_pending",
        "Перед запуском очередей активируйте владельца.",
    )
}
fn validated(error: Error) -> Error {
    match error.code.as_str() {
        "unsupported_version" | "backup_invalid" | "busy" => error,
        _ => invalid(),
    }
}
pub fn free_space(path: &Path) -> Result<u64> {
    fs4::available_space(path).map_err(storage::io_error)
}
fn version(db: &Connection) -> Result<()> {
    let v: i64 = db.pragma_query_value(None, "user_version", |r| r.get(0))?;
    if v != SCHEMA {
        return Err(unsupported());
    }
    Ok(())
}
fn read_db(root: &Path) -> Result<Connection> {
    regular(&root.join(DB))?;
    let db = Connection::open_with_flags(root.join(DB), OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.busy_timeout(Duration::from_secs(5))?;
    db.pragma_update(None, "trusted_schema", false)?;
    Ok(db)
}

fn pin(root: &Path) -> Result<File> {
    Ok(File::options()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(root.join(".attachments.lock"))?)
}

// The exclusive lock is held only by startup cleanup. Backups share it, and
// uploads need no file lock: their final names exist before SQLite commits.
pub(super) fn cleanup(root: &Path, db: &mut Connection) -> Result<()> {
    let exclusive = pin(root)?;
    match exclusive.try_lock() {
        Ok(()) => (),
        Err(std::fs::TryLockError::WouldBlock) => return Ok(()),
        Err(std::fs::TryLockError::Error(e)) => return Err(e.into()),
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let live = tx
        .prepare("SELECT id FROM attachments")?
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    files::cleanup(root, &live)?;
    tx.commit()?;
    Ok(())
}

fn sanitize(root: &Path) -> Result<()> {
    let db = connect(root, false)?;
    // Raw SQLite pages and rollback journals live only in the private source
    // directory. VACUUM rebuilds the file without deleted records/free pages.
    db.execute_batch(
        "PRAGMA journal_mode=DELETE;
        PRAGMA secure_delete=ON;
        PRAGMA temp_store=MEMORY;
        BEGIN IMMEDIATE;
        DROP TRIGGER IF EXISTS knowledge_owner_revoked;
        DROP TABLE IF EXISTS knowledge_state;
        DROP TABLE IF EXISTS knowledge_attempts;
        DROP TABLE IF EXISTS knowledge_bindings;
        DROP TABLE IF EXISTS knowledge_receipts;
        UPDATE assignments SET generation=generation+1,agent=NULL,status='queued',lease_until=NULL
            WHERE status='running';
        UPDATE connections SET generation=generation+1,lease_until=0;
        DELETE FROM sessions;
        DELETE FROM invitations;
        DELETE FROM psina_pilot;
        DELETE FROM psina_links;
        UPDATE psina_state SET installation=NULL,mode='standalone';
        UPDATE psina_lease_grants SET revoked=1;
        DELETE FROM adapter_keys;
        DELETE FROM extension_plans;
        DELETE FROM page_secret;
        UPDATE users SET password_hash=NULL,active=0 WHERE password_hash IS NOT NULL;
        COMMIT;
        VACUUM;",
    )?;
    db.close().map_err(|(_, e)| Error::from(e))?;
    Ok(())
}

/// Create a verified snapshot in a new or empty destination while the server
/// is writing. No Store::open or source journal checkpoint is needed.
pub fn create(root: &Path, destination: &Path) -> Result<Value> {
    create_with_space(root, destination, free_space)
}

fn create_with_space(
    root: &Path,
    destination: &Path,
    available: impl Fn(&Path) -> Result<u64>,
) -> Result<Value> {
    let mut source = read_db(root)?;
    let shared = pin(root)?;
    shared.lock_shared()?;
    let stage = storage::stage(destination)?;
    let target = stage.path();
    if root.join(BLOBS).try_exists()?
        && target
            .canonicalize()?
            .starts_with(root.join(BLOBS).canonicalize()?)
    {
        return Err(Error::invalid("Храните копию вне каталога вложений."));
    }
    let work = storage::temp(root)?;
    {
        let tx = source.transaction()?;
        version(&tx)?;
        let (db_size, files_size) = manifest::required_bytes(&tx, root)?;
        capacity(available(root)?, db_size.saturating_mul(3))?;
        capacity(available(target)?, db_size.saturating_add(files_size))?;
        tx.backup(rusqlite::DatabaseName::Main, work.path().join(DB), None)?;
        tx.commit()?;
    }
    let counts = inventory(&read_db(work.path())?).map_err(validated)?;
    sanitize(work.path())?;
    let sanitized = read_db(work.path())?;
    let (db_size, files_size) = manifest::required_bytes(&sanitized, root)?;
    capacity(available(target)?, db_size.saturating_add(files_size))?;
    storage::copy(&work.path().join(DB), &target.join(DB))?;
    manifest::copy_blobs(&sanitized, root, target)?;
    drop(sanitized);
    work.close().map_err(storage::io_error)?;
    drop(shared);
    let summary = Manifest::from_snapshot(target, counts).map_err(validated)?;
    summary.write(target)?;
    Manifest::verify(target).map_err(validated)?;
    storage::publish(stage, destination, MANIFEST)?;
    Ok(summary.report("created"))
}

pub fn verify(snapshot: &Path) -> Result<Value> {
    Ok(Manifest::verify(snapshot)
        .map_err(validated)?
        .report("verified"))
}

fn invitation(db: &Connection, user: Option<&str>, code: &str) -> Result<()> {
    if code.trim().is_empty() {
        return Err(Error::invalid("Пустой код активации."));
    }
    db.execute(
        "INSERT INTO invitations(user_id,digest,expires) VALUES (?,?,?)",
        params![user, digest(code.trim()), now() + 86400],
    )?;
    Ok(())
}

/// Materialize a trial installation. Host credentials are supplied separately
/// by the CLI. There is deliberately no in-place restore or automatic resume.
pub fn restore(snapshot: &Path, destination: &Path, activation: &str) -> Result<Value> {
    restore_checked(snapshot, destination, activation, None)
}

/// Bind approval to the same manifest that verifies the staged bytes. A
/// replacement snapshot with valid checksums must not inherit that approval.
pub fn restore_approved(
    snapshot: &Path,
    destination: &Path,
    activation: &str,
    expected_checksum: &str,
) -> Result<Value> {
    restore_checked(snapshot, destination, activation, Some(expected_checksum))
}

fn restore_checked(
    snapshot: &Path,
    destination: &Path,
    activation: &str,
    expected: Option<&str>,
) -> Result<Value> {
    let summary = Manifest::verify(snapshot).map_err(validated)?;
    if expected.is_some_and(|checksum| checksum != summary.checksum) {
        return Err(Error::new(
            "plan_changed",
            "Копия изменилась после подтверждения.",
        ));
    }
    // Do not create a directory inside an existing verified snapshot.
    let absolute = std::path::absolute(destination)?;
    let parent = absolute
        .ancestors()
        .find(|p| p.exists())
        .ok_or_else(|| Error::invalid("Проверьте путь восстановления."))?;
    if parent.canonicalize()?.starts_with(snapshot.canonicalize()?)
        || absolute
            .strip_prefix(parent)
            .map_err(|_| invalid())?
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err(Error::invalid(
            "Восстановление требует отдельного каталога вне копии.",
        ));
    }
    let stage = storage::stage(destination)?;
    let target = stage.path();
    capacity(free_space(target)?, summary.total())?;
    summary.copy_data(snapshot, target)?;
    storage::write(&target.join(PAUSE), b"recovery-v1\n")?;
    let owner = {
        let mut db = connect(target, false)?;
        db.pragma_update(None, "journal_mode", "WAL")?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let owner = tx.query_row(
            "SELECT id,username FROM users WHERE admin=1 AND owner_id IS NULL ORDER BY id LIMIT 1",
            [],
            |r| Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?)),
        ).optional()?;
        if owner.is_none() && tx.prepare("SELECT 1 FROM users LIMIT 1")?.exists([])? {
            return Err(invalid());
        }
        invitation(&tx, owner.as_ref().map(|(id, _)| id.as_str()), activation)?;
        tx.execute(
            "INSERT INTO page_secret VALUES(lower(hex(randomblob(32))))",
            [],
        )?;
        tx.commit()?;
        owner.map(|(_, username)| username)
    };
    drop(Store::open(target)?);
    {
        let db = connect(target, false)?;
        let busy: i64 = db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| r.get(0))?;
        if busy != 0 {
            return Err(Error::new("busy", "Не удалось завершить восстановление."));
        }
    }
    summary.check_data(target, false).map_err(validated)?;
    storage::publish(stage, destination, DB)?;
    let mut result = summary.report("restored");
    result["owner"] = json!(owner);
    result["paused"] = json!(true);
    Ok(result)
}

pub fn paused(root: &Path) -> Result<bool> {
    match fs::symlink_metadata(root.join(PAUSE)) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

pub fn renew_owner(root: &Path, username: &str, activation: &str) -> Result<Value> {
    let mut db = connect(root, false)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if !paused(root)? {
        return Err(Error::forbidden());
    }
    let (id,canonical)=tx.query_row(
        "SELECT id,username FROM users u WHERE lookup=? AND owner_id IS NULL AND password_hash IS NULL AND active=0
         AND (admin=1 OR EXISTS(SELECT 1 FROM members WHERE user_id=u.id AND role='owner'))",
        [username.trim().to_lowercase()],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?)))
        .optional()?.ok_or_else(Error::forbidden)?;
    tx.execute("DELETE FROM invitations WHERE user_id=?", [&id])?;
    invitation(&tx, Some(&id), activation)?;
    tx.commit()?;
    Ok(json!({"status":"invited","owner":canonical,"paused":true}))
}

pub fn resume(root: &Path) -> Result<Value> {
    let mut db = connect(root, false)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if paused(root)? {
        if !tx
            .prepare(
                "SELECT 1 FROM users WHERE admin=1 AND active=1 AND password_hash IS NOT NULL",
            )?
            .exists([])?
        {
            return Err(pending());
        }
        regular(&root.join(PAUSE))?;
        fs::remove_file(root.join(PAUSE))?;
        storage::sync_dir(root)?;
    }
    tx.commit()?;
    Ok(json!({"status":"resumed","paused":false}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_space_before_publish_keeps_previous_snapshot() {
        let host = tempfile::tempdir().unwrap();
        let out = tempfile::tempdir().unwrap();
        Store::init(host.path(), "one-time").unwrap();
        let first = out.path().join("valid");
        create(host.path(), &first).unwrap();
        let verified = verify(&first).unwrap();
        let next = out.path().join("next");
        let attempts = std::cell::Cell::new(0);
        let failure = create_with_space(host.path(), &next, |_| {
            attempts.set(attempts.get() + 1);
            Ok(if attempts.get() < 3 { u64::MAX } else { 0 })
        })
        .unwrap_err();
        assert_eq!(failure.code, "insufficient_space");
        assert_eq!(verified, verify(&first).unwrap());
        assert_eq!(fs::read_dir(next).unwrap().count(), 0);
    }
}
