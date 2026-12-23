//! Durable reconciliation. Never hold a SQLite transaction or the request
//! writer across git, parsing exports or reading package bytes.
use super::*;
use potask_connectors::{Binding, Fault, Page, bindings};

fn register(db: &Connection, sources: &[Binding], startup: bool) -> Result<()> {
    db.execute("UPDATE connections SET active=0 WHERE active", [])?;
    for b in sources {
        let c = &b.source;
        db.execute(
            "INSERT INTO connections(project,instance,kind,roles,identity,due,permalink)
            SELECT ?1,?2,?3,?4,?5,?6,?7 WHERE EXISTS(SELECT 1 FROM projects WHERE id=?1)
            ON CONFLICT(project,instance) DO UPDATE SET active=1,roles=excluded.roles,permalink=excluded.permalink
            WHERE identity=excluded.identity",
            params![
                b.project_id,
                c.instance,
                c.kind,
                json!(c.roles).to_string(),
                b.identity,
                now(),
                c.permalink
            ],
        )?;
    }
    db.execute("UPDATE connections SET due=NULL,generation=generation+1,lease_until=0 WHERE NOT active AND due IS NOT NULL",[])?;
    db.execute("UPDATE connections SET due=?,status='queued',attempts=0 WHERE active AND lease_until<=? AND
        (? OR project IN (SELECT project FROM refresh_requests))",params![now(),now(),startup])?;
    db.execute("DELETE FROM refresh_requests", [])?;
    Ok(())
}

fn package_id(project: &str, instance: &str, external: &str) -> String {
    digest(&json!([project, instance, external]).to_string())
}

fn import(ctx: &Request, alias: &str, kind: &str, mut item: Value) -> Result<bool> {
    let (db, p) = (ctx.db, ctx.project);
    match kind {
        "git" | "lode" => {
            let source = item["source"].to_string();
            let id = digest(&json!([p, source]).to_string());
            db.execute(
                "INSERT OR IGNORE INTO changesets(id,project,instance,source) VALUES(?,?,?,?)",
                params![id, p, alias, source],
            )?;
            let role = if item["source"]["shelf_id"].is_string() {
                "review"
            } else {
                "mentioned"
            };
            db.execute("INSERT OR IGNORE INTO change_links(project,task,change_id,role)
              SELECT project,id,?,? FROM tasks WHERE project=? AND key IN (SELECT value FROM json_each(?))",
              params![id,role,p,item["keys"].to_string()])?;
        }
        "smelter" => {
            let id = package_id(p, alias, text(&item, "external_id")?);
            item["id"] = json!(id);
            if db.execute(
                "INSERT OR IGNORE INTO packages(id,project,instance,data) VALUES(?,?,?,?)",
                params![id, p, alias, item.to_string()],
            )? == 0
            {
                let prior: Option<String> = db
                    .query_row(
                        "SELECT data FROM packages WHERE project=? AND id=?",
                        params![p, id],
                        |r| r.get(0),
                    )
                    .optional()?;
                let Some(prior) = prior else { return Ok(false) };
                let mut saved: Value = serde_json::from_str(&prior)?;
                for v in [&mut saved, &mut item] {
                    v["channel_at_selection"] = Value::Null;
                }
                return Ok(saved == item);
            }
        }
        "shnir" => {
            item["source_fingerprint"] = json!(digest(&item.to_string()));
            if let Some(ext) = item["package_id"].as_str() {
                let Some(instance) = item["package_instance"].as_str() else {
                    return Ok(false);
                };
                let id = package_id(p, instance, ext);
                let sha: Option<String> = db
                    .query_row(
                        "SELECT json_extract(data,'$.package.sha256') FROM packages
                    WHERE project=? AND instance=? AND id=?",
                        params![p, instance, id],
                        |r| r.get(0),
                    )
                    .optional()?;
                if let Some(sha) = sha {
                    if item["package_sha256"] != sha {
                        return Ok(false);
                    }
                    item["package_id"] = json!(id);
                } else {
                    // Preserve unknown origin without relying on a channel or matching by filename.
                    item["unresolved"] = json!(ext);
                    item["package_id"] = Value::Null;
                }
            }
            return Ok(quality::ingest(ctx, &item)?["quarantined"] != true);
        }
        _ => return Ok(false),
    }
    Ok(true)
}

fn finish(ctx: &Request, b: &Binding, page: potask_connectors::Result<Page>) -> Result<()> {
    let (db, p, c) = (ctx.db, ctx.project, &b.source);
    let at = now();
    match page {
        Ok(mut page) => {
            for item in page.items {
                let fingerprint = digest(&item.to_string());
                if !import(ctx, &c.instance, &c.kind, item)? {
                    page.rejects.push(fingerprint)
                }
            }
            for fingerprint in &page.rejects {
                db.execute(
                    "INSERT OR IGNORE INTO source_quarantine VALUES(?,?,?,?)",
                    params![p, c.instance, fingerprint, timestamp()],
                )?;
            }
            let status = if page.more {
                "queued"
            } else if page.rejects.is_empty() {
                "online"
            } else {
                "quarantined"
            };
            db.execute("UPDATE connections SET status=?,cursor=?,last_sync=?,lease_until=0,attempts=0,due=?
                WHERE project=? AND instance=?",params![status,page.cursor,timestamp(),page.more.then_some(at),p,c.instance])?;
        }
        Err(fault) => {
            let retry = fault == Fault::Offline;
            db.execute("UPDATE connections SET lease_until=0,attempts=attempts+1,
                status=CASE WHEN ?1 AND attempts<4 THEN 'retry' ELSE 'unavailable' END,
                due=CASE WHEN ?1 AND attempts<4 THEN ?2+(2 << attempts) END WHERE project=?3 AND instance=?4",
                params![retry,at,p,c.instance])?;
        }
    }
    ctx.audit(None, json!({"reconciled":true}))
}

impl Store {
    fn sync_write<T>(
        &self,
        db: &mut Connection,
        f: impl FnOnce(&Connection) -> Result<T>,
    ) -> Result<T> {
        let _guard = self.writer.lock().map_err(|_| Error::internal())?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let value = f(&tx)?;
        tx.commit()?;
        Ok(value)
    }

    /// Claim one page. A crashed process leaves a bounded lease, and a stale
    /// completion cannot overwrite a newer checkpoint.
    pub fn reconcile(&self, startup: bool) -> Result<bool> {
        if backup::paused(&self.root)? {
            return Ok(false);
        }
        let mut db = connect(&self.root, false)?;
        if !startup
            && !db.query_row(
                "SELECT EXISTS(SELECT 1 FROM refresh_requests)
            OR EXISTS(SELECT 1 FROM connections c JOIN projects p ON p.id=c.project
            WHERE active AND NOT p.archived AND due<=?1 AND lease_until<=?1)",
                [now()],
                |r| r.get::<_, bool>(0),
            )?
        {
            return Ok(false);
        }
        let sources = bindings(&self.root).unwrap_or_else(|_| {
            eprintln!(
                "Не удалось прочитать профиль integrations.json. Доступ к источникам отключён."
            );
            Vec::new()
        });
        let lease=self.sync_write(&mut db,|db|{
            register(db,&sources,startup)?;
            let row=db.query_row("UPDATE connections SET generation=generation+1,lease_until=?1+60
                WHERE rowid=(SELECT c.rowid FROM connections c JOIN projects p ON p.id=c.project
                WHERE active AND NOT p.archived AND due<=?1 AND lease_until<=?1
                ORDER BY CASE kind WHEN 'git' THEN 0 WHEN 'lode' THEN 1 WHEN 'smelter' THEN 2 ELSE 3 END,due,c.rowid LIMIT 1)
                RETURNING project,instance,cursor,generation",[now()],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,i64>(3)?))).optional()?;
            Ok(row)
        })?;
        let Some((project, alias, cursor, generation)) = lease else {
            return Ok(false);
        };
        let b = sources
            .iter()
            .find(|b| b.project_id == project && b.source.instance == alias)
            .ok_or_else(Error::internal)?;
        let page = b.fetch(&cursor);
        self.sync_write(&mut db,|db|{
            let actor=db.query_row("SELECT u.id,u.username FROM members m JOIN users u ON u.id=m.user_id
                JOIN projects p ON m.project=p.id JOIN connections c ON c.project=p.id
                WHERE p.id=? AND NOT p.archived AND m.role='owner' AND c.instance=? AND c.active AND c.generation=?
                ORDER BY u.id LIMIT 1",params![project,alias,generation],|r|Ok(account::Actor{id:r.get(0)?,username:r.get(1)?,
                 owner:None,admin:false,role:"owner".into(),archived:false,home:None,scopes:Vec::new()})).optional()?;
            let Some(actor)=actor else{return Ok(false)};
            let ctx=Request{db,store:self,actor,project:&project,op:"connection.import",input:&json!({"request_id":uid()})};
            finish(&ctx,b,page)?;
            Ok(true)
        })
    }
}
