use super::*;
use argon2::{Argon2, PasswordHash, PasswordHasher, PasswordVerifier, password_hash::SaltString};
use potask_domain::{AGENT_OPERATIONS, ROLES, may_use, valid_key};
use rand::{RngCore, rngs::OsRng};

pub(super) fn secret() -> String {
    let mut bytes = [0u8; 32];
    OsRng.fill_bytes(&mut bytes);
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

fn name<'a>(input: &'a Value, key: &str) -> Result<&'a str> {
    let s = text(input, key)?;
    if key == "username" && s.to_ascii_lowercase().starts_with("agent:") {
        return Err(Error::invalid(
            "Префикс agent: зарезервирован для служебных записей.",
        ));
    }
    if !(2..=64).contains(&s.chars().count()) || s.chars().any(char::is_control) {
        return Err(Error::invalid(
            "Допустимая длина имени от 2 до 64 символов.",
        ));
    }
    Ok(s)
}

pub(super) fn session(db: &Connection, op: &str, token: &str, input: &Value) -> Result<Value> {
    if op == "auth.logout" {
        db.execute("DELETE FROM sessions WHERE digest=?", [digest(token)])?;
        return Ok(json!({"ok":true}));
    }
    let username = name(input, "username")?;
    let lookup = username.to_lowercase();
    let password = input["password"].as_str().ok_or_else(Error::auth)?;
    if !(12..=128).contains(&password.chars().count()) {
        return Err(Error::invalid(
            "Пароль должен содержать от 12 до 128 символов.",
        ));
    }
    let (user, canonical) = match op {
        "auth.activate" => {
            let code = digest(text(input, "code")?);
            let pending = db
                .query_row(
                    "SELECT user_id FROM invitations WHERE digest=? AND expires>?",
                    params![code, now()],
                    |r| r.get::<_, Option<String>>(0),
                )
                .optional()?
                .ok_or_else(Error::auth)?;
            let hash = Argon2::default()
                .hash_password(password.as_bytes(), &SaltString::generate(&mut OsRng))
                .map_err(|_| Error::internal())?
                .to_string();
            let (id, canonical) = if let Some(id) = pending {
                let canonical = db.query_row(
                    "UPDATE users SET password_hash=?,active=1 WHERE id=? AND lookup=?
                     AND active=0 AND owner_id IS NULL AND password_hash IS NULL RETURNING username",
                    params![hash,id,lookup], |r|r.get::<_,String>(0)
                ).optional()?.ok_or_else(Error::auth)?;
                (id, canonical)
            } else {
                let id = uid();
                db.execute(
                    "INSERT INTO users(id,username,lookup,password_hash,admin,active) VALUES(?,?,?,?,1,1)",
                    params![id, username, lookup, hash],
                )?;
                (id, username.to_owned())
            };
            db.execute("DELETE FROM invitations WHERE digest=?", [code])?;
            (id, canonical)
        }
        "auth.login" => {
            let (id,canonical,hash)=db.query_row(
                "SELECT u.id,u.username,u.password_hash FROM users u JOIN psina_policy p ON p.id=u.id
                 WHERE u.lookup=? AND p.active=1 AND p.managed=0 AND p.local_login=1",
                [lookup],
                |r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?))
            ).optional()?.ok_or_else(Error::auth)?;
            let parsed = PasswordHash::new(&hash).map_err(|_| Error::internal())?;
            Argon2::default()
                .verify_password(password.as_bytes(), &parsed)
                .map_err(|_| Error::auth())?;
            (id, canonical)
        }
        _ => return Err(Error::missing()),
    };
    // Activation in a managed installation must also go through PSina.
    // A denied activation rolls the invitation and password change back.
    if !db
        .prepare("SELECT 1 FROM psina_policy WHERE id=? AND active=1 AND managed=0")?
        .exists([&user])?
    {
        return Err(Error::auth());
    }
    let bearer = secret();
    db.execute("DELETE FROM sessions WHERE expires<=?", [now()])?;
    db.execute(
        "INSERT INTO sessions(digest,user_id,expires) VALUES(?,?,?)",
        params![digest(&bearer), user, now() + 43200],
    )?;
    db.execute(
        "INSERT INTO psina_logins(digest,issued) VALUES(?,?)",
        params![digest(&bearer), now()],
    )?;
    db.execute(
        "INSERT INTO audit(actor,action,request_id,created_at,details) VALUES(?,?,?,?,'{}')",
        params![
            user,
            op,
            input["request_id"].as_str().unwrap_or_default(),
            timestamp()
        ],
    )?;
    Ok(json!({"user_id":user,"username":canonical,"token":bearer}))
}

#[derive(Clone)]
pub(super) struct Actor {
    pub id: String,
    pub username: String,
    pub owner: Option<String>,
    pub admin: bool,
    pub role: String,
    pub archived: bool,
    pub home: Option<String>,
    pub(super) scopes: Vec<String>,
}

impl Actor {
    pub fn allows(&self, op: &str) -> bool {
        if self.scopes.iter().any(|s| s == "delivery.list") {
            return self.owner.is_some()
                && self.role == "owner"
                && matches!(
                    op,
                    "delivery.list" | "delivery.propose" | "capabilities" | "whoami"
                );
        }
        match op {
            "whoami" | "capabilities" | "project.list" => true,
            // A projection uses the existing agent scope and excludes archived projects.
            "task.preview" => !self.archived && self.allows("task.get"),
            "knowledge.attest" if !self.allows("assignment.submit") => false,
            "project.create" => self.admin && self.owner.is_none(),
            "assignment.claim" | "assignment.renew" | "assignment.submit" | "proposal.create"
                if self.owner.is_none() =>
            {
                false
            }
            _ => {
                may_use(op, &self.role)
                    && (self.owner.is_none()
                        || (AGENT_OPERATIONS.contains(&op)
                            && self.scopes.iter().any(|name| name == op)))
            }
        }
    }
}

pub(super) fn authenticate(db: &Connection, token: &str, project: &str) -> Result<Actor> {
    let mut a = db
        .query_row(
            "SELECT u.id,u.username,u.owner_id,u.admin,s.project,coalesce(s.scopes,'[]')
         FROM sessions s JOIN users u ON s.user_id=u.id
         JOIN psina_policy p ON p.id=coalesce(u.owner_id,u.id)
         WHERE s.digest=? AND s.expires>? AND u.active=1 AND p.active=1 AND p.managed=0
         AND p.local_login=1",
            params![digest(token), now()],
            |r| {
                Ok(Actor {
                    id: r.get(0)?,
                    username: r.get(1)?,
                    owner: r.get(2)?,
                    admin: r.get(3)?,
                    home: r.get(4)?,
                    scopes: serde_json::from_str(&r.get::<_, String>(5)?).unwrap_or_default(),
                    role: String::new(),
                    archived: false,
                })
            },
        )
        .optional()?
        .ok_or_else(Error::auth)?;
    if a.home
        .as_deref()
        .is_some_and(|home| !project.is_empty() && home != project)
    {
        return Err(Error::missing());
    }
    let project = a.home.as_deref().unwrap_or(project);
    if !project.is_empty() {
        let owner = a.owner.as_ref().unwrap_or(&a.id);
        (a.role, a.archived) = membership(db, project, owner)?;
    }
    Ok(a)
}

fn membership(db: &Connection, project: &str, user: &str) -> Result<(String, bool)> {
    Ok(db.query_row(
        "SELECT m.role,p.archived FROM members m JOIN projects p ON p.id=m.project
         WHERE p.id=? AND m.user_id=?",
        params![project, user],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?)
}

// Only a successful creation audited under the new project's own ID marks a
// demo. Keys, names and editable task labels are never proof of its origin.
const PROJECTS: &str = "SELECT p.id,p.key,p.name,p.archived,p.revision,m.role,
    EXISTS(SELECT 1 FROM audit a WHERE a.project=p.id AND a.task IS NULL
        AND a.action='project.create' AND json_extract(a.details,'$.id')=p.id
        AND json_type(a.details,'$.demo')='true')
    FROM projects p JOIN members m ON m.project=p.id WHERE m.user_id=?";

fn project_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let mut row = json!({"id":r.get::<_,String>(0)?,"key":r.get::<_,String>(1)?,"name":r.get::<_,String>(2)?,"archived":r.get::<_,bool>(3)?,"revision":r.get::<_,i64>(4)?,"role":r.get::<_,String>(5)?});
    if r.get::<_, bool>(6)? {
        row["demo"] = json!(true);
    }
    Ok(row)
}
fn member_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    Ok(
        json!({"user_id":r.get::<_,String>(0)?,"username":r.get::<_,String>(1)?,"role":r.get::<_,String>(2)?,"team_id":r.get::<_,Option<String>>(3)?}),
    )
}

fn last_owner(ctx: &Request, id: &str) -> Result<()> {
    // Protect both the current login path and the standalone recovery path.
    let last: bool = ctx.db.query_row(
        "SELECT EXISTS(SELECT 1 FROM psina_owners o WHERE o.user_id=? AND o.project=? AND (
           (o.available AND NOT EXISTS(SELECT 1 FROM psina_owners n WHERE n.project=o.project
             AND n.user_id<>o.user_id AND n.available)) OR
           (o.local_login AND NOT EXISTS(SELECT 1 FROM psina_owners n WHERE n.project=o.project
             AND n.user_id<>o.user_id AND n.local_login))))",
        params![id, ctx.project],
        |r| r.get(0),
    )?;
    if last {
        return Err(Error::new(
            "last_owner",
            "В проекте должен остаться владелец.",
        ));
    }
    Ok(())
}

pub(super) fn execute(ctx: &Request) -> Result<Value> {
    let (p, a, v, db) = (ctx.project, &ctx.actor, ctx.input, ctx.db);
    let result = match ctx.op {
        "whoami" => {
            let owner_username = a
                .owner
                .as_ref()
                .map(|id| {
                    db.query_row("SELECT username FROM users WHERE id=?", [id], |r| {
                        r.get::<_, String>(0)
                    })
                })
                .transpose()?;
            json!({
                "user_id":a.id,
                "username":a.username,
                "kind":if a.owner.is_some(){"agent"}else{"human"},
                "admin":a.admin,
                "owner_id":a.owner,
                "owner_username":owner_username
            })
        }
        "capabilities" => {
            let allowed = potask_ops::CATALOG
                .iter()
                .map(|op| op.name.as_str())
                .filter(|op| a.allows(op) && (!a.archived || allowed_in_archive(op)))
                .collect::<Vec<_>>();
            json!({"operations":allowed})
        }
        "project.list" => {
            let owner = a.owner.as_ref().unwrap_or(&a.id);
            let items = db
                .prepare(&format!(
                    "{PROJECTS} AND (? IS NULL OR p.id=?) ORDER BY p.key"
                ))?
                .query_map(params![owner, a.home, a.home], project_row)?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            json!({"items":items})
        }
        "project.create" => {
            let demo = v
                .get("demo")
                .map_or(Some(false), Value::as_bool)
                .ok_or_else(|| Error::invalid("Укажите признак демонстрации."))?;
            let key = text(v, "key")?;
            if !valid_key(key) {
                return Err(Error::invalid(
                    "Ключ проекта должен содержать от 2 до 10 букв A–Z и цифр и начинаться с буквы.",
                ));
            }
            let title = text(v, "name")?;
            if title.chars().count() > 128 {
                return Err(Error::invalid("Слишком длинное название проекта."));
            }
            let id = uid();
            db.execute(
                "INSERT INTO projects(id,key,name) VALUES(?,?,?)",
                params![id, key, title],
            )?;
            db.execute(
                "INSERT INTO members(project,user_id,role) VALUES(?,?,'owner')",
                params![id, a.id],
            )?;
            let mut project = json!({"id":id,"name":title,"key":key,"role":"owner","archived":false,"revision":1});
            if demo {
                let mut actor = a.clone();
                (actor.role, actor.archived) = membership(db, &id, &actor.id)?;
                let created = Request {
                    actor,
                    project: &id,
                    ..*ctx
                };
                project["demo"] = json!(true);
                created.audit(None, project.clone())?;
                demo::seed(&created)?;
                return Ok(project);
            }
            project
        }
        "project.update" => {
            let rev = db.query_row("SELECT revision FROM projects WHERE id=?", [p], |r| {
                r.get(0)
            })?;
            revision(v, rev)?;
            let archived = v["archived"]
                .as_bool()
                .ok_or_else(|| Error::invalid("Укажите признак архивирования."))?;
            db.execute(
                "UPDATE projects SET archived=?,revision=revision+1 WHERE id=?",
                params![archived, p],
            )?;
            db.query_row(&format!("{PROJECTS} AND p.id=?"), [&a.id, p], project_row)?
        }
        "team.list" => {
            let items = db
                .prepare("SELECT id,name FROM teams WHERE project=? ORDER BY name")?
                .query_map([p], |r| {
                    Ok(json!({"id":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?}))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            json!({"items":items})
        }
        "team.create" => {
            let title = text(v, "name")?;
            if title.chars().count() > 128 {
                return Err(Error::invalid("Слишком длинное название команды."));
            }
            let id = uid();
            db.execute(
                "INSERT INTO teams(id,project,name) VALUES(?,?,?)",
                params![id, p, title],
            )?;
            json!({"id":id,"name":title})
        }
        "member.list" => {
            let items=db.prepare("SELECT u.id,u.username,m.role,m.team_id FROM members m JOIN users u ON u.id=m.user_id WHERE m.project=? ORDER BY u.username")?.query_map([p],member_row)?.collect::<rusqlite::Result<Vec<_>>>()?;
            json!({"items":items})
        }
        "member.add" => add_member(ctx)?,
        "member.revoke" => {
            let id = text(v, "user_id")?;
            last_owner(ctx, id)?;
            if db.execute(
                "DELETE FROM members WHERE project=? AND user_id=?",
                params![p, id],
            )? == 0
            {
                return Err(Error::missing());
            }
            db.execute("DELETE FROM sessions WHERE project=? AND user_id IN (SELECT id FROM users WHERE owner_id=?)",params![p,id])?;
            db.execute(
                "DELETE FROM invitations WHERE project=? AND user_id=?",
                params![p, id],
            )?;
            db.execute("DELETE FROM users WHERE id=? AND active=0 AND owner_id IS NULL AND NOT EXISTS(SELECT 1 FROM members WHERE user_id=?)",params![id,id])?;
            json!({"ok":true})
        }
        "agent.create" => create_agent(ctx)?,
        "agent.revoke" => {
            if db.execute(
                "DELETE FROM sessions WHERE project=? AND user_id=?",
                params![p, text(v, "agent_id")?],
            )? == 0
            {
                return Err(Error::missing());
            }
            json!({"ok":true})
        }
        _ => return Err(Error::missing()),
    };
    if is_write(ctx.op) {
        let mut details = v.clone();
        if let Some(fields) = details.as_object_mut() {
            fields.remove("idempotency_key");
            fields.remove("request_id");
            for k in ["id", "agent_id", "user_id"] {
                if let Some(id) = result.get(k) {
                    fields.insert(k.into(), id.clone());
                }
            }
        }
        ctx.audit(None, details)?;
    }
    Ok(result)
}

fn add_member(ctx: &Request) -> Result<Value> {
    let (p, v, db) = (ctx.project, ctx.input, ctx.db);
    let username = name(v, "username")?;
    let role = text(v, "role")?;
    if !ROLES.contains(&role) {
        return Err(Error::invalid("Неизвестная роль."));
    }
    let team = if v["team_id"].is_null() {
        None
    } else {
        let id = text(v, "team_id")?;
        db.query_row(
            "SELECT 1 FROM teams WHERE id=? AND project=?",
            params![id, p],
            |_| Ok(()),
        )?;
        Some(id)
    };
    let lookup = username.to_lowercase();
    let existing = db
        .query_row(
            "SELECT id,active=0 FROM users WHERE lookup=? AND owner_id IS NULL",
            [&lookup],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?)),
        )
        .optional()?;
    let (id, invite) = if let Some((id, pending)) = existing {
        if pending {
            db.query_row(
                "SELECT 1 FROM members WHERE project=? AND user_id=?",
                params![p, id],
                |_| Ok(()),
            )?;
        }
        if role != "owner" {
            last_owner(ctx, &id)?;
        }
        (id, pending)
    } else {
        let id = uid();
        db.execute(
            "INSERT INTO users(id,username,lookup) VALUES(?,?,?)",
            params![id, username, lookup],
        )?;
        (id, true)
    };
    db.execute("INSERT INTO members(project,user_id,role,team_id) VALUES(?,?,?,?) ON CONFLICT(project,user_id) DO UPDATE SET role=excluded.role,team_id=excluded.team_id",params![p,id,role,team])?;
    let mut result=db.query_row("SELECT u.id,u.username,m.role,m.team_id FROM members m JOIN users u ON u.id=m.user_id WHERE m.project=? AND u.id=?",params![p,id],member_row)?;
    if invite {
        let code = secret();
        db.execute(
            "INSERT OR REPLACE INTO invitations(digest,user_id,project,expires) VALUES (?,?,?,?)",
            params![digest(&code), id, p, now() + 86400],
        )?;
        result["code"] = json!(code);
    }
    Ok(result)
}

fn create_agent(ctx: &Request) -> Result<Value> {
    let (p, a, v, db) = (ctx.project, &ctx.actor, ctx.input, ctx.db);
    let username = name(v, "name")?;
    let scopes = v["scopes"]
        .as_array()
        .ok_or_else(|| Error::invalid("Укажите разрешения агента."))?;
    if scopes.iter().any(|scope| {
        !scope
            .as_str()
            .is_some_and(|s| AGENT_OPERATIONS.contains(&s) && may_use(s, &a.role))
    }) {
        return Err(Error::forbidden());
    }
    let ttl = v
        .get("ttl_seconds")
        .map_or(Some(86400), Value::as_i64)
        .filter(|n| (1..=2592000).contains(n))
        .ok_or_else(|| Error::invalid("Срок действия агента от секунды до 30 дней."))?;
    let id = uid();
    let token = secret();
    db.execute(
        "INSERT INTO users(id,username,lookup,owner_id) VALUES(?,?,?,?)",
        params![id, username, format!("agent:{id}"), a.id],
    )?;
    db.execute(
        "INSERT INTO sessions(digest,user_id,expires,project,scopes) VALUES(?,?,?,?,?)",
        params![digest(&token), id, now() + ttl, p, v["scopes"].to_string()],
    )?;
    Ok(json!({"agent_id":id,"token":token}))
}
