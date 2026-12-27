-- Host-local state. Scope covers both installations, trust epoch, project and space.
-- Deleting membership must invalidate old consent even if the person later rejoins.
CREATE TABLE IF NOT EXISTS knowledge_bindings (
    generation INTEGER PRIMARY KEY AUTOINCREMENT,
    scope TEXT NOT NULL, project TEXT NOT NULL, user_id TEXT NOT NULL,
    session TEXT REFERENCES sessions(digest) ON DELETE CASCADE,
    nonce TEXT, code_hash TEXT UNIQUE, pair_until INTEGER,
    binding_id TEXT, remote_name TEXT, expires_at INTEGER NOT NULL,
    FOREIGN KEY(project,user_id) REFERENCES members(project,user_id) ON DELETE CASCADE,
    UNIQUE(scope,user_id), UNIQUE(scope,binding_id)
) STRICT;

-- Keep fingerprints across unpair/re-pair to prevent replay under the new grant.
CREATE TABLE IF NOT EXISTS knowledge_receipts (
    user_id TEXT NOT NULL, project TEXT NOT NULL, key TEXT NOT NULL,
    fingerprint TEXT NOT NULL, generation INTEGER NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY(user_id,project,key)
) STRICT;
CREATE INDEX IF NOT EXISTS knowledge_receipt_ttl ON knowledge_receipts(created_at);
