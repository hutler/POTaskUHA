-- Project and task identities are immutable. Reclaim changes generation.
CREATE TABLE assignments (
    id TEXT PRIMARY KEY, project TEXT NOT NULL, task TEXT NOT NULL,
    created_by TEXT NOT NULL REFERENCES users(id), goal TEXT NOT NULL,
    designated TEXT REFERENCES users(id), agent TEXT REFERENCES users(id),
    created_at TEXT NOT NULL, deadline INTEGER NOT NULL,
    generation INTEGER NOT NULL DEFAULT 0, lease_until INTEGER,
    status TEXT NOT NULL CHECK(status IN ('queued','running','submitted','cancelled')),
    result TEXT, reason TEXT,
    FOREIGN KEY(project,task) REFERENCES tasks(project,id),
    UNIQUE(project,task,id)
) STRICT;
CREATE INDEX assignments_by_task ON assignments(project,task,created_at);
-- Losing access invalidates the lease in the revoking transaction. Restoring
-- an owner's role later must never restore the old worker's generation.
CREATE TRIGGER release_agent_session AFTER DELETE ON sessions
WHEN OLD.project IS NOT NULL
BEGIN
    UPDATE assignments SET status='queued',agent=NULL,lease_until=NULL
    WHERE project=OLD.project AND agent=OLD.user_id AND status='running';
END;
CREATE TRIGGER release_owner_access AFTER UPDATE OF role ON members
WHEN NEW.role='viewer' AND OLD.role!='viewer'
BEGIN
    UPDATE assignments SET status='queued',agent=NULL,lease_until=NULL
    WHERE project=OLD.project AND status='running'
      AND agent IN (SELECT id FROM users WHERE owner_id=OLD.user_id);
END;

CREATE TABLE proposals (
    id TEXT PRIMARY KEY, project TEXT NOT NULL, task TEXT NOT NULL, assignment TEXT NOT NULL,
    agent TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL,
    expected_revision INTEGER NOT NULL, evidence TEXT NOT NULL, hypothesis TEXT NOT NULL,
    gaps TEXT NOT NULL, body TEXT NOT NULL, decision TEXT CHECK(decision IN ('accept','reject')),
    decided_by TEXT REFERENCES users(id), decided_at TEXT, reason TEXT,
    comment TEXT REFERENCES comments(id),
    superseded INTEGER NOT NULL DEFAULT 0 CHECK(superseded IN (0,1)),
    FOREIGN KEY(project,task,assignment) REFERENCES assignments(project,task,id)
) STRICT;
CREATE INDEX proposals_by_task ON proposals(project,task,created_at);
CREATE UNIQUE INDEX one_pending_proposal ON proposals(assignment,expected_revision)
    WHERE decision IS NULL AND superseded=0;
