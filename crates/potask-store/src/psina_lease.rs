//! PSina reserves a task operation, POTaskUHA leases the local assignment.
//! The caller owns one IMMEDIATE transaction. A proposal and its receipt must
//! commit together, or a failed second step must undo assignment.submit.
use super::*;

fn lost() -> Error {
    Error::new("lease_lost", "Поручение или аренда перестали действовать.")
}

fn id<'a>(input: &'a Value, field: &str) -> Result<&'a str> {
    input[field]
        .as_str()
        .filter(|s| {
            !s.is_empty() && s.len() <= 255 && s.trim() == *s && !s.contains(char::is_control)
        })
        .ok_or_else(Error::forbidden)
}

fn fresh(input: &Value) -> Result<()> {
    let ms = input["expires_at_ms"].as_i64().ok_or_else(lost)?;
    if !(1..=5000).contains(&ms.saturating_sub(Utc::now().timestamp_millis())) {
        return Err(lost());
    }
    Ok(())
}

fn native(ctx: &Request, op: &str, mut input: Value) -> Result<Value> {
    if !ctx.actor.allows(op) {
        return Err(Error::forbidden());
    }
    input["request_id"] = ctx.input["request_id"].clone();
    delegation::execute(&Request {
        input: &input,
        op,
        actor: ctx.actor.clone(),
        ..*ctx
    })
}

struct Ticket<'a> {
    request: &'a str,
    decision: &'a str,
    grant: &'a str,
    generation: i64,
    task: &'a str,
    assignment: &'a str,
    binding: String,
}

struct Lease {
    generation: i64,
    until: String,
    revision: i64,
    evidence: String,
    proposal: Option<String>,
    fingerprint: Option<String>,
    active: bool,
}

impl Ticket<'_> {
    // Match both replay keys and the complete authorization, never just the
    // assignment ID. The same grant can have multiple independent uses.
    fn lookup(&self, ctx: &Request) -> Result<Option<Lease>> {
        let row = ctx
            .db
            .query_row(
                "SELECT l.request_id=?1 AND l.decision_id=?2 AND l.grant_id=?3 AND l.generation=?4
               AND g.binding=?5 AND l.assignment=?6 AND l.project=?7 AND l.task=?8 AND l.agent=?9,
             l.local_generation,l.lease_until,l.revision,l.evidence,l.proposal_id,l.fingerprint,
             g.generation=l.generation AND g.revoked=0 AND a.status='running'
               AND a.agent=l.agent AND a.generation=l.local_generation AND a.lease_until>?10
               AND a.deadline>?10
             FROM psina_leases l JOIN psina_lease_grants g ON l.grant_id=g.grant_id
             JOIN assignments a ON a.id=l.assignment WHERE l.request_id=?1 OR l.decision_id=?2",
                params![
                    self.request,
                    self.decision,
                    self.grant,
                    self.generation,
                    self.binding,
                    self.assignment,
                    ctx.project,
                    self.task,
                    ctx.actor.id,
                    now()
                ],
                |r| {
                    Ok((
                        r.get::<_, bool>(0)?,
                        Lease {
                            generation: r.get(1)?,
                            until: r.get(2)?,
                            revision: r.get(3)?,
                            evidence: r.get(4)?,
                            proposal: r.get(5)?,
                            fingerprint: r.get(6)?,
                            active: r.get(7)?,
                        },
                    ))
                },
            )
            .optional()?;
        match row {
            Some((true, lease)) => Ok(Some(lease)),
            Some((false, _)) => Err(lost()),
            None => Ok(None),
        }
    }

    fn claim(&self, ctx: &Request) -> Result<Lease> {
        // Advancing the grant fences the old worker before claiming a new
        // generation, even when both generations map to the same local agent.
        ctx.db.execute(
            "INSERT INTO psina_lease_grants(grant_id,binding,generation) VALUES(?,?,?)
             ON CONFLICT(grant_id) DO UPDATE SET generation=excluded.generation,revoked=0
             WHERE binding=excluded.binding AND generation<excluded.generation",
            params![self.grant, self.binding, self.generation],
        )?;
        let valid: bool = ctx.db.query_row(
            "SELECT binding=? AND generation=? AND revoked=0 FROM psina_lease_grants WHERE grant_id=?",
            params![self.binding,self.generation,self.grant],|r|r.get(0))?;
        if !valid {
            return Err(lost());
        }
        ctx.db.query_row(
            "SELECT 1 FROM assignments WHERE project=? AND task=? AND id=?",
            params![ctx.project, self.task, self.assignment],
            |_| Ok(()),
        )?;
        let facts = native(ctx, "task.context", json!({"task_id":self.task,"limit":1}))?;
        let job = native(
            ctx,
            "assignment.claim",
            json!({"assignment_id":self.assignment}),
        )?;
        ctx.db.execute(
            "INSERT INTO psina_leases(request_id,decision_id,grant_id,generation,project,task,
             assignment,agent,local_generation,lease_until,revision,evidence)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
            params![
                self.request,
                self.decision,
                self.grant,
                self.generation,
                ctx.project,
                self.task,
                self.assignment,
                ctx.actor.id,
                job["generation"].as_i64(),
                job["lease_until"].as_str(),
                facts["revision"].as_i64(),
                facts["facts"][0]["id"].as_str()
            ],
        )?;
        self.lookup(ctx)?.ok_or_else(lost)
    }

    fn submit(&self, ctx: &Request, lease: &Lease) -> Result<Value> {
        let v = ctx.input;
        let fingerprint = digest(
            &json!([
                v["lease_generation"],
                v["expected_revision"],
                v["evidence_id"],
                v["hypothesis"],
                v["body"]
            ])
            .to_string(),
        );
        if let Some(proposal) = &lease.proposal {
            if lease.fingerprint.as_ref() != Some(&fingerprint) {
                return Err(lost());
            }
            return Ok(self.receipt(lease, proposal));
        }
        if !lease.active
            || v["lease_generation"] != lease.generation
            || v["expected_revision"] != lease.revision
            || v["evidence_id"] != lease.evidence
        {
            return Err(lost());
        }
        native(
            ctx,
            "assignment.submit",
            json!({"assignment_id":self.assignment,
            "generation":lease.generation,"result":v["hypothesis"]}),
        )?;
        let proposal = native(
            ctx,
            "proposal.create",
            json!({"task_id":self.task,
            "assignment_id":self.assignment,"expected_revision":lease.revision,
            "evidence_ids":[lease.evidence],"hypothesis":v["hypothesis"],
            "action":{"kind":"comment.add","text":v["body"]}}),
        )?;
        let pid = id(&proposal, "id")?;
        // The native submit cleared lease_until. Use the original upper
        // bound as well, so context validation cannot outlive this lease.
        let deadline = chrono::DateTime::parse_from_rfc3339(&lease.until)
            .map_err(|_| lost())?
            .timestamp();
        if proposal["status"] != "pending"
            || now() >= deadline
            || ctx.db.execute(
                "UPDATE psina_leases SET proposal_id=?,fingerprint=?
             WHERE request_id=? AND proposal_id IS NULL",
                params![pid, fingerprint, self.request],
            )? != 1
        {
            return Err(lost());
        }
        Ok(self.receipt(lease, pid))
    }

    // Immutable receipt of creation. Never return the body, agent context or
    // a live view of a later human decision to a retrying worker.
    fn receipt(&self, lease: &Lease, proposal: &str) -> Value {
        json!({"proposal_id":proposal,"assignment_id":self.assignment,
            "lease_generation":lease.generation,"status":"pending"})
    }

    fn run(&self, ctx: &Request) -> Result<Value> {
        let lease = self.lookup(ctx)?;
        match ctx.op {
            "assignment.claim" => {
                let lease = match lease {
                    Some(l) => l,
                    None => self.claim(ctx)?,
                };
                if !lease.active && lease.proposal.is_none() {
                    return Err(lost());
                }
                Ok(
                    json!({"assignment_id":self.assignment,"lease_generation":lease.generation,
                    "lease_until":lease.until,"expected_revision":lease.revision,
                    "evidence_id":lease.evidence}),
                )
            }
            "assignment.revoke" => {
                // A cancellation can beat the original reservation in transit.
                // Record that boundary even if no local lease was created.
                ctx.db.query_row(
                    "SELECT 1 FROM assignments WHERE project=? AND task=? AND id=?",
                    params![ctx.project, self.task, self.assignment],
                    |_| Ok(()),
                )?;
                let changed = ctx.db.execute(
                    "INSERT INTO psina_lease_grants(grant_id,binding,generation,revoked)
                     VALUES(?,?,?,1) ON CONFLICT(grant_id) DO UPDATE
                     SET generation=excluded.generation,revoked=1
                     WHERE binding=excluded.binding AND (generation<excluded.generation OR
                           (generation=excluded.generation AND revoked=0))",
                    params![self.grant, self.binding, self.generation],
                )?;
                if changed == 0
                    && !ctx
                        .db
                        .prepare(
                            "SELECT 1 FROM psina_lease_grants WHERE grant_id=? AND binding=?
                     AND (generation>? OR (generation=? AND revoked=1))",
                        )?
                        .exists(params![
                            self.grant,
                            self.binding,
                            self.generation,
                            self.generation
                        ])?
                {
                    return Err(lost());
                }
                if changed != 0 {
                    ctx.audit(
                        Some(self.task),
                        json!({"assignment_id":self.assignment,
                        "grant_id":self.grant,"generation":self.generation}),
                    )?;
                }
                Ok(json!({"revoked":true}))
            }
            "task.propose" => self.submit(ctx, &lease.ok_or_else(lost)?),
            "proposal.receipt" => {
                let l = lease.ok_or_else(Error::missing)?;
                Ok(self.receipt(&l, l.proposal.as_deref().ok_or_else(Error::missing)?))
            }
            _ => Err(Error::forbidden()),
        }
    }
}

fn decide(ctx: &Request, task: &str) -> Result<Value> {
    if ctx.actor.owner.is_some()
        || [
            "agent",
            "executor_id",
            "grant_id",
            "generation",
            "lease_generation",
        ]
        .iter()
        .any(|k| ctx.input.get(k).is_some())
    {
        return Err(Error::forbidden());
    }
    let proposal = id(ctx.input, "proposal_id")?;
    ctx.db.query_row(
        "SELECT 1 FROM psina_leases WHERE project=? AND task=? AND proposal_id=?",
        params![ctx.project, task, proposal],
        |_| Ok(()),
    )?;
    let item = native(ctx, "proposal.decide", ctx.input.clone())?;
    Ok(json!({"proposal_id":proposal,"status":item["status"],"comment_id":item["comment_id"]}))
}

pub(super) fn execute(ctx: &Request, team: &str) -> Result<Value> {
    let v = ctx.input;
    fresh(v)?;
    let task = id(v, "task_id")?;
    let owner = ctx.actor.owner.as_deref().unwrap_or(&ctx.actor.id);
    if ctx.db.is_autocommit()
        || ctx.actor.archived
        || v["project_id"] != ctx.project
        || v["team_id"] != team
        || v["local_id"] != owner
    {
        return Err(Error::forbidden());
    }
    psina_scope::check_task(ctx, team, task)?;
    let installation = id(v, "installation")?;
    let subject = id(v, "subject")?;
    ctx.db.query_row(
        "SELECT 1 FROM psina_policy p JOIN psina_links l ON l.user_id=p.id
         WHERE p.id=? AND p.active=1 AND p.managed=1 AND l.installation=? AND l.subject=?",
        params![owner, installation, subject],
        |_| Ok(()),
    )?;
    let result = if ctx.op == "proposal.decide" {
        decide(ctx, task)?
    } else {
        if ctx.actor.owner.is_none()
            || v["agent"] != ctx.actor.id
            || ![
                "assignment.claim",
                "assignment.submit",
                "proposal.create",
                "task.context",
            ]
            .iter()
            .all(|op| ctx.actor.allows(op))
        {
            return Err(Error::forbidden());
        }
        let executor = id(v, "executor_id")?;
        Ticket {
            request: id(v, "request_id")?,
            decision: id(v, "decision_id")?,
            grant: id(v, "grant_id")?,
            generation: v["generation"]
                .as_i64()
                .filter(|n| *n > 0)
                .ok_or_else(lost)?,
            assignment: id(v, "assignment_id")?,
            task,
            binding: digest(
                &json!([
                    installation,
                    subject,
                    owner,
                    ctx.project,
                    team,
                    task,
                    ctx.actor.id,
                    executor
                ])
                .to_string(),
            ),
        }
        .run(ctx)?
    };
    fresh(v)?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Barrier;

    struct Fixture {
        store: Store,
        db: Connection,
        base: Value,
        _root: tempfile::TempDir,
    }

    impl Fixture {
        fn setup() -> Self {
            let root = tempfile::tempdir().unwrap();
            Store::init(root.path(), "test-only").unwrap();
            let store = Store::open(root.path()).unwrap();
            let db = connect(root.path(), false).unwrap();
            let (owner, agent, project, team, task, assignment) =
                (uid(), uid(), uid(), uid(), uid(), uid());
            db.execute(
                "INSERT INTO users(id,username,lookup,active) VALUES(?,'Alice','alice',1)",
                [&owner],
            )
            .unwrap();
            db.execute("INSERT INTO users(id,username,lookup,owner_id,active) VALUES(?,'Tool','agent:tool',?,1)",params![agent,owner]).unwrap();
            db.execute(
                "INSERT INTO projects(id,key,name) VALUES(?,'PT','Project')",
                [&project],
            )
            .unwrap();
            db.execute(
                "INSERT INTO teams(id,project,name) VALUES(?,?,'Art')",
                params![team, project],
            )
            .unwrap();
            db.execute(
                "INSERT INTO members(project,user_id,role,team_id) VALUES(?,?,'owner',?)",
                params![project, owner, team],
            )
            .unwrap();
            db.execute(
                "INSERT INTO sessions(digest,user_id,expires,project,scopes) VALUES(?,?,?,?,?)",
                params![
                    digest("disabled-local-token"),
                    agent,
                    now() + 3600,
                    project,
                    json!([
                        "task.context",
                        "assignment.claim",
                        "assignment.submit",
                        "proposal.create"
                    ])
                    .to_string()
                ],
            )
            .unwrap();
            db.execute(
                "INSERT INTO tasks(id,project,key,number,kind,status,revision,archived,fields)
                VALUES(?,?,'PT-1',1,'task','open',7,0,?)",
                params![
                    task,
                    project,
                    json!({"team_id":team,"title":"Review"}).to_string()
                ],
            )
            .unwrap();
            db.execute("INSERT INTO assignments(id,project,task,created_by,goal,designated,created_at,deadline,status)
                VALUES(?,?,?,?,'Review',?,?,?,'queued')",params![assignment,project,task,owner,agent,timestamp(),now()+1800]).unwrap();
            db.execute(
                "UPDATE psina_state SET installation='test',mode='managed'",
                [],
            )
            .unwrap();
            db.execute(
                "INSERT INTO psina_links(user_id,installation,subject) VALUES(?,'test','subject')",
                [&owner],
            )
            .unwrap();
            let base = json!({"installation":"test","subject":"subject","agent":agent,"local_id":owner,
                "project_id":project,"task_id":task,"team_id":team,"assignment_id":assignment,
                "request_id":uid(),"decision_id":uid(),"grant_id":uid(),"generation":4,"executor_id":uid()});
            Self {
                store,
                db,
                base,
                _root: root,
            }
        }

        fn call(&self, op: &str, input: &Value) -> Result<Value> {
            let mut input = input.clone();
            input["expires_at_ms"] = json!(Utc::now().timestamp_millis() + 4900);
            self.store.psina(op, input)
        }

        fn proposal(&self, ticket: &Value) -> Value {
            let lease = self.call("assignment.claim", ticket).unwrap();
            assert_eq!(lease, self.call("assignment.claim", ticket).unwrap());
            let mut result = ticket.clone();
            for key in ["lease_generation", "expected_revision", "evidence_id"] {
                result[key] = lease[key].clone();
            }
            result["hypothesis"] = json!("Review required");
            result["body"] = json!("Please check");
            result
        }
    }

    #[test]
    fn psina_lease_late_and_replaced_workers_never_publish() {
        let f = Fixture::setup();
        let initial = f.proposal(&f.base);
        assert!(f.store.call("assignment.submit","disabled-local-token",json!({
            "project_id":f.base["project_id"],"assignment_id":f.base["assignment_id"],
            "generation":initial["lease_generation"],"result":"local","idempotency_key":uid()
        })).is_err());
        let mut next = f.base.clone();
        next["request_id"] = json!(uid());
        next["decision_id"] = json!(uid());
        next["generation"] = json!(5);
        let replacement = f.proposal(&next);
        assert_ne!(replacement["lease_generation"], initial["lease_generation"]);
        assert!(f.call("task.propose", &initial).is_err());
        f.call("assignment.revoke", &f.base).unwrap();
        assert_eq!(
            f.call("assignment.claim", &next).unwrap()["lease_generation"],
            replacement["lease_generation"]
        );
        f.call("assignment.revoke", &next).unwrap();
        assert!(f.call("task.propose", &replacement).is_err());
        assert!(f.call("assignment.claim", &next).is_err());
        next["request_id"] = json!(uid());
        next["decision_id"] = json!(uid());
        assert!(f.call("assignment.claim", &next).is_err());
        next["generation"] = json!(6);
        let expired = f.proposal(&next);
        f.db.execute("UPDATE assignments SET lease_until=?", [now()])
            .unwrap();
        assert!(f.call("task.propose", &expired).is_err());
        assert!(f.call("proposal.receipt", &expired).is_err());
        assert_eq!(
            f.db.query_row("SELECT count(*) FROM proposals", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    #[test]
    fn psina_lease_replay_rolls_back_partial_submission_and_only_a_human_decides() {
        let f = Fixture::setup();
        let proposal = f.proposal(&f.base);
        for (key, bad) in [
            ("body", json!("")),
            ("expected_revision", json!(6)),
            ("evidence_id", json!("different")),
            ("lease_generation", json!(999)),
            ("generation", json!(7)),
            ("decision_id", json!(uid())),
            ("request_id", json!(uid())),
            ("executor_id", json!(uid())),
            ("task_id", json!(uid())),
            ("team_id", json!(uid())),
        ] {
            let mut changed = proposal.clone();
            changed[key] = bad;
            assert!(f.call("task.propose", &changed).is_err());
        }
        let mut stale = proposal.clone();
        stale["expires_at_ms"] = json!(Utc::now().timestamp_millis() - 1);
        assert!(f.store.psina("task.propose", stale).is_err());
        assert_eq!(
            f.db.query_row("SELECT status FROM assignments", [], |r| r
                .get::<_, String>(0))
                .unwrap(),
            "running"
        );
        let barrier = Arc::new(Barrier::new(2));
        let workers = (0..2)
            .map(|_| {
                let store = f.store.clone();
                let barrier = barrier.clone();
                let mut input = proposal.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    input["expires_at_ms"] = json!(Utc::now().timestamp_millis() + 4900);
                    store.psina("task.propose", input).unwrap()
                })
            })
            .collect::<Vec<_>>();
        let mut replies = workers.into_iter().map(|t| t.join().unwrap());
        let result = replies.next().unwrap();
        assert_eq!(result, replies.next().unwrap());
        assert_eq!(result, f.call("proposal.receipt", &f.base).unwrap());
        assert_eq!(result["status"], "pending");
        assert!(result.get("body").is_none());
        let mut changed = proposal.clone();
        changed["body"] = json!("Different");
        assert!(f.call("task.propose", &changed).is_err());
        let mut decision = f.base.clone();
        decision["proposal_id"] = result["proposal_id"].clone();
        decision["decision"] = json!("accept");
        assert!(f.call("proposal.decide", &decision).is_err());
        f.db.execute("UPDATE members SET role='viewer'", [])
            .unwrap();
        f.db.execute("UPDATE members SET role='owner'", []).unwrap();
        assert!(f.call("proposal.decide", &decision).is_err());
        decision.as_object_mut().unwrap().remove("agent");
        assert!(f.call("proposal.decide", &decision).is_err());
        for field in [
            "executor_id",
            "grant_id",
            "generation",
            "decision_id",
            "assignment_id",
        ] {
            decision.as_object_mut().unwrap().remove(field);
        }
        let accepted = f.call("proposal.decide", &decision).unwrap();
        assert_eq!(accepted["status"], "accepted");
        assert_eq!(accepted, f.call("proposal.decide", &decision).unwrap());
        assert_eq!(
            f.db.query_row("SELECT count(*) FROM proposals", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            f.db.query_row(
                "SELECT count(*) FROM comments WHERE author=?",
                [f.base["local_id"].as_str().unwrap()],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
    }

    #[test]
    fn psina_lease_revoke_before_delivery_fences_delayed_reservation() {
        let f = Fixture::setup();
        f.call("assignment.revoke", &f.base).unwrap();
        f.call("assignment.revoke", &f.base).unwrap();
        assert!(f.call("assignment.claim", &f.base).is_err());
        assert_eq!(
            f.db.query_row("SELECT generation FROM assignments", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    #[test]
    fn psina_lease_lost_access_never_resurrects() {
        for sql in [
            "UPDATE sessions SET digest='rotated'",
            "UPDATE members SET role='viewer'; UPDATE members SET role='owner'",
            "DELETE FROM sessions",
        ] {
            let f = Fixture::setup();
            let proposal = f.proposal(&f.base);
            f.db.execute_batch(sql).unwrap();
            assert!(f.call("task.propose", &proposal).is_err());
            assert_eq!(
                f.db.query_row("SELECT status FROM assignments", [], |r| r
                    .get::<_, String>(0))
                    .unwrap(),
                "queued"
            );
        }
    }
}
