-- One decision per exact set of task revisions, QA cycles and package.
-- Changes create a new scope. They never rewrite a previous decision.
CREATE TABLE release_approvals (
    id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id),
    version TEXT NOT NULL, platform TEXT NOT NULL, candidate TEXT NOT NULL,
    scope TEXT NOT NULL, snapshot TEXT NOT NULL, board_revision INTEGER NOT NULL,
    actor TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL,
    FOREIGN KEY(project,candidate) REFERENCES packages(project,id),
    UNIQUE(project,version,platform,candidate,scope)
) STRICT;
