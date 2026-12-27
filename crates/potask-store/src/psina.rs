//! Private embedding API. Only the trusted adapter calls this, after mTLS
//! authorization. Never dispatch public Store::call operations to this module.
use super::*;

fn fresh(input: &Value) -> Result<()> {
    let ms = Utc::now().timestamp_millis();
    if input["expires_at_ms"]
        .as_i64()
        .is_some_and(|t| t > ms && t <= ms + 5000)
    {
        Ok(())
    } else {
        Err(Error::auth())
    }
}

fn principal(db: &Connection, input: &Value, project: &str) -> Result<account::Actor> {
    let user = psina_identity::actor(db, input)?;
    let (role, archived, username): (String, bool, String) = db.query_row(
        "SELECT m.role,p.archived,u.username FROM members m JOIN projects p ON p.id=m.project
         JOIN users u ON u.id=m.user_id WHERE m.project=? AND m.user_id=?",
        params![project, user],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    let mut a = account::Actor {
        id: user,
        username,
        owner: None,
        admin: false,
        role,
        archived,
        home: Some(project.into()),
        scopes: vec![],
    };
    if input.get("agent").is_some() {
        let agent = text(input, "agent")?;
        let (name, scopes): (String, String) = db.query_row(
            "SELECT u.username,s.scopes FROM users u JOIN sessions s ON s.user_id=u.id
             WHERE u.id=? AND u.owner_id=? AND s.project=? AND s.expires>?",
            params![agent, a.id, project, now()],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        a.owner = Some(a.id);
        a.id = agent.into();
        a.username = name;
        a.scopes = serde_json::from_str(&scopes)?;
    }
    Ok(a)
}

impl Store {
    /// Separate from bearer-token APIs. The caller must authenticate PSina,
    /// choose the installation and verify the live assignment before every call.
    pub fn psina(&self, op: &str, input: Value) -> Result<Value> {
        let _guard = self.writer.lock().map_err(|_| Error::internal())?;
        if backup::paused(&self.root)? {
            return Err(Error::forbidden());
        }
        let mut db = connect(&self.root, false)?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let result = if matches!(op, "identify" | "link" | "mode") {
            psina_identity::execute(&tx, op, &input)?
        } else {
            fresh(&input)?;
            let project = text(&input, "project_id")?;
            let team = text(&input, "team_id")?;
            let actor = principal(&tx, &input, project)?;
            let agent = actor.owner.is_some();
            let ctx = Request {
                db: &tx,
                store: self,
                actor,
                project,
                op,
                input: &input,
            };
            let allowed = |action| ctx.actor.allows(action);
            let result = match op {
                "task.list" | "task.search" | "task.get" | "attachment.get" | "task.transition"
                    if !agent && allowed(op) && (!ctx.actor.archived || !is_write(op)) =>
                {
                    psina_scope::execute(&ctx, team)?
                }
                "proposal.decide" if !agent && !ctx.actor.archived && allowed(op) => {
                    psina_lease::execute(&ctx, team)?
                }
                "assignment.claim" | "task.propose" | "assignment.revoke" | "proposal.receipt"
                    if agent
                        && !ctx.actor.archived
                        && [
                            "assignment.claim",
                            "assignment.submit",
                            "proposal.create",
                            "task.context",
                        ]
                        .into_iter()
                        .all(allowed) =>
                {
                    psina_lease::execute(&ctx, team)?
                }
                _ => return Err(Error::forbidden()),
            };
            fresh(&input)?;
            result
        };
        tx.commit()?;
        Ok(result)
    }
}
