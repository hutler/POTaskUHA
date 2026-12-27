use super::*;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

type Counts = BTreeMap<String, u64>;
type Index = BTreeMap<String, FileHash>;

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct FileHash {
    size: u64,
    sha256: String,
}
impl FileHash {
    fn read(path: &Path) -> Result<Self> {
        let size = regular(path)?;
        let mut f = File::open(path).map_err(|_| invalid())?;
        let mut h = Sha256::new();
        if std::io::copy(&mut f, &mut h).map_err(|_| invalid())? != size {
            return Err(invalid());
        }
        Ok(Self {
            size,
            sha256: format!("{:x}", h.finalize()),
        })
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Manifest {
    format: String,
    schema: i64,
    created_at: String,
    database: FileHash,
    files: Index,
    counts: Counts,
    pub(super) checksum: String,
}

impl Manifest {
    pub fn from_snapshot(root: &Path, counts: Counts) -> Result<Self> {
        let db = read_db(root)?;
        check_portable(&db)?;
        if inventory(&db)? != counts {
            return Err(invalid());
        }
        let mut m = Self {
            format: "potask-backup-v1".into(),
            schema: SCHEMA,
            created_at: timestamp(),
            database: FileHash::read(&root.join(DB))?,
            files: inspect(&db, root, None)?,
            counts,
            checksum: String::new(),
        };
        m.checksum = digest(&serde_json::to_string(&m)?);
        Ok(m)
    }
    pub fn verify(root: &Path) -> Result<Self> {
        if !dir(root)
            || names(root)?
                != BTreeSet::from([DB.to_owned(), BLOBS.to_owned(), MANIFEST.to_owned()])
        {
            return Err(invalid());
        }
        let path = root.join(MANIFEST);
        regular(&path)?;
        let mut m: Self = serde_json::from_reader(File::open(path)?).map_err(|_| invalid())?;
        if m.format != "potask-backup-v1" || m.schema != SCHEMA {
            return Err(unsupported());
        }
        let checksum = std::mem::take(&mut m.checksum);
        if digest(&serde_json::to_string(&m)?) != checksum {
            return Err(invalid());
        }
        m.checksum = checksum;
        m.check_data(root, true)?;
        Ok(m)
    }
    pub fn check_data(&self, root: &Path, portable: bool) -> Result<()> {
        if portable && self.database != FileHash::read(&root.join(DB))? {
            return Err(invalid());
        }
        let db = read_db(root)?;
        if portable {
            check_portable(&db)?;
        }
        if inventory(&db)? != self.counts || inspect(&db, root, None)? != self.files {
            return Err(invalid());
        }
        Ok(())
    }
    pub fn write(&self, path: &Path) -> Result<()> {
        storage::write(&path.join(MANIFEST), &serde_json::to_vec_pretty(self)?)
    }
    pub fn total(&self) -> u64 {
        self.files
            .values()
            .fold(self.database.size, |total, f| total.saturating_add(f.size))
    }
    pub fn report(&self, status: &str) -> Value {
        json!({"status":status,"schema":self.schema,"counts":self.counts,
            "created_at":self.created_at,"bytes":self.total(),"file_count":self.files.len(),
            "database_sha256":self.database.sha256,"checksum":self.checksum})
    }
    pub fn copy_data(&self, source: &Path, target: &Path) -> Result<()> {
        // File names came from checking the exact UUID set against SQLite.
        let from = source.join(BLOBS);
        let to = target.join(BLOBS);
        fs::create_dir(&to)?;
        for name in self.files.keys() {
            storage::copy(&from.join(name), &to.join(name))?;
        }
        storage::copy(&source.join(DB), &target.join(DB))?;
        self.check_data(target, true)
    }
}

fn names(root: &Path) -> Result<BTreeSet<String>> {
    if !dir(root) {
        return Err(invalid());
    }
    fs::read_dir(root)?
        .map(|e| e?.file_name().into_string().map_err(|_| invalid()))
        .collect()
}

fn check_portable(db: &Connection) -> Result<()> {
    let residual: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sessions) OR EXISTS(SELECT 1 FROM invitations)
        OR EXISTS(SELECT 1 FROM psina_logins) OR EXISTS(SELECT 1 FROM psina_links)
        OR EXISTS(SELECT 1 FROM psina_pilot) OR EXISTS(SELECT 1 FROM psina_lease_grants WHERE revoked=0)
        OR NOT EXISTS(SELECT 1 FROM psina_state WHERE installation IS NULL AND mode='standalone')
        OR EXISTS(SELECT 1 FROM users WHERE password_hash IS NOT NULL)
        OR EXISTS(SELECT 1 FROM page_secret) OR EXISTS(SELECT 1 FROM adapter_keys)
        OR EXISTS(SELECT 1 FROM sqlite_schema WHERE name IN ('knowledge_bindings','knowledge_receipts','knowledge_attempts','knowledge_state'))
        OR EXISTS(SELECT 1 FROM extension_plans)
        OR EXISTS(SELECT 1 FROM assignments WHERE status='running' OR lease_until IS NOT NULL)
        OR EXISTS(SELECT 1 FROM connections WHERE lease_until!=0)",
        [],
        |r| r.get(0),
    )?;
    if residual {
        return Err(invalid());
    }
    Ok(())
}

// user_version alone cannot detect an extra trigger or a missing constraint.
// Compare the executable schema to this build, independent of OS line endings
// and optional query indexes installed when Store::open is first called.
fn definitions(db: &Connection) -> Result<BTreeSet<String>> {
    let mut statement = db.prepare(
        "SELECT sql FROM sqlite_schema WHERE type IN ('trigger','table','view')
         AND name NOT GLOB 'sqlite_*' AND sql IS NOT NULL",
    )?;
    let rows = statement.query_map([], |r| r.get::<_, String>(0))?;
    Ok(rows
        .map(|r| r.map(|sql| sql.replace("\r\n", "\n")))
        .collect::<rusqlite::Result<_>>()?)
}

fn check_schema(db: &Connection) -> Result<()> {
    version(db)?;
    let reference = Connection::open_in_memory()?;
    reference.execute_batch(include_str!("../v1.sql"))?;
    migrate(&reference)?;
    // The local consent tables are installed only on opt-in and stripped from snapshots.
    if db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='knowledge_bindings'")?
        .exists([])?
    {
        reference.execute_batch(include_str!("../knowledge.sql"))?;
        if db
            .prepare(
                "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='knowledge_attempts'",
            )?
            .exists([])?
        {
            reference.execute_batch(include_str!("../knowledge/attempts.sql"))?;
            if db
                .prepare(
                    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='knowledge_state'",
                )?
                .exists([])?
            {
                reference.execute_batch(include_str!("../knowledge/state.sql"))?;
            }
        }
    }
    if definitions(db)? != definitions(&reference)? {
        return Err(invalid());
    }
    Ok(())
}

pub(super) fn inventory(db: &Connection) -> Result<Counts> {
    check_schema(db)?;
    let check: String = db.pragma_query_value(None, "integrity_check", |r| r.get(0))?;
    if check != "ok" || db.prepare("PRAGMA foreign_key_check")?.exists([])? {
        return Err(invalid());
    }
    let mut counts = BTreeMap::new();
    for table in [
        "projects",
        "users",
        "members",
        "tasks",
        "comments",
        "links",
        "attachments",
        "audit",
        "qa_cycles",
        "qa_verdicts",
        "qa_checks",
        "qa_reports",
        "release_approvals",
        "incident_groups",
        "assignments",
        "proposals",
        "connections",
        "refresh_requests",
        "extensions",
        "extension_deliveries",
        "suggestions",
        "import_objects",
        "import_plans",
        "build_events",
        "packages",
        "sprints",
        "task_plan",
    ] {
        let n: u64 = db.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))?;
        counts.insert(table.to_owned(), n);
    }
    counts.insert("verdicts".into(), counts["qa_verdicts"]);
    if counts["tasks"]!=counts["task_plan"] ||
        db.prepare("SELECT 1 FROM task_plan p LEFT JOIN plan_fts f ON p.seq=f.rowid WHERE f.rowid IS NULL LIMIT 1")?.exists([])? {
        return Err(invalid());
    }
    Ok(counts)
}

fn blobs(
    db: &Connection,
    mut each: impl FnMut(&str, Option<(u64, &str)>) -> Result<()>,
) -> Result<()> {
    let mut stmt = db.prepare("SELECT id,size,metadata FROM attachments")?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        let size: u64 = row.get(1)?;
        let raw: String = row.get(2)?;
        let meta: Value = serde_json::from_str(&raw).map_err(|_| invalid())?;
        if !Uuid::parse_str(&id).is_ok_and(|v| v.to_string() == id)
            || meta["id"] != id
            || meta["size"] != size
        {
            return Err(invalid());
        }
        let hash = meta["sha256"].as_str().ok_or_else(invalid)?;
        each(&id, Some((size, hash)))?;
        if meta["preview"].as_bool().ok_or_else(invalid)? {
            each(&format!("{id}.png"), None)?;
        }
    }
    Ok(())
}

pub(super) fn required_bytes(db: &Connection, root: &Path) -> Result<(u64, u64)> {
    let page_size: u64 = db.pragma_query_value(None, "page_size", |r| r.get(0))?;
    let pages: u64 = db.pragma_query_value(None, "page_count", |r| r.get(0))?;
    let folder = root.join(BLOBS);
    let mut bytes = 0u64;
    blobs(db, |name, original| {
        if !dir(&folder) {
            return Err(invalid());
        }
        let size = regular(&folder.join(name))?;
        if original.is_some_and(|(len, _)| len != size) {
            return Err(invalid());
        }
        bytes = bytes.saturating_add(size).saturating_add(4096);
        Ok(())
    })?;
    Ok((pages.saturating_mul(page_size), bytes))
}

pub(super) fn copy_blobs(db: &Connection, source: &Path, target: &Path) -> Result<()> {
    fs::create_dir(target.join(BLOBS))?;
    inspect(db, source, Some(target))?;
    Ok(())
}

fn inspect(db: &Connection, root: &Path, destination: Option<&Path>) -> Result<Index> {
    let folder = root.join(BLOBS);
    let mut files = Index::new();
    blobs(db, |name, original| {
        if !dir(&folder) {
            return Err(invalid());
        }
        let path = folder.join(name);
        let hash = FileHash::read(&path)?;
        if original.is_some_and(|(size, expected)| size != hash.size || hash.sha256 != expected) {
            return Err(invalid());
        }
        if let Some(target) = destination {
            let output = target.join(BLOBS).join(name);
            storage::copy(&path, &output)?;
            if FileHash::read(&output)? != hash {
                return Err(invalid());
            }
        }
        files.insert(name.to_owned(), hash);
        Ok(())
    })?;
    if destination.is_none() && names(&folder)? != files.keys().cloned().collect() {
        return Err(invalid());
    }
    Ok(files)
}
