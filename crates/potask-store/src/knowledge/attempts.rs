//! A proof is tied to an authenticated worker, its named assignment and the
//! owner's original consent. Only the prepare transaction can mint a reference.
use super::*;
use potask_ops::bridge::identifier;

struct Attempt {
    task_id: String,
    task_revision: i64,
    owner_binding: i64,
    until: Option<i64>,
}

fn lost() -> Error {
    Error::new(
        "lease_lost",
        "Аренда недоступна или её поколение изменилось.",
    )
}

fn id<'a>(input: &'a Value, key: &str) -> Result<&'a str> {
    input[key]
        .as_str()
        .filter(|s| identifier(s))
        .ok_or_else(Error::missing)
}

// Recheck the worker even when called with the reviewing human's binding.
// Submitted attempts no longer have a lease. Their agent and consent still
// have to be valid, and the task revision must not have changed.
fn current(
    db: &Connection,
    trust: &KnowledgeTrust,
    scope: &str,
    v: &Value,
    agent: &str,
    review: bool,
) -> Result<Attempt> {
    let status = if review { "submitted" } else { "running" };
    let (task_id, task_revision, owner, scopes, lease) = db
        .query_row(
            "SELECT a.task,t.revision,u.owner_id,s.scopes,min(a.deadline,a.lease_until,s.expires)
         FROM assignments a
         JOIN tasks t ON t.project=a.project AND t.id=a.task
         JOIN users u ON u.id=a.agent
         JOIN sessions s ON s.project=a.project AND s.user_id=a.agent
         WHERE a.project=?1 AND a.id=?2 AND a.generation=?3 AND a.status=?4
           AND a.designated=?5 AND a.agent=a.designated AND t.archived=0 AND s.expires>?6",
            params![
                trust.project_id,
                id(v, "assignment_id")?,
                generation(v)?,
                status,
                agent,
                now()
            ],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, Option<i64>>(4)?,
                ))
            },
        )
        .optional()?
        .ok_or_else(lost)?;
    let scopes: Vec<String> = serde_json::from_str(&scopes)?;
    if !["knowledge.attest", "assignment.submit"]
        .iter()
        .all(|scope| scopes.iter().any(|s| s == scope))
    {
        return Err(Error::forbidden());
    }
    let owner = binding(db, scope, Selector::User(&owner))?
        .filter(|b| b.active() && b.can_manage())
        .ok_or_else(Error::forbidden)?;
    let until = if review {
        None
    } else {
        Some(
            lease
                .filter(|until| *until > now())
                .ok_or_else(lost)?
                .min(owner.expires_at),
        )
    };
    Ok(Attempt {
        task_id,
        task_revision,
        owner_binding: owner.generation,
        until,
    })
}

pub(super) fn attest(ctx: &Consent<'_>, v: &Value) -> Result<Value> {
    if ctx.actor.owner.is_none() || ctx.actor.archived || !ctx.actor.allows("knowledge.attest") {
        return Err(Error::forbidden());
    }
    let job = current(ctx.db, ctx.trust, ctx.scope, v, &ctx.actor.id, false)?;
    let assignment = id(v, "assignment_id")?;
    let generation = generation(v)?;
    let challenge = digest(id(v, "challenge_id")?);
    let replay = ctx.receipt("knowledge.attest", v, job.owner_binding)?;
    if v["task_revision"] != job.task_revision {
        return Err(Error::revision(job.task_revision));
    }
    let until = job.until.ok_or_else(lost)?;
    if !replay {
        // A lost, unredeemed proof may be replaced only after expiry, under
        // the same consent and with a fresh challenge and idempotency key.
        let blocked:bool=ctx.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM knowledge_attempts WHERE assignment_id=? AND generation=?
              AND (owner_binding IS NOT ? OR task_revision!=? OR attempt_ref IS NOT NULL OR expires_at>?))",
            params![assignment,generation,job.owner_binding,job.task_revision,now()],|r|r.get(0))?;
        if blocked {
            return Err(conflict());
        }
        let nonce = format!("attest:{}", account::secret());
        let proof = pairing_code(ctx.token, &nonce);
        ctx.db.execute(
            "INSERT INTO knowledge_attempts
             (assignment_id,generation,scope,challenge_hash,owner_binding,task_revision,nonce,proof_hash,expires_at)
             VALUES(?,?,?,?,?,?,?,?,?)",
            params![assignment,generation,ctx.scope,challenge,job.owner_binding,job.task_revision,
                nonce,digest(&proof),until.min(now()+60)])?;
    }
    // The receipt includes the challenge and original consent. Never return a
    // stale credential or extend its validity on retry or lease renewal.
    let (nonce, expires) = ctx
        .db
        .query_row(
            "SELECT nonce,expires_at FROM knowledge_attempts
         WHERE scope=? AND challenge_hash=? AND assignment_id=? AND generation=?
           AND owner_binding=? AND expires_at>? AND expires_at<=?",
            params![
                ctx.scope,
                challenge,
                assignment,
                generation,
                job.owner_binding,
                now(),
                until
            ],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
        )
        .optional()?
        .ok_or_else(lost)?;
    Ok(json!({"attestation":pairing_code(ctx.token,&nonce),"expires_at":expires}))
}

pub(super) fn check(
    db: &Connection,
    trust: &KnowledgeTrust,
    scope: &str,
    v: &Value,
) -> Result<Value> {
    let review = match v["mode"].as_str() {
        Some("review") if v.get("attestation").is_none() && v.get("challenge_id").is_none() => true,
        Some("prepare") if v.get("attempt_ref").is_none() => false,
        _ => return Err(Error::missing()),
    };
    let reader = binding(
        db,
        scope,
        Selector::Peer(
            id(v, "binding_id")?,
            v["binding_generation"]
                .as_i64()
                .ok_or_else(Error::missing)?,
        ),
    )?
    .filter(|b| b.active() && !b.archived && potask_domain::may_use("task.get", &b.role))
    .ok_or_else(Error::missing)?;
    let agent = id(v, "agent_id")?;
    let assignment = id(v, "assignment_id")?;
    let generation = generation(v)?;
    let job = current(db, trust, scope, v, agent, review)?;
    if v["task_id"] != job.task_id || v["task_revision"] != job.task_revision {
        return Err(Error::missing());
    }
    let reference: String = if review {
        db.query_row(
            "SELECT attempt_ref FROM knowledge_attempts WHERE scope=? AND assignment_id=? AND generation=?
               AND owner_binding=? AND task_revision=? AND attempt_ref=?",
            params![scope,assignment,generation,job.owner_binding,job.task_revision,id(v,"attempt_ref")?],
            |r|r.get(0)
        )?
    } else {
        if reader.generation != job.owner_binding {
            return Err(Error::missing());
        }
        db.query_row(
            "UPDATE knowledge_attempts SET attempt_ref=coalesce(attempt_ref,?1)
             WHERE scope=?2 AND assignment_id=?3 AND generation=?4 AND owner_binding=?5 AND task_revision=?6
               AND challenge_hash=?7 AND proof_hash=?8 AND expires_at>?9 RETURNING attempt_ref",
            params![uid(),scope,assignment,generation,job.owner_binding,job.task_revision,
                digest(id(v,"challenge_id")?),digest(id(v,"attestation")?),now()],
            |r|r.get(0)
        )?
    };
    Ok(
        json!({"project_id":trust.project_id,"task_id":job.task_id,"task_revision":job.task_revision,
        "assignment_id":assignment,"generation":generation,"agent_id":agent,
        "status":if review {"submitted"} else {"running"},"attempt_ref":reference}),
    )
}
