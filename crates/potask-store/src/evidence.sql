CREATE TABLE connections (
    project TEXT NOT NULL REFERENCES projects(id), instance TEXT NOT NULL, kind TEXT NOT NULL,
    roles TEXT NOT NULL, identity TEXT NOT NULL DEFAULT '', active INTEGER NOT NULL DEFAULT 1,
    last_sync TEXT, status TEXT NOT NULL DEFAULT 'queued', cursor TEXT NOT NULL DEFAULT '',
    generation INTEGER NOT NULL DEFAULT 0, lease_until INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0, due INTEGER,
    PRIMARY KEY(project,instance)
) STRICT;
CREATE INDEX connections_due ON connections(due);
CREATE TABLE refresh_requests (
    project TEXT PRIMARY KEY REFERENCES projects(id), requested_by TEXT NOT NULL REFERENCES users(id)
) STRICT;
CREATE TABLE source_quarantine (
    project TEXT NOT NULL, instance TEXT NOT NULL, fingerprint TEXT NOT NULL, created_at TEXT NOT NULL,
    PRIMARY KEY(project,instance,fingerprint),
    FOREIGN KEY(project,instance) REFERENCES connections(project,instance)
) STRICT;
CREATE TABLE changesets (
    id TEXT PRIMARY KEY, project TEXT NOT NULL, instance TEXT NOT NULL,
    source TEXT NOT NULL, UNIQUE(project,id), UNIQUE(project,source),
    FOREIGN KEY(project,instance) REFERENCES connections(project,instance)
) STRICT;
CREATE TABLE change_links (
    project TEXT NOT NULL, task TEXT NOT NULL, change_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('mentioned','review','fix')),
    PRIMARY KEY(project,task,change_id),
    FOREIGN KEY(project,task) REFERENCES tasks(project,id),
    FOREIGN KEY(project,change_id) REFERENCES changesets(project,id)
) STRICT;
CREATE TABLE packages (
    id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id),
    instance TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(project,id)
) STRICT;
CREATE UNIQUE INDEX package_attempt ON packages(project,instance,json_extract(data,'$.run_id'),
    json_extract(data,'$.attempt_id'),json_extract(data,'$.platform'),json_extract(data,'$.package.name'))
    WHERE instance!='manual';
