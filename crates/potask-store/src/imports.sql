-- A durable plan holds normalized managed fields and per-row journal entries,
-- not the uploaded CSV. Each chunk and its checkpoint commit together.
CREATE TABLE import_plans (
    id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id),
    actor TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL, data TEXT NOT NULL
) STRICT;
CREATE INDEX plans_by_project ON import_plans(project,created_at);
CREATE TABLE import_objects (
    project TEXT NOT NULL, source TEXT NOT NULL, external_id TEXT NOT NULL,
    task TEXT NOT NULL, baseline TEXT NOT NULL, fingerprint TEXT NOT NULL, revision INTEGER NOT NULL,
    PRIMARY KEY(project,source,external_id), UNIQUE(project,task),
    FOREIGN KEY(project,task) REFERENCES tasks(project,id)
) STRICT;
-- Original keys survive Jira renames and are never reused for another task.
CREATE TABLE import_aliases (
    project TEXT NOT NULL, alias TEXT NOT NULL, task TEXT NOT NULL,
    PRIMARY KEY(project,alias),
    FOREIGN KEY(project,task) REFERENCES tasks(project,id)
) STRICT;
CREATE INDEX aliases_by_task ON import_aliases(project,task,alias);
