-- v1: private database. Credentials are only ever stored as digests.
CREATE TABLE users (
    id TEXT PRIMARY KEY, username TEXT NOT NULL, lookup TEXT NOT NULL UNIQUE,
    password_hash TEXT, admin INTEGER NOT NULL DEFAULT 0,
    owner_id TEXT REFERENCES users(id)
) STRICT;

CREATE TABLE projects (
    id TEXT PRIMARY KEY, key TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1, archived INTEGER NOT NULL DEFAULT 0,
    next_num INTEGER NOT NULL DEFAULT 1
) STRICT;

CREATE TABLE teams (
    id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id), name TEXT NOT NULL,
    UNIQUE(project, id), UNIQUE(project, name)
) STRICT;

CREATE TABLE members (
    project TEXT NOT NULL REFERENCES projects(id), user_id TEXT NOT NULL REFERENCES users(id),
    role TEXT NOT NULL, team_id TEXT,
    FOREIGN KEY(project,team_id) REFERENCES teams(project,id),
    PRIMARY KEY(project,user_id)
) STRICT;

CREATE TABLE invitations (
    digest TEXT PRIMARY KEY, user_id TEXT UNIQUE REFERENCES users(id),
    project TEXT REFERENCES projects(id), expires INTEGER NOT NULL
) STRICT;

CREATE TABLE sessions (
    digest TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
    expires INTEGER NOT NULL, project TEXT REFERENCES projects(id), scopes TEXT
) STRICT;
CREATE INDEX session_by_user ON sessions(user_id);

CREATE TABLE receipts (
    actor TEXT NOT NULL, project TEXT NOT NULL, op TEXT NOT NULL, target TEXT NOT NULL,
    key TEXT NOT NULL, fingerprint TEXT NOT NULL, response TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY(actor,project,op,target,key)
) STRICT;
CREATE INDEX receipt_ttl ON receipts(created_at);

CREATE TABLE audit (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT NOT NULL REFERENCES users(id),
    project TEXT, task TEXT, action TEXT NOT NULL, request_id TEXT NOT NULL,
    created_at TEXT NOT NULL, details TEXT NOT NULL
) STRICT;
CREATE INDEX task_audit ON audit(project,task,seq);

CREATE TABLE tasks (
    id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id),
    key TEXT NOT NULL UNIQUE, number INTEGER NOT NULL, kind TEXT NOT NULL,
    status TEXT NOT NULL, revision INTEGER NOT NULL, archived INTEGER NOT NULL,
    parent TEXT, fields TEXT NOT NULL,
    UNIQUE(project,number), UNIQUE(project,id),
    FOREIGN KEY(project,parent) REFERENCES tasks(project,id)
) STRICT;
CREATE INDEX task_parent ON tasks(project,parent);

CREATE TABLE links (
    id TEXT PRIMARY KEY, project TEXT NOT NULL, source TEXT NOT NULL,
    target TEXT NOT NULL, kind TEXT NOT NULL,
    FOREIGN KEY(project,source) REFERENCES tasks(project,id),
    FOREIGN KEY(project,target) REFERENCES tasks(project,id),
    CHECK(source <> target), UNIQUE(project,source,target,kind)
) STRICT;
CREATE INDEX link_back ON links(project,target,kind);
CREATE UNIQUE INDEX one_original ON links(project,source) WHERE kind='duplicate';

CREATE TABLE comments (
    id TEXT PRIMARY KEY, project TEXT NOT NULL, task TEXT NOT NULL,
    author TEXT NOT NULL REFERENCES users(id), body TEXT NOT NULL,
    created_at TEXT NOT NULL, revision INTEGER NOT NULL,
    FOREIGN KEY(project,task) REFERENCES tasks(project,id)
) STRICT;
CREATE INDEX by_task ON comments(project,task);

CREATE TABLE attachments (
    id TEXT PRIMARY KEY, project TEXT NOT NULL, task TEXT NOT NULL,
    size INTEGER NOT NULL, metadata TEXT NOT NULL,
    FOREIGN KEY(project,task) REFERENCES tasks(project,id)
) STRICT;
CREATE INDEX by_attachment_task ON attachments(project,task);
PRAGMA user_version=1;
