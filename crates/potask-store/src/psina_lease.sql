-- Grant generations and local assignment generations are independent counters.
-- A grant is bound to an exact installation, task, team, executor and owner.
CREATE TABLE psina_lease_grants (
    grant_id TEXT PRIMARY KEY,
    binding TEXT NOT NULL,
    generation INTEGER NOT NULL CHECK(generation>0),
    revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0,1))
) STRICT;

CREATE TABLE psina_leases (
    request_id TEXT PRIMARY KEY,
    decision_id TEXT NOT NULL UNIQUE,
    grant_id TEXT NOT NULL REFERENCES psina_lease_grants(grant_id),
    generation INTEGER NOT NULL,
    project TEXT NOT NULL, task TEXT NOT NULL, assignment TEXT NOT NULL,
    agent TEXT NOT NULL REFERENCES users(id),
    local_generation INTEGER NOT NULL CHECK(local_generation>0),
    lease_until TEXT NOT NULL,
    revision INTEGER NOT NULL, evidence TEXT NOT NULL,
    proposal_id TEXT UNIQUE REFERENCES proposals(id),
    fingerprint TEXT,
    FOREIGN KEY(project,task,assignment) REFERENCES assignments(project,task,id),
    UNIQUE(assignment,local_generation),
    CHECK((proposal_id IS NULL)=(fingerprint IS NULL))
) STRICT;
CREATE INDEX psina_lease_generation ON psina_leases(grant_id,generation);

-- Changing login policy rotates the local credential. The old worker cannot
-- keep its running assignment. DELETE already has release_agent_session.
CREATE TRIGGER psina_rotate_assignment AFTER UPDATE OF digest ON sessions
WHEN OLD.project IS NOT NULL AND NEW.digest<>OLD.digest
BEGIN
    UPDATE assignments SET status='queued',agent=NULL,lease_until=NULL
    WHERE project=OLD.project AND agent=OLD.user_id AND status='running';
END;

-- Release only the generation that was actually reserved. A delayed revoke
-- must not release a replacement worker's lease or erase a completed report.
CREATE TRIGGER psina_release_assignment AFTER UPDATE ON psina_lease_grants
WHEN NEW.revoked=1 OR NEW.generation>OLD.generation
BEGIN
    UPDATE assignments SET status='queued',agent=NULL,lease_until=NULL
    WHERE assignments.status='running' AND EXISTS (
        SELECT 1 FROM psina_leases l
        WHERE l.grant_id=OLD.grant_id AND l.generation=OLD.generation
          AND l.assignment=assignments.id AND l.local_generation=assignments.generation AND l.agent=assignments.agent
    );
END;
