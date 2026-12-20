//! Activation and delivery share the transaction boundary with task changes.
//! External processes poll with a token bound to one activation generation.
use super::*;
mod deliveries;
mod rule;
pub(super) use deliveries::{authorize_replay, linked};

fn installation(ctx: &Request, id: &str) -> Result<Value> {
    let mut item = ctx.db.query_row(
        "SELECT x.revision,x.enabled,p.package,x.current_hash,prev.version,
          coalesce(json_extract(prev.package,'$.manifest.requires'),'[]')
         FROM extensions x JOIN extension_packages p ON p.extension=x.id AND p.hash=x.current_hash
         LEFT JOIN extension_packages prev ON prev.extension=x.id AND prev.hash=x.previous_hash
         WHERE x.project=? AND x.id=?",
        params![ctx.project, id],
        |r| {
            let previous: Option<String> = r.get(4)?;
            let previous_requires: String = r.get(5)?;
            Ok(
                json!({"id":id,"revision":r.get::<_,i64>(0)?,"enabled":r.get::<_,bool>(1)?,
                 "package":r.get::<_,String>(2)?,"sha256":r.get::<_,String>(3)?,
                 "previous_requires":previous_requires,"previous_version":previous,"can_rollback":previous.is_some()}),
            )
        },
    )?;
    item["previous_requires"] = serde_json::from_str(text(&item, "previous_requires")?)?;
    let package: Value = serde_json::from_str(text(&item, "package")?)?;
    item.as_object_mut().unwrap().remove("package");
    item["manifest"] = package["manifest"].clone();
    item["template"] = package["template"].clone();
    let history = ctx
        .db
        .prepare(
            "SELECT action,version,at,u.username FROM extension_history h
        JOIN users u ON h.actor=u.id WHERE extension=? ORDER BY seq DESC",
        )?
        .query_map([id], |r| {
            Ok(
                json!({"action":r.get::<_,String>(0)?,"version":r.get::<_,String>(1)?,
            "at":r.get::<_,String>(2)?,"actor":r.get::<_,String>(3)?}),
            )
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let agents = ctx
        .db
        .prepare(
            "SELECT k.agent,s.expires FROM adapter_keys k JOIN sessions s ON s.user_id=k.agent
        WHERE k.extension=? AND s.expires>? ORDER BY s.expires",
        )?
        .query_map(params![id, now()], |r| {
            Ok(json!({"agent_id":r.get::<_,String>(0)?,"expires":r.get::<_,i64>(1)?}))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    item["history"] = json!(history);
    item["agents"] = json!(agents);
    Ok(item)
}
fn installed(ctx: &Request) -> Result<Value> {
    let ids = ctx
        .db
        .prepare("SELECT id FROM extensions WHERE project=? ORDER BY name")?
        .query_map([ctx.project], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let items = ids
        .iter()
        .map(|id| installation(ctx, id))
        .collect::<Result<Vec<_>>>()?;
    Ok(json!({"items":items}))
}
fn diff(a: &Value, b: &Value) -> Vec<Value> {
    a.as_array()
        .into_iter()
        .flatten()
        .filter(|v| !b.as_array().is_some_and(|s| s.contains(v)))
        .cloned()
        .collect()
}
fn confirm_permissions(required: &Value, grants: &Value) -> Result<()> {
    if grants.as_array().map(Vec::len) != required.as_array().map(Vec::len)
        || !diff(required, grants).is_empty()
    {
        return Err(Error::new(
            "permission_denied",
            "Подтвердите полный список разрешений из плана.",
        ));
    }
    Ok(())
}
fn changed() -> Error {
    Error::new(
        "extension_changed",
        "Пакет или установка изменились. Проверьте новый план.",
    )
}
fn revoke(ctx: &Request, id: &str) -> Result<()> {
    ctx.db.execute(
        "DELETE FROM sessions WHERE user_id IN (SELECT agent FROM adapter_keys WHERE extension=?)",
        [id],
    )?;
    Ok(())
}
fn record(ctx: &Request, id: &str, action: &str) -> Result<Value> {
    // All activation paths, including rollback of a disabled installation,
    // share this limit. An error rolls back the activation and token changes.
    let count: i64 = ctx.db.query_row(
        "SELECT count(*) FROM extensions WHERE project=? AND enabled",
        [ctx.project],
        |r| r.get(0),
    )?;
    if action != "disable" && count > 32 {
        return Err(Error::new(
            "budget_exceeded",
            "Одновременно разрешено до 32 активных расширений.",
        ));
    }
    ctx.db.execute(
        "INSERT INTO extension_history(extension,action,version,actor,at)
        SELECT x.id,?,p.version,?,? FROM extensions x JOIN extension_packages p ON p.extension=x.id
        AND p.hash=x.current_hash WHERE x.project=? AND x.id=?",
        params![action, ctx.actor.id, timestamp(), ctx.project, id],
    )?;
    let item = installation(ctx, id)?;
    ctx.audit(None,json!({"extension_id":id,"action":action,"sha256":item["sha256"],"revision":item["revision"]}))?;
    Ok(item)
}
fn install(ctx: &Request) -> Result<Value> {
    let (db, p, v) = (ctx.db, ctx.project, ctx.input);
    // Exact bytes are hashed, including whitespace and line endings.
    let raw = v["package_json"]
        .as_str()
        .ok_or_else(|| Error::invalid("Укажите пакет."))?;
    let (package, results) = rule::validate(raw)?;
    let hash = digest(raw);
    let manifest = &package["manifest"];
    let name = text(manifest, "id")?;
    let version = text(manifest, "version")?;
    let current = db
        .query_row(
            "SELECT id,revision FROM extensions WHERE project=? AND name=?",
            params![p, name],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
        )
        .optional()?;
    let (id, generation) = current.unwrap_or_else(|| (uid(), 0));
    let old = if generation == 0 {
        Value::Null
    } else {
        installation(ctx, &id)?
    };
    let prior = &old["manifest"];
    let grants = &manifest["requires"];
    if db.query_row("SELECT EXISTS(SELECT 1 FROM extension_packages WHERE project=? AND extension=? AND version=? AND hash<>?)",
            params![p,id,version,hash],|r|r.get::<_,bool>(0))?{
        return Err(changed())
    }
    if ctx.op == "extension.plan" {
        let plan = uid();
        db.execute("DELETE FROM extension_plans WHERE expires<=?", [now()])?;
        db.execute(
            "INSERT INTO extension_plans VALUES(?,?,?,?,?,?)",
            params![plan, p, ctx.actor.id, hash, generation, now() + 3600],
        )?;
        return Ok(
            json!({"plan_id":plan,"sha256":hash,"manifest":manifest,"current_version":prior["version"],
            "template":package["template"],"added":diff(grants,&prior["requires"]),"removed":diff(&prior["requires"],grants),
            "results":results}),
        );
    }
    if v["sha256"]!=hash||db.execute("DELETE FROM extension_plans WHERE id=? AND project=? AND actor=? AND hash=? AND generation=? AND expires>?",
        params![text(v,"plan_id")?,p,ctx.actor.id,hash,generation,now()])?!=1{return Err(changed())}
    confirm_permissions(grants, &v["grants"])?;
    if generation == 0 {
        db.execute(
            "INSERT INTO extensions VALUES(?,?,?,?,NULL,1,1)",
            params![id, p, name, hash],
        )?;
    } else {
        revoke(ctx, &id)?;
        db.execute("UPDATE extensions SET previous_hash=CASE WHEN current_hash<>?1 THEN current_hash ELSE previous_hash END,
            current_hash=?1,enabled=1,revision=revision+1 WHERE id=?2",params![hash,id])?;
    }
    db.execute(
        "INSERT INTO extension_packages VALUES(?,?,?,?,?) ON CONFLICT(extension,hash) DO NOTHING",
        params![p, id, hash, version, raw],
    )?;
    record(ctx, &id, "apply")
}
fn manage(ctx: &Request) -> Result<Value> {
    let (v, db) = (ctx.input, ctx.db);
    let id = text(v, "extension_id")?;
    let item = installation(ctx, id)?;
    let generation = item["revision"].as_i64().ok_or_else(Error::internal)?;
    revision(v, generation)?;
    if ctx.op == "extension.token" {
        if item["enabled"] != true || item["manifest"]["mode"] != "external" {
            return Err(changed());
        }
        let ttl = v
            .get("ttl_seconds")
            .map_or(Some(86400), Value::as_i64)
            .filter(|n| (1..=2592000).contains(n))
            .ok_or_else(|| Error::invalid("Срок токена от секунды до 30 дней."))?;
        let (agent, token) = (uid(), account::secret());
        db.execute(
            "INSERT INTO users(id,username,lookup,owner_id) VALUES(?,?,?,?)",
            params![
                agent,
                text(&item["manifest"], "id")?,
                format!("agent:{agent}"),
                ctx.actor.id
            ],
        )?;
        db.execute(
            "INSERT INTO adapter_keys VALUES(?,?,?)",
            params![agent, id, generation],
        )?;
        db.execute(
            "INSERT INTO sessions VALUES(?,?,?,?,?)",
            params![
                digest(&token),
                agent,
                now() + ttl,
                ctx.project,
                json!(["delivery.list", "delivery.propose"]).to_string()
            ],
        )?;
        ctx.audit(None, json!({"extension_id":id,"agent_id":agent}))?;
        return Ok(json!({"agent_id":agent,"token":token}));
    }
    revoke(ctx, id)?;
    if ctx.op == "extension.disable" {
        if item["enabled"] != true {
            return Err(changed());
        }
        db.execute(
            "UPDATE extensions SET enabled=0,revision=revision+1 WHERE id=?",
            [id],
        )?;
        record(ctx, id, "disable")
    } else {
        let raw: String = db
            .query_row(
                "SELECT p.package FROM extensions x JOIN extension_packages p ON
            x.id=p.extension AND p.hash=x.previous_hash WHERE x.id=?",
                [id],
                |r| r.get(0),
            )
            .optional()?
            .ok_or_else(changed)?;
        rule::validate(&raw)?;
        if !diff(&item["previous_requires"], &item["manifest"]["requires"]).is_empty() {
            confirm_permissions(&item["previous_requires"], &v["grants"])?;
        }
        db.execute("UPDATE extensions SET current_hash=previous_hash,previous_hash=NULL,enabled=1,revision=revision+1 WHERE id=?",[id])?;
        record(ctx, id, "rollback")
    }
}
pub(super) fn execute(ctx: &Request) -> Result<Value> {
    match ctx.op {
        "extension.list" => installed(ctx),
        "extension.plan" | "extension.apply" => install(ctx),
        "extension.token" | "extension.disable" | "extension.rollback" => manage(ctx),
        "delivery.list" => deliveries::delivery_page(ctx),
        "delivery.propose" => deliveries::propose(ctx),
        "suggestion.list" => deliveries::suggestions(ctx),
        "suggestion.decide" => deliveries::decide(ctx),
        _ => Err(Error::missing()),
    }
}
