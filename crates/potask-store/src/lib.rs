//! Transaction boundary for every project operation. One serialized writer per
//! process and independent snapshot readers. No network calls in transactions.
mod account;
pub mod backup;
mod checkpoint;
mod delegation;
mod demo;
mod error;
mod evidence;
mod extensions;
mod feed;
mod files;
mod imports;
mod knowledge;
mod permalinks;
mod planning;
mod psina;
mod psina_identity;
mod psina_lease;
mod psina_scope;
mod quality;
mod release;
mod reports;
mod sync;
mod tasks;

use chrono::Utc;
pub use error::{Error, Result};
pub use knowledge::KnowledgeTrust;
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use uuid::Uuid;

pub const SCHEMA_VERSION: i64 = 7;

#[derive(Clone)]
pub struct Store {
    root: PathBuf,
    writer: Arc<Mutex<Option<Connection>>>,
    checkpoint: Option<Arc<checkpoint::Worker>>,
    knowledge_enabled: Arc<std::sync::atomic::AtomicBool>,
    idle: Arc<Mutex<Vec<Connection>>>,
    quota: u64,
}

fn now() -> i64 {
    Utc::now().timestamp()
}
fn timestamp() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
fn uid() -> String {
    Uuid::new_v4().to_string()
}
fn digest(s: &str) -> String {
    format!("{:x}", Sha256::digest(s.as_bytes()))
}
fn text<'a>(input: &'a Value, k: &str) -> Result<&'a str> {
    input[k]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| Error::invalid(&format!("Укажите {k}.")))
}
fn revision(input: &Value, current: i64) -> Result<()> {
    match input["expected_revision"].as_i64() {
        None => Err(Error::new(
            "precondition_required",
            "Укажите версию объекта.",
        )),
        Some(v) if v != current => Err(Error::revision(current)),
        Some(_) => Ok(()),
    }
}

fn connect(root: &Path, create: bool) -> Result<Connection> {
    let mut flags = OpenFlags::SQLITE_OPEN_READ_WRITE;
    if create {
        flags |= OpenFlags::SQLITE_OPEN_CREATE;
    }
    let db = Connection::open_with_flags(root.join("potask.db"), flags)?;
    db.busy_timeout(Duration::from_secs(5))?;
    db.pragma_update(None, "foreign_keys", true)?;
    db.pragma_update(None, "synchronous", "FULL")?;
    Ok(db)
}

pub(crate) struct Request<'a> {
    db: &'a Connection,
    store: &'a Store,
    actor: account::Actor,
    project: &'a str,
    op: &'a str,
    input: &'a Value,
}
impl Request<'_> {
    fn audit(&self, task: Option<&str>, details: Value) -> Result<()> {
        self.db.execute("INSERT INTO audit(actor,project,task,action,request_id,created_at,details) VALUES(?,?,?,?,?,?,?)",params![
        self.actor.id,self.project,task,self.op,self.input["request_id"].as_str().unwrap_or_default(),timestamp(),details.to_string()])?;
        feed::record(self, task, &details)
    }
}

fn admin(db: &Connection) -> Result<()> {
    db.execute_batch(include_str!("imports.sql"))?;
    db.execute_batch(include_str!("extensions.sql"))?;
    migrate_checks(db)
}
fn migrate_checks(db: &Connection) -> Result<()> {
    db.execute_batch(include_str!("checks.sql"))?;
    migrate_release(db)
}
fn migrate_release(db: &Connection) -> Result<()> {
    db.execute_batch(include_str!("release.sql"))?;
    db.execute_batch(include_str!("reports.sql"))?;
    db.execute_batch("ALTER TABLE connections ADD COLUMN permalink TEXT")?;
    migrate_psina(db)
}
fn migrate_psina(db: &Connection) -> Result<()> {
    db.execute_batch(include_str!("psina.sql"))?;
    db.execute_batch(include_str!("psina_lease.sql"))?;
    db.pragma_update(None, "user_version", SCHEMA_VERSION)?;
    Ok(())
}
fn integrate(db: &Connection) -> Result<()> {
    db.execute_batch(include_str!("evidence.sql"))?;
    db.execute_batch(include_str!("quality.sql"))?;
    admin(db)
}
fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(include_str!("planning.sql"))?;
    db.execute_batch(include_str!("delegation.sql"))?;
    db.execute_batch(include_str!("feed.sql"))?;
    planning::backfill(db)?;
    integrate(db)
}

fn is_write(op: &str) -> bool {
    potask_ops::operation(op).is_none_or(|o| o.writes())
}
fn allowed_in_archive(op: &str) -> bool {
    !is_write(op) || matches!(op, "project.update" | "member.revoke" | "agent.revoke")
}

impl Store {
    /// Local recovery before first activation only. Never reset an existing
    /// account, even when the caller can write to the installation directory.
    pub fn renew_activation(root: &Path, code: &str) -> Result<()> {
        if code.trim().is_empty() {
            return Err(Error::invalid("Пустой код активации."));
        }
        let mut db = connect(root, false)?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let version: i64 = tx.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if !matches!(version, 1..=SCHEMA_VERSION) {
            return Err(Error::new(
                "unsupported_version",
                "Несовместимая версия хранилища.",
            ));
        }
        if tx.execute(
            "UPDATE invitations SET digest=?,expires=? WHERE user_id IS NULL AND project IS NULL
             AND NOT EXISTS(SELECT 1 FROM users)",
            params![digest(code.trim()), now() + 86400],
        )? != 1
        {
            return Err(Error::new(
                "forbidden",
                "Продление возможно только до первой активации владельца.",
            ));
        }
        tx.commit()?;
        Ok(())
    }

    pub fn init(root: &Path, activation: &str) -> Result<()> {
        if activation.trim().is_empty() {
            return Err(Error::invalid("Пустой код активации."));
        }
        let mut db = connect(root, true)?;
        db.pragma_update(None, "journal_mode", "WAL")?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let v: i64 = tx.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if v != 0 {
            return Err(Error::new("already_exists", "Каталог уже инициализирован."));
        }
        tx.execute_batch(include_str!("v1.sql"))?;
        migrate(&tx)?;
        tx.execute(
            "INSERT INTO invitations(digest,expires) VALUES(?,?)",
            params![digest(activation.trim()), now() + 86400],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn open(root: &Path) -> Result<Self> {
        let mut db = connect(root, false)?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let v: i64 = tx.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if v == 1 {
            migrate(&tx)?;
        } else if v == 2 {
            integrate(&tx)?;
        } else if v == 3 {
            admin(&tx)?;
        } else if v == 4 {
            migrate_checks(&tx)?;
        } else if v == 5 {
            migrate_release(&tx)?;
        } else if v == 6 {
            migrate_psina(&tx)?;
        } else if v != SCHEMA_VERSION {
            return Err(Error::new(
                "unsupported_version",
                "Несовместимая версия хранилища.",
            ));
        }
        tx.execute_batch(
            "CREATE INDEX IF NOT EXISTS task_board ON tasks(project,archived,status,kind,id)",
        )?;
        tx.commit()?;
        backup::cleanup(root, &mut db)?;
        let quota = std::env::var("POTASK_PROJECT_QUOTA_BYTES")
            .ok()
            .map(|s| s.parse::<u64>())
            .transpose()
            .map_err(|_| Error::invalid("Некорректная квота."))?
            .unwrap_or(1024 * 1024 * 1024);
        Ok(Self {
            root: root.to_owned(),
            writer: Arc::default(),
            checkpoint: None,
            knowledge_enabled: Arc::default(),
            idle: Arc::default(),
            quota,
        })
    }

    /// Keep the Windows service's WAL checkpoint I/O off the request thread.
    /// Short-lived CLI, backup and recovery connections use SQLite defaults.
    pub fn open_service(root: &Path) -> Result<Self> {
        let mut store = Self::open(root)?;
        if cfg!(windows) {
            store.checkpoint = Some(Arc::new(checkpoint::Worker::start(root)?));
        }
        Ok(store)
    }

    // Check access before buffering a CSV. call() checks again inside the transaction.
    pub fn authorize_import(&self, token: &str, project: &str) -> Result<()> {
        let db = connect(&self.root, false)?;
        let actor = account::authenticate(&db, token, project)?;
        if !actor.allows("import.plan") {
            return Err(Error::forbidden());
        }
        Ok(())
    }

    pub fn call(&self, op: &str, token: &str, input: Value) -> Result<Value> {
        Ok(self.timed_call(op, token, input)?.0)
    }

    /// Return the response, writer mutex wait and time holding the mutex.
    pub fn timed_call(
        &self,
        op: &str,
        token: &str,
        input: Value,
    ) -> Result<(Value, Duration, Duration)> {
        let write = is_write(op);
        if !op.starts_with("auth.")
            && (write || op == "delivery.list")
            && backup::paused(&self.root)?
        {
            return Err(Error::new(
                "recovery_pending",
                "После восстановления запись и выдача поручений приостановлены.",
            ));
        }
        self.with_db(write, |db| self.request(db, write, op, token, input))
    }

    // Only reuse successfully committed connections. A new transaction
    // authenticates every request, including every refresh of an SSE stream.
    fn with_db<T>(
        &self,
        write: bool,
        action: impl FnOnce(&mut Connection) -> Result<T>,
    ) -> Result<(T, Duration, Duration)> {
        let start = std::time::Instant::now();
        let mut guard = if write {
            Some(self.writer.lock().map_err(|_| Error::internal())?)
        } else {
            None
        };
        let acquired = std::time::Instant::now();
        let cached = match &mut guard {
            Some(writer) => writer.take(),
            None => self.idle.lock().map_err(|_| Error::internal())?.pop(),
        };
        let mut db = match cached {
            Some(db) => db,
            None => {
                let db = connect(&self.root, false)?;
                if write && self.checkpoint.is_some() {
                    // Retain SQLite's inline safety net if the worker falls behind.
                    db.pragma_update(None, "wal_autocheckpoint", 8192)?;
                }
                db
            }
        };
        let result = action(&mut db)?;
        if let Some(mut writer) = guard {
            *writer = Some(db);
            if let Some(worker) = &self.checkpoint {
                worker.committed();
            }
        } else if let Ok(mut pool) = self.idle.lock()
            && pool.len() < 16
        {
            pool.push(db);
        }
        Ok((result, acquired.duration_since(start), acquired.elapsed()))
    }

    fn request(
        &self,
        db: &mut Connection,
        write: bool,
        op: &str,
        token: &str,
        input: Value,
    ) -> Result<Value> {
        let tx = db.transaction_with_behavior(if write {
            TransactionBehavior::Immediate
        } else {
            TransactionBehavior::Deferred
        })?;
        let result = if op.starts_with("auth.") {
            account::session(&tx, op, token, &input)?
        } else {
            let project = input["project_id"].as_str().unwrap_or_default();
            let actor = account::authenticate(&tx, token, project)?;
            let ctx = Request {
                db: &tx,
                store: self,
                op,
                input: &input,
                actor,
                project,
            };
            if !ctx.actor.allows(op) {
                return Err(Error::forbidden());
            }
            if write {
                ctx.mutate()?
            } else {
                ctx.dispatch()?
            }
        };
        #[cfg(test)]
        crash_test::stop_at("before");
        tx.commit()?;
        #[cfg(test)]
        crash_test::stop_at("after");
        Ok(result)
    }
}

impl Request<'_> {
    fn dispatch(&self) -> Result<Value> {
        if self.op.starts_with("import.") {
            imports::execute(self)
        } else if self.op.starts_with("extension.")
            || self.op.starts_with("delivery.")
            || self.op.starts_with("suggestion.")
        {
            extensions::execute(self)
        } else if self.op.starts_with("release.") {
            release::execute(self)
        } else if matches!(self.op, "qa.assist" | "qa.import_report") {
            reports::execute(self)
        } else if self.op.starts_with("incident.") || self.op.starts_with("qa.") {
            quality::execute(self)
        } else if matches!(
            self.op,
            "connection.list"
                | "connection.sync"
                | "task.evidence"
                | "evidence.link"
                | "change.list"
                | "package.create"
        ) {
            evidence::execute(self)
        } else if matches!(self.op, "agent.list" | "task.context")
            || self.op.starts_with("assignment.")
            || self.op.starts_with("proposal.")
        {
            delegation::execute(self)
        } else if self.op == "event.read" || self.op.starts_with("inbox.") {
            feed::execute(self)
        } else if matches!(self.op, "board.get" | "task.search" | "task.move")
            || ["filter.", "sprint.", "version."]
                .iter()
                .any(|p| self.op.starts_with(p))
        {
            planning::execute(self)
        } else if ["task.", "link.", "comment.", "attachment."]
            .iter()
            .any(|p| self.op.starts_with(p))
        {
            tasks::execute(self)
        } else {
            account::execute(self)
        }
    }

    fn mutate(&self) -> Result<Value> {
        let key = text(self.input, "idempotency_key")?;
        if Uuid::parse_str(key).is_err() {
            return Err(Error::invalid("Idempotency-Key должен быть UUID."));
        }
        // Keep canonical v1 JSON ordering without copying or escaping a large CSV twice.
        let fields: std::collections::BTreeMap<_, _> = self
            .input
            .as_object()
            .ok_or_else(Error::internal)?
            .iter()
            .filter(|(k, _)| k.as_str() != "request_id")
            .collect();
        let mut hash = Sha256::new();
        serde_json::to_writer(&mut hash, &fields)?;
        let fingerprint = format!("{:x}", hash.finalize());
        // Keep the v1 tuple unchanged for retries across a schema upgrade.
        // Only path parameters identify the target. An alternative destination
        // sprint or designated agent must conflict on reuse of the same key.
        let op = potask_ops::operation(self.op).ok_or_else(Error::missing)?;
        let path_id = |name: &str| {
            op.path
                .contains(&format!("{{{name}}}"))
                .then(|| self.input[name].as_str())
                .flatten()
        };
        let mut target = ["task_id", "comment_id", "link_id", "user_id", "agent_id"]
            .map(path_id)
            .to_vec();
        for field in [
            "sprint_id",
            "filter_id",
            "notification_id",
            "assignment_id",
            "proposal_id",
            "incident_id",
            "plan_id",
            "extension_id",
            "event_id",
            "suggestion_id",
        ] {
            if let Some(value) = path_id(field) {
                target.push(Some(value));
            }
        }
        let target = serde_json::to_string(&target)?;
        let db = self.db;
        db.execute("DELETE FROM receipts WHERE created_at < ?", [now() - 86400])?;
        let prior=db.query_row("SELECT fingerprint,response FROM receipts WHERE actor=? AND project=? AND op=? AND target=? AND key=?",
        params![self.actor.id,self.project,self.op,target,key],
        |r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?))).optional()?;
        if let Some((hash, response)) = prior {
            if hash != fingerprint {
                return Err(Error::new(
                    "idempotency_conflict",
                    "Ключ уже использован для другого запроса.",
                ));
            }
            let saved: Value = serde_json::from_str(&response)?;
            if matches!(self.op, "delivery.propose" | "suggestion.decide") {
                extensions::authorize_replay(self, &saved)?;
            }
            if self.op == "evidence.link"
                && !evidence::visible(self, text(&saved["source"], "instance")?)?
            {
                return Err(Error::missing());
            }
            if self.op == "release.approve" {
                return release::replay(self, saved);
            }
            if self.op == "qa.import_report" {
                return reports::replay(self, saved);
            }
            if self.op.starts_with("qa.") || self.op.starts_with("incident.") {
                return quality::replay(self, saved);
            }
            if self.op.starts_with("proposal.") {
                return delegation::replay(self, saved);
            }
            return Ok(saved);
        }
        if self.actor.archived && !allowed_in_archive(self.op) {
            return Err(Error::new("project_archived", "Проект находится в архиве."));
        }
        let result = self.dispatch()?;
        // Credentials are shown on issue only. A receipt must not recover a lost
        // invitation or an agent key, including after revocation.
        let mut saved = result.clone();
        if let Some(object) = saved.as_object_mut()
            && (object.remove("token").is_some() || object.remove("code").is_some())
        {
            object.insert("secret_issued".into(), json!(true));
        }
        db.execute("INSERT INTO receipts(actor,project,op,target,key,fingerprint,response,created_at) VALUES(?,?,?,?,?,?,?,?)",params![self.actor.id,self.project,self.op,target,key,fingerprint,saved.to_string(),now()])?;
        Ok(result)
    }
}

#[cfg(test)]
mod crash_test {
    use super::*;
    use std::process::Command;

    const POINT: &str = "POTASK_TEST_STOP_AT_COMMIT";
    pub(super) fn stop_at(stage: &str) {
        if std::env::var(POINT).as_deref() == Ok(stage) {
            // Bypass destructors to leave any uncommitted changes in the WAL.
            std::process::exit(88);
        }
    }

    #[test]
    fn restart_at_commit() {
        let input = |project: String| json!({"project_id":project,"title":"Interrupted","idempotency_key":"11223344-1122-4455-8899-aabbccddeeff"});
        if std::env::var_os(POINT).is_some() {
            let db = Store::open(&std::env::current_dir().unwrap()).unwrap();
            db.call(
                "task.create",
                &std::env::var("TEST_KEY").unwrap(),
                input(std::env::var("TEST_PROJECT").unwrap()),
            )
            .unwrap();
            panic!("stop_at was not triggered");
        }
        let dir = tempfile::tempdir().unwrap();
        Store::init(dir.path(), "setup").unwrap();
        let db = Store::open(dir.path()).unwrap();
        let login = db
            .call(
                "auth.activate",
                "",
                json!({"code":"setup","username":"owner","password":"testing-only-password"}),
            )
            .unwrap();
        let token = login["token"].as_str().unwrap();
        let project = db
            .call(
                "project.create",
                token,
                json!({"name":"Tide","key":"TIDE","idempotency_key":uid()}),
            )
            .unwrap();
        let id = project["id"].as_str().unwrap();
        let count =
            |db: &Connection, sql: &str| db.query_row(sql, [], |r| r.get::<_, usize>(0)).unwrap();
        for (stage, n) in [("before", 0), ("after", 1)] {
            let status = Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "crash_test::restart_at_commit"])
                .current_dir(dir.path())
                .env(POINT, stage)
                .env("TEST_PROJECT", id)
                .env("TEST_KEY", token)
                .status()
                .unwrap();
            assert_eq!(status.code(), Some(88));
            let conn = connect(dir.path(), false).unwrap();
            assert_eq!(count(&conn, "SELECT count(*) FROM tasks"), n);
            assert_eq!(
                count(
                    &conn,
                    "SELECT count(*) FROM audit WHERE action='task.create'"
                ),
                n
            );
            assert_eq!(
                count(
                    &conn,
                    "SELECT count(*) FROM receipts WHERE op='task.create'"
                ),
                n
            );
        }
        let reply = Store::open(dir.path())
            .unwrap()
            .call("task.create", token, input(id.into()))
            .unwrap();
        assert_eq!(reply["key"], "TIDE-1");
        assert_eq!(
            count(
                &connect(dir.path(), false).unwrap(),
                "SELECT count(*) FROM tasks"
            ),
            1
        );
    }
}
