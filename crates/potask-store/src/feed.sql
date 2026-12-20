-- Short replay log independent of the permanent, detailed audit trail.
CREATE TABLE project_events (
    project TEXT NOT NULL REFERENCES projects(id),
    sequence INTEGER NOT NULL,
    kind TEXT NOT NULL,
    task TEXT,
    PRIMARY KEY(project, sequence)
) STRICT;

CREATE TABLE notifications (
    id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    recipient TEXT NOT NULL,
    event INTEGER NOT NULL REFERENCES audit(seq),
    kind TEXT NOT NULL CHECK(kind IN ('assigned','mentioned')),
    seen INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY(project,recipient) REFERENCES members(project,user_id) ON DELETE CASCADE,
    UNIQUE(project,recipient,event,kind)
) STRICT;
