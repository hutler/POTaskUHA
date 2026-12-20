use super::*;

const RETAIN: i64 = 512;

pub(super) fn record(ctx: &Request, task: Option<&str>, details: &Value) -> Result<()> {
    // Personal inbox state and private filters must not signal other users.
    if ctx.project.is_empty()
        || ctx.op == "inbox.read"
        || (ctx.op.starts_with("filter.")
            && details["shared"] != true
            && details["was_shared"] != true)
    {
        return Ok(());
    }
    let db = ctx.db;
    let event = db.last_insert_rowid();
    let seq: i64 = db.query_row(
        "INSERT INTO project_events(project,sequence,kind,task)
         SELECT ?1,coalesce(max(sequence),0)+1,?2,?3 FROM project_events WHERE project=?1 RETURNING sequence",
        params![ctx.project,ctx.op,task], |r|r.get(0))?;
    if seq > RETAIN {
        db.execute(
            "DELETE FROM project_events WHERE project=? AND sequence<=?",
            params![ctx.project, seq - RETAIN],
        )?;
    }
    let deliver = |recipient: &Value, kind: &str| -> Result<()> {
        if let Some(user) = recipient.as_str().filter(|s| *s != ctx.actor.id) {
            db.execute(
                "INSERT INTO notifications(id,project,recipient,event,kind)
                SELECT ?,project,user_id,?,? FROM members WHERE project=? AND user_id=?",
                params![uid(), event, kind, ctx.project, user],
            )?;
        }
        Ok(())
    };
    match ctx.op {
        "task.create" => deliver(&details["after"]["assignee_id"], "assigned")?,
        "task.update" => {
            let change = &details["changes"]["assignee_id"];
            if change["before"] != change["after"] {
                deliver(&change["after"], "assigned")?;
            }
        }
        "comment.add" | "comment.update" => {
            for mention in details["after"]["mentions"]
                .as_array()
                .into_iter()
                .flatten()
            {
                if !details["before"]["mentions"]
                    .as_array()
                    .is_some_and(|a| a.contains(mention))
                {
                    deliver(&mention["user_id"], "mentioned")?;
                }
            }
        }
        _ => {}
    }
    Ok(())
}

pub(super) fn execute(ctx: &Request) -> Result<Value> {
    let (db, p, user) = (ctx.db, ctx.project, &ctx.actor.id);
    match ctx.op {
        "event.read" => {
            let last: i64 = db.query_row(
                "SELECT coalesce(max(sequence),0) FROM project_events WHERE project=?",
                [p],
                |r| r.get(0),
            )?;
            let since = ctx.input["since"].as_i64().unwrap_or(last);
            let expired = since < 0 || since > last || since < last - RETAIN;
            let items = if expired || since == last {
                Vec::new()
            } else {
                db.prepare("SELECT sequence,kind,task FROM project_events WHERE project=? AND sequence>? ORDER BY sequence")?
                    .query_map(params![p,since], |r|Ok(json!({"sequence":r.get::<_,i64>(0)?,"kind":r.get::<_,String>(1)?,"task_id":r.get::<_,Option<String>>(2)?})))?
                    .collect::<rusqlite::Result<Vec<_>>>()?
            };
            Ok(json!({"sequence":last,"items":items,"resync_required":expired}))
        }
        "inbox.list" => {
            // An agent's inbox is a projection of its own pending invitations.
            // Neither the owner's personal inbox nor open queue entries are visible here.
            let sql = if ctx.actor.owner.is_some() {
                "SELECT a.id,t.id,t.key,json_extract(t.fields,'$.title'),'assigned',u.username,a.created_at,0
                 FROM assignments a JOIN users u ON u.id=a.created_by
                 JOIN tasks t ON t.project=a.project AND t.id=a.task
                 WHERE a.project=? AND a.designated=? AND a.deadline>unixepoch()
                   AND (a.status='queued' OR (a.status='running' AND a.lease_until<=unixepoch()))
                   AND t.archived=0 ORDER BY a.created_at DESC,a.id"
            } else {
                "SELECT n.id,t.id,t.key,json_extract(t.fields,'$.title'),n.kind,u.username,a.created_at,n.seen
                 FROM notifications n JOIN audit a ON a.seq=n.event AND a.project=n.project
                 JOIN users u ON u.id=a.actor JOIN tasks t ON t.project=n.project AND t.id=a.task
                 WHERE n.project=? AND n.recipient=? ORDER BY n.event DESC"
            };
            let items = db.prepare(sql)?.query_map(params![p,user], |r| Ok(json!({
                    "id":r.get::<_,String>(0)?, "task_id":r.get::<_,String>(1)?, "key":r.get::<_,String>(2)?,
                    "title":r.get::<_,String>(3)?, "kind":r.get::<_,String>(4)?, "username":r.get::<_,String>(5)?,
                    "created_at":r.get::<_,String>(6)?, "read":r.get::<_,bool>(7)?
                })))?.collect::<rusqlite::Result<Vec<_>>>()?;
            let unread = items.iter().filter(|v| v["read"] == false).count();
            Ok(json!({"items":items,"unread":unread}))
        }
        "inbox.read" => {
            let id = text(ctx.input, "notification_id")?;
            if db.execute(
                "UPDATE notifications SET seen=1 WHERE project=? AND recipient=? AND id=?",
                params![p, user, id],
            )? == 0
            {
                return Err(Error::missing());
            }
            ctx.audit(None, json!({"notification_id":id}))?;
            Ok(json!({"ok":true}))
        }
        _ => Err(Error::missing()),
    }
}
