//! Local consent and authorization only. The caller authenticates the peer,
//! selects the configured endpoint and performs network I/O between calls.
use super::*;
use std::sync::atomic::Ordering;
mod attempts;

#[derive(Clone, Debug)]
pub struct KnowledgeTrust {
    pub installation_id: String,
    pub peer_id: String,
    pub epoch: String,
    pub project_id: String,
    pub space_id: String,
}

impl KnowledgeTrust {
    fn scope(&self) -> Result<String> {
        let parts = [
            &self.installation_id,
            &self.peer_id,
            &self.epoch,
            &self.project_id,
            &self.space_id,
        ];
        if parts.iter().any(|id| id.trim().is_empty()) {
            return Err(Error::missing());
        }
        Ok(digest(&serde_json::to_string(&parts)?))
    }
}

struct Binding {
    generation: i64,
    username: String,
    role: String,
    archived: bool,
    session: Option<String>,
    nonce: Option<String>,
    binding_id: Option<String>,
    remote_name: Option<String>,
    expires_at: i64,
    pair_until: Option<i64>,
}

impl Binding {
    fn active(&self) -> bool {
        self.session.is_none() && self.binding_id.is_some()
    }
    fn can_manage(&self) -> bool {
        !self.archived && matches!(self.role.as_str(), "owner" | "planner" | "qa" | "member")
    }
}

enum Selector<'a> {
    User(&'a str),
    Code(&'a str),
    Peer(&'a str, i64),
}

fn binding(db: &Connection, scope: &str, select: Selector<'_>) -> Result<Option<Binding>> {
    let (user, code, id, generation) = match select {
        Selector::User(user) => (Some(user), None, None, None),
        Selector::Code(code) => (None, Some(digest(code)), None, None),
        Selector::Peer(id, generation) => (None, None, Some(id), Some(generation)),
    };
    Ok(db.query_row(
        "SELECT b.generation,u.username,m.role,p.archived,b.session,b.nonce,
                b.binding_id,b.remote_name,b.expires_at,b.pair_until
         FROM knowledge_bindings b
         JOIN members m ON m.project=b.project AND m.user_id=b.user_id
         JOIN projects p ON p.id=b.project
         JOIN users u ON u.id=b.user_id AND u.owner_id IS NULL
         WHERE b.scope=?1 AND b.expires_at>?2
           AND (b.user_id=?3 OR b.code_hash=?4 OR (b.binding_id=?5 AND b.generation=?6))
           AND (b.session IS NULL OR (b.pair_until>?2 AND EXISTS(
               SELECT 1 FROM sessions s WHERE s.digest=b.session AND s.user_id=b.user_id AND s.expires>?2)))",
        params![scope,now(),user,code,id,generation],
        |r| Ok(Binding {
            generation:r.get(0)?, username:r.get(1)?, role:r.get(2)?, archived:r.get(3)?,
            session:r.get(4)?, nonce:r.get(5)?, binding_id:r.get(6)?, remote_name:r.get(7)?,
            expires_at:r.get(8)?, pair_until:r.get(9)?,
        }),
    ).optional()?)
}

// A retry from the initiating session can reproduce the code, without persisting
// it as plaintext. The token and a fresh per-attempt nonce are both required.
fn pairing_code(token: &str, nonce: &str) -> String {
    let hash = Sha256::new()
        .chain_update(b"potask/knowledge/v1/")
        .chain_update(nonce)
        .chain_update(token)
        .finalize();
    let mut bytes = [0; 16];
    bytes.copy_from_slice(&hash[..16]);
    uuid::Builder::from_random_bytes(bytes)
        .into_uuid()
        .to_string()
}

fn status(
    trust: &KnowledgeTrust,
    actor: &account::Actor,
    token: &str,
    current: Option<&Binding>,
) -> Value {
    let mut out = json!({"state":"unpaired","username":actor.username,"peer_id":trust.peer_id,"space_id":trust.space_id});
    if let Some(b) = current {
        out["generation"] = json!(b.generation);
        out["expires_at"] = json!(b.expires_at);
        if b.active() {
            out["state"] = json!("active");
            out["remote_name"] = json!(b.remote_name);
        } else if b.binding_id.is_some() && b.session.as_ref() == Some(&digest(token)) {
            out["state"] = json!("review");
            out["remote_name"] = json!(b.remote_name);
            out["pair_until"] = json!(b.pair_until);
        } else {
            out["state"] = json!("pending");
            if b.session.as_ref() == Some(&digest(token))
                && let Some(nonce) = &b.nonce
            {
                out["pairing_code"] = json!(pairing_code(token, nonce));
            }
        }
    }
    out
}

fn generation(input: &Value) -> Result<i64> {
    input["generation"]
        .as_i64()
        .filter(|n| *n > 0)
        .ok_or_else(Error::missing)
}

fn conflict() -> Error {
    Error::new(
        "idempotency_conflict",
        "Ключ уже использован для другого запроса.",
    )
}

struct Consent<'a> {
    db: &'a Connection,
    actor: &'a account::Actor,
    trust: &'a KnowledgeTrust,
    scope: &'a str,
    token: &'a str,
}

impl Consent<'_> {
    fn receipt(&self, op: &str, v: &Value, generation: i64) -> Result<bool> {
        let key = Uuid::parse_str(text(v, "idempotency_key")?)
            .map_err(|_| Error::invalid("Ожидается UUID."))?
            .to_string();
        let data = if op == "knowledge.attest" {
            json!([
                self.scope,
                op,
                v["assignment_id"],
                v["generation"],
                v["task_revision"],
                v["challenge_id"]
            ])
        } else {
            json!([
                self.scope,
                op,
                v["generation"],
                v["task_id"],
                v["expected_revision"],
                v["intent"],
                v["link_id"],
                v["link_revision"],
                v["revision"],
                matches!(op, "knowledge.start" | "knowledge.confirm").then(|| digest(self.token))
            ])
        };
        let fingerprint = digest(&data.to_string());
        let project = &self.trust.project_id;
        let stored = self.db.query_row(
            "SELECT fingerprint,generation FROM knowledge_receipts WHERE user_id=? AND project=? AND key=?",
            params![self.actor.id,project,key],|r|Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?))
        ).optional()?;
        if let Some((saved, previous)) = stored {
            if saved != fingerprint || previous != generation {
                return Err(conflict());
            }
            return Ok(true);
        }
        self.db.execute(
            "INSERT INTO knowledge_receipts VALUES(?,?,?,?,?,?)",
            params![self.actor.id, project, key, fingerprint, generation, now()],
        )?;
        Ok(false)
    }

    fn user(&self, op: &str, v: &Value) -> Result<Value> {
        let read = || binding(self.db, self.scope, Selector::User(&self.actor.id));
        let current = read()?;
        let show = |row: Option<&Binding>| status(self.trust, self.actor, self.token, row);
        match op {
            "knowledge.status" => return Ok(show(current.as_ref())),
            "knowledge.start" => {
                if let Some(b) = current {
                    if self.receipt(op, v, b.generation)? {
                        return Ok(show(Some(&b)));
                    }
                    return Err(Error::new(
                        "already_exists",
                        "Сначала отключите прежнее сопряжение.",
                    ));
                }
                let nonce = account::secret();
                let until = now() + 300;
                self.db.execute(
                    "INSERT INTO knowledge_bindings(scope,project,user_id,session,nonce,code_hash,pair_until,expires_at)
                     VALUES(?,?,?,?,?,?,?,?)",
                    params![self.scope,self.trust.project_id,self.actor.id,digest(self.token),nonce,
                        digest(&pairing_code(self.token,&nonce)),until,until])?;
                self.receipt(op, v, self.db.last_insert_rowid())?;
            }
            "knowledge.confirm" | "knowledge.revoke" => {
                let attempt = generation(v)?;
                let replay = self.receipt(op, v, attempt)?;
                if replay && current.is_none() && op == "knowledge.revoke" {
                    return Ok(show(None));
                }
                let b = current
                    .filter(|b| b.generation == attempt)
                    .ok_or_else(Error::missing)?;
                if op == "knowledge.revoke" {
                    self.db.execute(
                        "DELETE FROM knowledge_bindings WHERE generation=?",
                        [attempt],
                    )?;
                } else if !replay {
                    if b.binding_id.is_none() || b.session.as_ref() != Some(&digest(self.token)) {
                        return Err(Error::missing());
                    }
                    self.db.execute("UPDATE knowledge_bindings SET session=NULL,nonce=NULL,code_hash=NULL,pair_until=NULL WHERE generation=?",[attempt])?;
                }
            }
            "knowledge.list" | "knowledge.open" | "knowledge.handoff" => {
                let b = current.filter(Binding::active).ok_or_else(Error::missing)?;
                let project = &self.trust.project_id;
                let id = tasks::resolve_in(self.db, project, text(v, "task_id")?)?;
                let task = tasks::preview(self.db, project, &id)?;
                if op == "knowledge.handoff" {
                    if !b.can_manage() {
                        return Err(Error::forbidden());
                    }
                    if !matches!(v["intent"].as_str(), Some("link" | "unlink")) {
                        return Err(Error::invalid("Укажите link или unlink."));
                    }
                    self.receipt(op, v, b.generation)?;
                    revision(v, task["revision"].as_i64().ok_or_else(Error::internal)?)?;
                }
                return Ok(json!({"binding_id":b.binding_id,"generation":b.generation,
                    "task_id":id,"task_revision":task["revision"],"can_manage":b.can_manage()}));
            }
            _ => return Err(Error::missing()),
        }
        Ok(show(read()?.as_ref()))
    }
}

fn peer(
    db: &Connection,
    trust: &KnowledgeTrust,
    scope: &str,
    op: &str,
    v: &Value,
) -> Result<Value> {
    match op {
        "knowledge.assignment_check" => attempts::check(db, trust, scope, v),
        "pair.inspect" | "pair.approve" => {
            let code = text(v, "pairing_code")?;
            let b = binding(db, scope, Selector::Code(code))?
                .filter(|b| !b.archived && !b.active())
                .ok_or_else(Error::missing)?;
            if op == "pair.inspect" {
                if b.binding_id.is_some() {
                    return Err(Error::missing());
                }
                return Ok(json!({"username":b.username}));
            }
            let id = text(v, "binding_id")?;
            let name = text(v, "remote_name")?;
            let until = v["expires_at"].as_i64().ok_or_else(Error::missing)?;
            let current = now();
            if id.len() > 128
                || !id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
                || name.chars().count() > 128
                || name.chars().any(char::is_control)
                || until <= current
                || until > current + 30 * 86400
            {
                return Err(Error::missing());
            }
            if let Some(previous) = b.binding_id {
                if previous != id || b.remote_name.as_deref() != Some(name) || b.expires_at != until
                {
                    return Err(Error::missing());
                }
            } else {
                db.execute("UPDATE knowledge_bindings SET binding_id=?,remote_name=?,expires_at=?,nonce=NULL WHERE generation=?",
                    params![id,name,until,b.generation])?;
            }
            Ok(json!({"username":b.username,"generation":b.generation}))
        }
        "pair.revoke" | "task.preview" => {
            let id = text(v, "binding_id")?;
            let attempt = generation(v)?;
            let b = binding(db, scope, Selector::Peer(id, attempt))?.ok_or_else(Error::missing)?;
            if op == "pair.revoke" {
                db.execute(
                    "DELETE FROM knowledge_bindings WHERE generation=?",
                    [b.generation],
                )?;
                return Ok(json!({"ok":true}));
            }
            if !b.active() || b.archived || !potask_domain::may_use("task.get", &b.role) {
                return Err(Error::missing());
            }
            match v["intent"].as_str() {
                Some("read") => (),
                Some("manage") if b.can_manage() => (),
                _ => return Err(Error::missing()),
            }
            let task = tasks::resolve_in(db, &trust.project_id, text(v, "task_id")?)?;
            tasks::preview(db, &trust.project_id, &task)
        }
        _ => Err(Error::missing()),
    }
}

impl Store {
    /// Discard pending pairing codes, reviews and agent proofs together.
    /// Keep completed consent for the same epoch. Legacy databases have no
    /// host tables, so starting without the adapter performs no migration.
    pub fn knowledge_disable_attempts(&self) -> Result<()> {
        let _guard = self.writer.lock().map_err(|_| Error::internal())?;
        self.knowledge_enabled.store(false, Ordering::Release);
        let mut db = connect(&self.root, false)?;
        let tx = db.transaction()?;
        if tx
            .prepare(
                "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='knowledge_bindings'",
            )?
            .exists([])?
        {
            tx.execute(
                "DELETE FROM knowledge_bindings WHERE session IS NOT NULL",
                [],
            )?;
        }
        if tx
            .prepare(
                "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='knowledge_attempts'",
            )?
            .exists([])?
        {
            tx.execute(
                "UPDATE knowledge_attempts SET owner_binding=NULL WHERE owner_binding IS NOT NULL",
                [],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    fn knowledge_tx<T>(
        &self,
        epoch: &str,
        write: bool,
        action: impl FnOnce(&Connection) -> Result<T>,
    ) -> Result<T> {
        if backup::paused(&self.root)? {
            return Err(Error::new(
                "recovery_pending",
                "Подключения приостановлены после восстановления.",
            ));
        }
        self.with_db(write, |db| {
            // A delayed blocking job may have been queued before the bridge
            // stopped. Check again inside the same lock as revocation.
            if !self.knowledge_enabled.load(Ordering::Acquire) {
                return Err(Error::missing());
            }
            let tx = db.transaction_with_behavior(if write {
                TransactionBehavior::Immediate
            } else {
                TransactionBehavior::Deferred
            })?;
            if tx
                .prepare("SELECT 1 FROM knowledge_state WHERE version!=1 OR epoch!=?")?
                .exists([epoch])?
            {
                return Err(Error::missing());
            }
            if write {
                tx.execute(
                    "DELETE FROM knowledge_bindings WHERE expires_at<=?1 OR pair_until<=?1
                 OR session IN (SELECT digest FROM sessions WHERE expires<=?1)",
                    [now()],
                )?;
                tx.execute(
                    "DELETE FROM knowledge_receipts WHERE created_at<?",
                    [now() - 86400],
                )?;
            }
            let result = action(&tx)?;
            tx.commit()?;
            Ok(result)
        })
        .map(|(result, _, _)| result)
    }

    /// Install host-local state on opt-in, leaving the portable v6 schema unchanged.
    pub fn knowledge_enable(&self) -> Result<()> {
        self.initialize_knowledge(None)
    }

    /// Bind local consent to the exact trust configuration in the same
    /// transaction as revocation, including on upgrade from an unversioned host.
    pub fn knowledge_enable_for(&self, epoch: &str) -> Result<()> {
        if epoch.trim().is_empty() {
            return Err(Error::invalid("Не задана эпоха доверия."));
        }
        self.initialize_knowledge(Some(epoch))
    }

    fn initialize_knowledge(&self, epoch: Option<&str>) -> Result<()> {
        let _guard = self.writer.lock().map_err(|_| Error::internal())?;
        self.knowledge_enabled.store(false, Ordering::Release);
        let mut db = connect(&self.root, false)?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute_batch(include_str!("knowledge.sql"))?;
        tx.execute_batch(include_str!("knowledge/attempts.sql"))?;
        tx.execute_batch(include_str!("knowledge/state.sql"))?;
        let saved: Option<(i64, String)> = tx
            .query_row("SELECT version,epoch FROM knowledge_state", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .optional()?;
        if saved.as_ref().is_some_and(|(version, _)| *version != 1) {
            return Err(Error::new(
                "unsupported_version",
                "Несовместимая версия сопряжения.",
            ));
        }
        if let Some(epoch) = epoch
            && saved.as_ref().is_none_or(|(_, current)| current != epoch)
        {
            // ON DELETE SET NULL also invalidates every old attempt.
            tx.execute("DELETE FROM knowledge_bindings", [])?;
            tx.execute(
                "INSERT OR REPLACE INTO knowledge_state VALUES(1,1,?)",
                [epoch],
            )?;
        }
        tx.commit()?;
        self.knowledge_enabled.store(true, Ordering::Release);
        Ok(())
    }

    /// For list/open/handoff the result is internal authorization metadata.
    /// Check it again after contacting the peer, before serving the response.
    pub fn knowledge_user(
        &self,
        trust: &KnowledgeTrust,
        token: &str,
        op: &str,
        input: &Value,
    ) -> Result<Value> {
        if input["project_id"] != trust.project_id {
            return Err(Error::missing());
        }
        let scope = trust.scope()?;
        let write = matches!(
            op,
            "knowledge.start"
                | "knowledge.confirm"
                | "knowledge.revoke"
                | "knowledge.handoff"
                | "knowledge.attest"
        );
        self.knowledge_tx(&trust.epoch, write, |db| {
            let actor = account::authenticate(db, token, &trust.project_id)?;
            let consent = Consent {
                db,
                actor: &actor,
                trust,
                scope: &scope,
                token,
            };
            if op == "knowledge.attest" {
                return attempts::attest(&consent, input);
            }
            if actor.owner.is_some()
                || !actor.allows("task.get")
                || (actor.archived && !matches!(op, "knowledge.status" | "knowledge.revoke"))
            {
                return Err(Error::forbidden());
            }
            consent.user(op, input)
        })
    }

    /// Only for requests from the configured, authenticated service, never a public user route.
    /// No session is impersonated and no outbound request is made.
    pub fn knowledge_peer(&self, trust: &KnowledgeTrust, op: &str, input: &Value) -> Result<Value> {
        let scope = trust.scope()?;
        let write = matches!(op, "pair.approve" | "pair.revoke")
            || (op == "knowledge.assignment_check" && input["mode"] == "prepare");
        self.knowledge_tx(&trust.epoch, write, |db| peer(db, trust, &scope, op, input))
            .map_err(|e| match e.code.as_str() {
                "busy" | "internal" | "recovery_pending" => e,
                _ => Error::missing(),
            })
    }
}
