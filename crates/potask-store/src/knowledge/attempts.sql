-- A challenge can expire before redemption. Keep a digest to reject reuse.
-- Once redeemed, the reference is immutable for this assignment generation.
CREATE TABLE IF NOT EXISTS knowledge_attempts (
    assignment_id TEXT NOT NULL REFERENCES assignments(id),
    generation INTEGER NOT NULL,
    scope TEXT NOT NULL, challenge_hash TEXT NOT NULL,
    owner_binding INTEGER REFERENCES knowledge_bindings(generation) ON DELETE SET NULL,
    task_revision INTEGER NOT NULL,
    nonce TEXT NOT NULL, proof_hash TEXT NOT NULL, expires_at INTEGER NOT NULL,
    attempt_ref TEXT UNIQUE,
    PRIMARY KEY(scope,challenge_hash)
) STRICT;
CREATE INDEX IF NOT EXISTS knowledge_attempt_lookup ON knowledge_attempts(assignment_id,generation);
CREATE UNIQUE INDEX IF NOT EXISTS knowledge_prepared ON knowledge_attempts(assignment_id,generation)
    WHERE attempt_ref IS NOT NULL;

-- Losing delegation privileges permanently disqualifies a submitted attempt,
-- even if the owner's role is later restored.
CREATE TRIGGER IF NOT EXISTS knowledge_owner_revoked AFTER UPDATE OF role ON members
WHEN NEW.role='viewer' AND OLD.role!='viewer'
BEGIN
    UPDATE knowledge_attempts SET owner_binding=NULL
    WHERE owner_binding IN (SELECT generation FROM knowledge_bindings
        WHERE project=OLD.project AND user_id=OLD.user_id);
END;
