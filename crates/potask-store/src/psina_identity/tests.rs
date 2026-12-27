use super::*;

struct Site {
    store: Store,
    project: Value,
    admin: Value,
    dir: tempfile::TempDir,
}

fn activate(store: &Store, code: &str) -> Result<Value> {
    store.call(
        "auth.activate",
        "",
        json!({
            "username":"lead","password":"testing-password","code":code
        }),
    )
}

impl Site {
    fn new() -> Result<Self> {
        let dir = tempfile::tempdir()?;
        Store::init(dir.path(), "first")?;
        let store = Store::open(dir.path())?;
        assert!(
            store
                .psina("identify", json!({"installation":"site","token":"first"}))
                .is_err()
        );
        let admin = activate(&store, "first")?;
        let project = store.call(
            "project.create",
            admin["token"].as_str().unwrap(),
            json!({
                "idempotency_key":uid(),"name":"Tide","key":"TIDE"
            }),
        )?["id"]
            .clone();
        Ok(Self {
            store,
            project,
            admin,
            dir,
        })
    }

    fn write(&self, op: &str, mut input: Value) -> Result<Value> {
        input["idempotency_key"] = json!(uid());
        input["project_id"] = self.project.clone();
        self.store
            .call(op, self.admin["token"].as_str().unwrap(), input)
    }
    fn invoke(&self, op: &str, mut input: Value) -> Result<Value> {
        input["installation"] = json!("site");
        self.store.psina(op, input)
    }
    fn link(&self, account: &Value, subject: &str) -> Result<Value> {
        let token = account.get("token").unwrap_or(&account["code"]);
        let id = self.invoke("identify", json!({"token":token}))?["local_id"].clone();
        assert_eq!(id, account["user_id"]);
        self.invoke(
            "link",
            json!({"local_id":id,"subject":subject,"token":token}),
        )
    }
    fn local_login(&self) -> Result<Value> {
        self.store.call(
            "auth.login",
            "",
            json!({"username":"lead","password":"testing-password"}),
        )
    }
}

#[test]
fn invitation_is_single_use_and_cleanup_preserves_a_passwordless_human() -> Result<()> {
    let s = Site::new()?;
    let invite = json!({"username":"artist","role":"owner"});
    let old = s.write("member.add", invite.clone())?;
    let current = s.write("member.add", invite.clone())?;
    let id = &current["user_id"];
    assert_eq!(&old["user_id"], id);
    assert!(s.link(&old, "artist").is_err());
    assert!(
        s.invoke(
            "link",
            json!({"local_id":id,"subject":"artist","token":s.admin["token"]})
        )
        .is_err()
    );
    assert!(
        s.write("member.revoke", json!({"user_id":s.admin["user_id"]}))
            .is_err()
    );
    // Neither an invitation nor an owner with no local credential permits
    // removing the last owner able to sign in after standalone rollback.
    s.link(&current, "Artist")?;
    assert!(s.link(&current, "Artist").is_err());
    assert_eq!(
        s.write("member.add", json!({"username":"lead","role":"member"}))
            .unwrap_err()
            .code,
        "last_owner"
    );
    let repeated = s.write("member.add", invite.clone())?;
    assert!(repeated.get("code").is_none());
    s.write("member.revoke", json!({"user_id":id}))?;
    let db = connect(s.dir.path(), false)?;
    assert!(
        db.prepare("SELECT 1 FROM users WHERE id=? AND active=1 AND password_hash IS NULL")?
            .exists([id.as_str().unwrap()])?
    );
    let restored = s.write("member.add", invite)?;
    assert_eq!(&restored["user_id"], id);
    assert!(restored.get("code").is_none());
    let pending = s.write("member.add", json!({"username":"pending","role":"member"}))?;
    db.execute(
        "UPDATE invitations SET expires=unixepoch() WHERE user_id=?",
        [pending["user_id"].as_str().unwrap()],
    )?;
    assert!(s.link(&pending, "pending").is_err());
    s.write("member.revoke", json!({"user_id":pending["user_id"]}))?;
    assert!(
        !db.prepare("SELECT 1 FROM users WHERE lookup='pending'")?
            .exists([])?
    );
    Ok(())
}

#[test]
fn pilot_and_managed_require_exact_links_and_rotate_legacy_agents() -> Result<()> {
    let s = Site::new()?;
    let db = connect(s.dir.path(), false)?;
    let agent = s.write(
        "agent.create",
        json!({"name":"assistant","scopes":["task.get"]}),
    )?;
    let legacy = agent["token"].as_str().unwrap();
    assert!(s.invoke("identify", json!({"token":legacy})).is_err());
    let local = s.admin["token"].as_str().unwrap();
    let who = |token: &str| s.store.call("whoami", token, json!({}));
    let person = s.write("member.add", json!({"username":"artist","role":"member"}))?;
    s.link(&person, "Artist")?;
    assert_eq!(
        s.invoke("mode", json!({"mode":"managed"}))
            .unwrap_err()
            .code,
        "last_owner"
    );
    s.invoke("mode", json!({"mode":"pilot","pilot":[person["user_id"]]}))?;
    assert!(who(local).is_ok() && who(legacy).is_ok());
    let identity = |site: &str, subject: &str, user: &Value| {
        let tx = rusqlite::Transaction::new_unchecked(&db, TransactionBehavior::Immediate)?;
        actor(
            &tx,
            &json!({"installation":site,"local_id":user,"subject":subject}),
        )
    };
    assert!(identity("site", "Artist", &person["user_id"]).is_ok());
    assert!(identity("site", "artist", &person["user_id"]).is_err());
    assert!(identity("Site", "Artist", &person["user_id"]).is_err());
    assert!(identity("site", "Artist", &s.admin["user_id"]).is_err());
    assert!(s.link(&s.admin, "Artist").is_err());
    s.link(&s.admin, "artist")?;
    assert!(s.link(&s.admin, "changed").is_err());
    assert!(identity("site", "artist", &s.admin["user_id"]).is_err());
    s.invoke("mode", json!({"mode":"managed"}))?;
    assert!(identity("site", "artist", &s.admin["user_id"]).is_ok());
    assert!(who(local).is_err() && who(legacy).is_err() && s.local_login().is_err());
    assert!(
        db.prepare(
            "SELECT 1 FROM sessions WHERE user_id=? AND digest<>? AND project=?
         AND expires>unixepoch() AND json_extract(scopes,'$[0]')='task.get'"
        )?
        .exists(params![
            agent["agent_id"].as_str(),
            digest(legacy),
            s.project.as_str()
        ])?
    );
    s.invoke("mode", json!({"mode":"standalone"}))?;
    assert!(identity("site", "artist", &s.admin["user_id"]).is_err());
    assert!(who(local).is_err() && who(legacy).is_err());
    let fresh = s.local_login()?;
    assert_eq!(fresh["user_id"], s.admin["user_id"]);
    db.execute("UPDATE psina_logins SET issued=unixepoch()-300", [])?;
    assert!(s.link(&fresh, "artist").is_err());
    assert!(who(fresh["token"].as_str().unwrap()).is_ok());
    Ok(())
}

#[test]
fn backup_requires_local_recovery_and_does_not_reinvite_linked_owners() -> Result<()> {
    let s = Site::new()?;
    let invited = s.write("member.add", json!({"username":"artist","role":"owner"}))?;
    s.link(&invited, "Artist")?;
    s.link(&s.admin, "Lead")?;
    s.invoke("mode", json!({"mode":"managed"}))?;
    let destination = tempfile::tempdir()?;
    let copy = destination.path().join("copy");
    let recovery = destination.path().join("recovery");
    backup::create(s.dir.path(), &copy)?;
    backup::restore(&copy, &recovery, "restored")?;
    assert!(backup::renew_owner(&recovery, "artist", "unwanted").is_err());
    let store = Store::open(&recovery)?;
    let admin = activate(&store, "restored")?;
    backup::resume(&recovery)?;
    assert_eq!(admin["user_id"], s.admin["user_id"]);
    let existing = store.call(
        "member.add",
        admin["token"].as_str().unwrap(),
        json!({
            "username":"artist","role":"owner","project_id":s.project,"idempotency_key":uid()
        }),
    )?;
    assert_eq!(existing["user_id"], invited["user_id"]);
    assert!(existing.get("code").is_none());
    assert!(s.local_login().is_err());
    Ok(())
}

#[test]
fn managed_activation_keeps_the_invitation_until_a_verified_link() -> Result<()> {
    let s = Site::new()?;
    s.link(&s.admin, "lead")?;
    let invite = s.write("member.add", json!({"username":"player","role":"member"}))?;
    s.invoke("mode", json!({"mode":"managed"}))?;
    let local = json!({"username":"player","code":invite["code"],"password":"testing-password"});
    assert!(s.store.call("auth.activate", "", local.clone()).is_err());
    assert!(s.link(&invite, "lead").is_err());
    s.link(&invite, "player")?;
    s.invoke("mode", json!({"mode":"standalone"}))?;
    assert!(s.store.call("auth.activate", "", local).is_err());
    assert!(
        s.store
            .call(
                "auth.login",
                "",
                json!({"username":"player","password":"testing-password"})
            )
            .is_err()
    );
    Ok(())
}

#[test]
fn upgrade_v6_does_not_authorize_an_unactivated_legacy_session() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let db = connect(dir.path(), true)?;
    for sql in [
        include_str!("../v1.sql"),
        include_str!("../planning.sql"),
        include_str!("../delegation.sql"),
        include_str!("../feed.sql"),
        include_str!("../evidence.sql"),
        include_str!("../quality.sql"),
        include_str!("../imports.sql"),
        include_str!("../extensions.sql"),
        include_str!("../checks.sql"),
        include_str!("../release.sql"),
        include_str!("../reports.sql"),
    ] {
        db.execute_batch(sql)?;
    }
    db.execute_batch(
        "ALTER TABLE connections ADD COLUMN permalink TEXT;
         PRAGMA user_version=6;
         INSERT INTO users(id,username,lookup,password_hash,admin)
         VALUES('a','Artist','artist','fixture',1),('b','Pending','pending',NULL,0);
         INSERT INTO projects(id,key,name) VALUES('p','TIDE','Tide');
         INSERT INTO teams(id,project,name) VALUES('env','p','Environment');
         INSERT INTO members VALUES('p','a','owner','env'),('p','b','owner',NULL);
         INSERT INTO tasks(id,project,key,number,kind,status,revision,archived,fields)
         VALUES('t','p','TIDE-1',1,'task','todo',1,0,json_object('title','Wave','assignee_id','a'));
         INSERT INTO comments VALUES('c','p','t','a','Wave','2026',1);",
    )?;
    for user in ["a", "b"] {
        db.execute(
            "INSERT INTO sessions(digest,user_id,expires) VALUES (?,?,unixepoch()+3600)",
            params![digest(user), user],
        )?;
    }
    for _ in 0..2 {
        let store = Store::open(dir.path())?;
        assert_eq!(store.call("whoami", "a", json!({}))?["user_id"], "a");
        assert!(store.call("whoami", "b", json!({})).is_err());
        for token in ["a", "b"] {
            assert!(
                store
                    .psina("identify", json!({"installation":"site","token":token}))
                    .is_err()
            );
        }
        assert_eq!(
            db.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))?,
            7
        );
        assert!(db.prepare(
            "SELECT 1 FROM users u JOIN members m ON m.user_id=u.id JOIN comments c ON c.author=u.id
             JOIN tasks t ON t.id=c.task WHERE u.id='a' AND u.active=1 AND m.team_id='env'
             AND json_extract(t.fields,'$.assignee_id')=u.id"
        )?.exists([])?);
        assert!(!db.prepare("PRAGMA foreign_key_check")?.exists([])?);
    }
    Ok(())
}
