-- Schema 7. V6 only activated humans by setting their password. A pending
-- invitation or leftover session alone cannot prove activation.
ALTER TABLE users ADD COLUMN active INTEGER NOT NULL DEFAULT 0 CHECK(active IN (0,1));
UPDATE users SET active=1 WHERE password_hash IS NOT NULL OR owner_id IS NOT NULL;
DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE active=0);
CREATE TRIGGER psina_agent_active AFTER INSERT ON users
WHEN NEW.owner_id IS NOT NULL
BEGIN
    UPDATE users SET active=1 WHERE id=NEW.id;
END;

CREATE TABLE psina_state (
    id INTEGER PRIMARY KEY CHECK(id=1),
    installation TEXT COLLATE BINARY UNIQUE CHECK(installation<>''),
    mode TEXT NOT NULL CHECK(mode IN ('standalone','pilot','managed')),
    CHECK(mode='standalone' OR installation IS NOT NULL)
) STRICT;
INSERT INTO psina_state(id,mode) VALUES(1,'standalone');

CREATE TABLE psina_links (
    user_id TEXT PRIMARY KEY REFERENCES users(id),
    installation TEXT COLLATE BINARY NOT NULL REFERENCES psina_state(installation),
    subject TEXT COLLATE BINARY NOT NULL CHECK(subject<>''),
    UNIQUE(installation,subject)
) STRICT;
CREATE TABLE psina_pilot (
    user_id TEXT PRIMARY KEY REFERENCES psina_links(user_id)
) STRICT;

-- Only an actual password login after upgrade can establish this proof.
-- A session is still usable locally after the short proof window ends.
CREATE TABLE psina_logins (
    digest TEXT PRIMARY KEY REFERENCES sessions(digest) ON DELETE CASCADE,
    issued INTEGER NOT NULL
) STRICT;

CREATE VIEW psina_policy AS
    SELECT u.id, u.active, u.password_hash IS NOT NULL AS local_login,
           l.user_id IS NOT NULL AS linked,
           (s.mode='managed' OR p.user_id IS NOT NULL) AS managed
    FROM users u CROSS JOIN psina_state s
    LEFT JOIN psina_links l ON l.user_id=u.id
    LEFT JOIN psina_pilot p ON p.user_id=u.id
    WHERE u.owner_id IS NULL;

-- Only active humans can keep a project accessible. A local owner must
-- remain available for an explicit rollback to standalone as well.
CREATE VIEW psina_owners AS
    SELECT m.project, m.user_id, u.local_login,
           CASE WHEN u.managed THEN u.linked ELSE u.local_login END AS available
    FROM members m JOIN psina_policy u ON u.id=m.user_id
    WHERE m.role='owner' AND u.active=1;
