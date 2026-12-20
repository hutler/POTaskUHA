-- Identity is scoped to the tracker project AND Shnir instance/project.
-- No dump, stack, user identity or raw payload is retained.
CREATE TABLE incident_groups (
    id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id),
    instance TEXT NOT NULL, source_project TEXT NOT NULL, issue_id TEXT NOT NULL,
    title TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, task TEXT,
    UNIQUE(project,instance,source_project,issue_id), UNIQUE(project,id),
    FOREIGN KEY(project,task) REFERENCES tasks(project,id)
) STRICT;
CREATE INDEX incidents_by_task ON incident_groups(project,task);

CREATE TABLE incident_links (
    id INTEGER PRIMARY KEY, project TEXT NOT NULL, incident TEXT NOT NULL,
    task TEXT NOT NULL, actor TEXT NOT NULL REFERENCES users(id),
    created_bug INTEGER NOT NULL, reason TEXT, created_at TEXT NOT NULL,
    FOREIGN KEY(project,incident) REFERENCES incident_groups(project,id),
    FOREIGN KEY(project,task) REFERENCES tasks(project,id)
) STRICT;
CREATE INDEX incident_history ON incident_links(project,incident,id);
CREATE INDEX original_bugs ON incident_links(project,task) WHERE created_bug=1;

-- Selecting a new package preserves the previous snapshot and any result.
CREATE TABLE qa_cycles (
    id TEXT PRIMARY KEY, project TEXT NOT NULL, task TEXT NOT NULL,
    candidate TEXT NOT NULL, snapshot TEXT NOT NULL,
    actor TEXT NOT NULL REFERENCES users(id), selected_at TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
    FOREIGN KEY(project,task) REFERENCES tasks(project,id),
    FOREIGN KEY(project,candidate) REFERENCES packages(project,id)
) STRICT;
CREATE UNIQUE INDEX one_qa_cycle ON qa_cycles(project,task) WHERE active=1;
CREATE INDEX qa_history ON qa_cycles(project,task,selected_at);

CREATE TABLE qa_verdicts (
    id TEXT PRIMARY KEY, cycle TEXT NOT NULL UNIQUE REFERENCES qa_cycles(id),
    reviewer TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL,
    scenario TEXT NOT NULL, result TEXT NOT NULL CHECK(result IN ('passed','failed')),
    comment TEXT, CHECK(result!='failed' OR length(trim(coalesce(comment,'')))>0)
) STRICT;

CREATE TABLE incident_events (
    project TEXT NOT NULL, instance TEXT NOT NULL, source_project TEXT NOT NULL,
    event_id TEXT NOT NULL, incident TEXT NOT NULL, fingerprint TEXT NOT NULL,
    occurred_at TEXT NOT NULL, build_id TEXT, snapshot_id TEXT, observed TEXT,
    cycle TEXT REFERENCES qa_cycles(id),
    classification TEXT NOT NULL CHECK(classification IN ('observed','late','review','reopen')),
    PRIMARY KEY(project,instance,source_project,event_id),
    FOREIGN KEY(project,incident) REFERENCES incident_groups(project,id),
    FOREIGN KEY(project,observed) REFERENCES packages(project,id)
) STRICT;
CREATE INDEX incident_times ON incident_events(project,incident,occurred_at);
CREATE INDEX incident_alerts ON incident_events(project,incident,cycle,classification);

-- A conflicting replay only records the distinct payload digest and arrival.
CREATE TABLE incident_quarantine (
    project TEXT NOT NULL, instance TEXT NOT NULL, source_project TEXT NOT NULL,
    event_id TEXT NOT NULL, incident TEXT NOT NULL, fingerprint TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY(project,instance,source_project,event_id,fingerprint),
    FOREIGN KEY(project,incident) REFERENCES incident_groups(project,id),
    FOREIGN KEY(project,instance,source_project,event_id)
        REFERENCES incident_events(project,instance,source_project,event_id)
) STRICT;
CREATE INDEX quarantine_by_incident ON incident_quarantine(project,incident);
