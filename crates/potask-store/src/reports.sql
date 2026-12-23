-- The immutable cycle records the task, package and SHA-256. Do not retain
-- CI logs, credentials or arbitrary payloads, and never write qa_checks here.
CREATE TABLE qa_reports (
    id TEXT PRIMARY KEY,
    cycle TEXT NOT NULL REFERENCES qa_cycles(id),
    ci_run TEXT NOT NULL, suite TEXT NOT NULL,
    passed INTEGER NOT NULL CHECK(passed>=0),
    failed INTEGER NOT NULL CHECK(failed>=0),
    skipped INTEGER NOT NULL CHECK(skipped>=0),
    importer TEXT NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL,
    CHECK(passed+failed>0),
    UNIQUE(cycle,ci_run,suite)
) STRICT;
CREATE INDEX reports_by_cycle ON qa_reports(cycle);
