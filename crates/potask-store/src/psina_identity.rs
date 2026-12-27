//! Trusted adapter only. Every operation shares the store transaction with
//! local authentication, invitation redemption and project membership changes.
use super::*;
use std::collections::BTreeSet;

fn field<'a>(input: &'a Value, key: &str) -> Result<&'a str> {
    input[key]
        .as_str()
        .filter(|s| (1..=255).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_graphic()))
        .ok_or_else(Error::auth)
}

fn installation<'a>(db: &Connection, input: &'a Value) -> Result<&'a str> {
    if db.is_autocommit() {
        return Err(Error::internal());
    }
    let id = field(input, "installation")?;
    if !db
        .prepare(
            "SELECT 1 FROM psina_state WHERE id=1 AND (installation IS NULL OR installation=?)",
        )?
        .exists([id])?
    {
        return Err(Error::forbidden());
    }
    Ok(id)
}

/// Current human only. Project role and team must be checked separately.
pub(super) fn actor(db: &Connection, input: &Value) -> Result<String> {
    let site = installation(db, input)?;
    let id = field(input, "local_id")?;
    let sub = field(input, "subject")?;
    db.query_row(
        "SELECT p.id FROM psina_policy p JOIN psina_links l ON l.user_id=p.id
         WHERE l.installation=? AND l.subject=? AND p.id=? AND p.active=1 AND p.managed=1",
        params![site, sub, id],
        |r| r.get(0),
    )
    .optional()?
    .ok_or_else(Error::auth)
}

// A code for first-time local administration or backup recovery never
// authorizes linking. Only the current invitation for an actual member does.
fn identify(db: &Connection, token: &str) -> Result<(String, bool)> {
    let hash = digest(token);
    let at = now();
    let mut query = db.prepare(
        "SELECT p.id,0 FROM psina_logins f JOIN sessions s ON s.digest=f.digest
         JOIN psina_policy p ON p.id=s.user_id
         WHERE f.digest=?1 AND f.issued<=?2 AND f.issued>?2-300 AND s.expires>?2
           AND s.project IS NULL AND p.active=1 AND p.local_login=1 AND p.managed=0
         UNION ALL
         SELECT i.user_id,1 FROM invitations i JOIN psina_policy p ON p.id=i.user_id
         JOIN members m ON m.project=i.project AND m.user_id=i.user_id
         JOIN projects project ON project.id=m.project
         WHERE i.digest=?1 AND i.expires>?2 AND p.active=0 AND p.local_login=0
           AND p.linked=0 AND project.archived=0",
    )?;
    let mut rows = query.query(params![hash, at])?;
    let row = rows.next()?.ok_or_else(Error::auth)?;
    let proof = (row.get(0)?, row.get(1)?);
    if rows.next()?.is_some() {
        return Err(Error::auth());
    }
    Ok(proof)
}

fn link(db: &Connection, site: &str, input: &Value) -> Result<Value> {
    let id = field(input, "local_id")?;
    let subject = field(input, "subject")?;
    let token = field(input, "token")?;
    let (proven, invitation) = identify(db, token)?;
    if proven != id {
        return Err(Error::auth());
    }
    db.execute(
        "UPDATE psina_state SET installation=? WHERE id=1 AND installation IS NULL",
        [site],
    )?;
    let inserted = db.execute(
        "INSERT INTO psina_links(user_id,installation,subject) VALUES (?,?,?)
         ON CONFLICT(user_id) DO NOTHING",
        params![id, site, subject],
    )?;
    if inserted == 0
        && !db
            .prepare("SELECT 1 FROM psina_links WHERE user_id=? AND installation=? AND subject=?")?
            .exists(params![id, site, subject])?
    {
        return Err(Error::forbidden());
    }
    if invitation {
        if db.execute(
            "DELETE FROM invitations WHERE user_id=? AND digest=? AND expires>?",
            params![id, digest(token), now()],
        )? != 1
        {
            return Err(Error::auth());
        }
        db.execute("UPDATE users SET active=1 WHERE id=?", [id])?;
    }
    Ok(json!({"ok":true,"local_id":id,"subject":subject}))
}

fn mode(db: &Connection, input: &Value) -> Result<Value> {
    let mode = field(input, "mode")?;
    let users = match input.get("pilot") {
        None => &[][..],
        Some(Value::Array(items)) => items.as_slice(),
        _ => return Err(Error::forbidden()),
    };
    if !matches!(mode, "managed" | "standalone" | "pilot") || (mode == "pilot") == users.is_empty()
    {
        return Err(Error::forbidden());
    }
    let mut pilot = BTreeSet::new();
    for item in users {
        let id = item.as_str().ok_or_else(Error::forbidden)?;
        if !pilot.insert(id.to_owned())
            || !db
                .prepare("SELECT 1 FROM psina_policy WHERE id=? AND active=1 AND linked=1")?
                .exists([id])?
        {
            return Err(Error::forbidden());
        }
    }
    let old: String = db.query_row("SELECT mode FROM psina_state WHERE id=1", [], |r| r.get(0))?;
    let previous = db
        .prepare("SELECT user_id FROM psina_pilot")?
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<BTreeSet<_>>>()?;
    let result = json!({"ok":true,"mode":mode});
    if mode == old && previous == pilot {
        return Ok(result);
    }
    if mode != "standalone"
        && !db
            .prepare("SELECT 1 FROM psina_policy WHERE active=1 AND linked=1")?
            .exists([])?
    {
        return Err(Error::forbidden());
    }
    db.execute("UPDATE psina_state SET mode=? WHERE id=1", [mode])?;
    db.execute("DELETE FROM psina_pilot", [])?;
    for id in &pilot {
        db.execute("INSERT INTO psina_pilot(user_id) VALUES(?)", [id])?;
    }
    if db
        .prepare(
            "SELECT 1 FROM projects p WHERE NOT EXISTS(
             SELECT 1 FROM psina_owners o WHERE o.project=p.id AND o.available)
          OR NOT EXISTS(SELECT 1 FROM psina_owners o WHERE o.project=p.id AND o.local_login)",
        )?
        .exists([])?
    {
        return Err(Error::new(
            "last_owner",
            "В проекте должен остаться доступный владелец.",
        ));
    }
    // Agent sessions also encode scopes, project and deadline. Rotate the
    // unexported digest instead of dropping those local constraints. Rotation
    // releases a running lease, including when leaving managed mode.
    let rotate = |user: Option<&str>| -> Result<()> {
        db.execute(
            "DELETE FROM sessions WHERE user_id IN (SELECT id FROM users
             WHERE owner_id IS NULL AND (?1 IS NULL OR id=?1))",
            [user],
        )?;
        db.execute(
            "UPDATE sessions SET digest=lower(hex(randomblob(32)))
             WHERE user_id IN (SELECT id FROM users WHERE owner_id IS NOT NULL
              AND (?1 IS NULL OR owner_id=?1))",
            [user],
        )?;
        Ok(())
    };
    if old == "managed" || mode == "managed" {
        rotate(None)?;
    } else {
        for id in previous.symmetric_difference(&pilot) {
            rotate(Some(id))?;
        }
    }
    Ok(result)
}

pub(super) fn execute(db: &Connection, op: &str, input: &Value) -> Result<Value> {
    let site = installation(db, input)?;
    match op {
        "identify" => {
            let (id, _) = identify(db, field(input, "token")?)?;
            Ok(json!({"local_id":id}))
        }
        "link" => link(db, site, input),
        "mode" => mode(db, input),
        _ => Err(Error::forbidden()),
    }
}

#[cfg(test)]
mod tests;
