-- Identity belongs to the project, even when two teams use the same release.
CREATE TABLE project_versions (
    project TEXT NOT NULL REFERENCES projects(id),
    name TEXT NOT NULL,
    PRIMARY KEY(project,name)
) STRICT;

CREATE TABLE sprints (
    id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id),
    team TEXT NOT NULL, name TEXT NOT NULL, goal TEXT,
    start_date TEXT, end_date TEXT,
    status TEXT NOT NULL CHECK(status IN ('planned','active','closed')),
    revision INTEGER NOT NULL DEFAULT 1,
    snapshot TEXT,
    UNIQUE(project,id),
    FOREIGN KEY(project,team) REFERENCES teams(project,id)
) STRICT;
CREATE UNIQUE INDEX one_active_sprint ON sprints(project,team) WHERE status='active';

-- The FTS rowid is an explicit primary key, stable across VACUUM.
CREATE TABLE task_plan (
    seq INTEGER PRIMARY KEY,
    project TEXT NOT NULL, task TEXT NOT NULL,
    rank INTEGER NOT NULL, sprint TEXT,
    title TEXT NOT NULL, description TEXT NOT NULL,
    UNIQUE(project,task),
    FOREIGN KEY(project,task) REFERENCES tasks(project,id),
    FOREIGN KEY(project,sprint) REFERENCES sprints(project,id)
) STRICT;
CREATE INDEX plan_rank ON task_plan(project,rank);
CREATE INDEX plan_sprint ON task_plan(project,sprint,rank);
CREATE VIRTUAL TABLE plan_fts USING fts5(key,title,description,tokenize='trigram');

CREATE TABLE task_filters (
    id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id),
    name TEXT NOT NULL, owner TEXT NOT NULL REFERENCES users(id),
    shared INTEGER NOT NULL, query TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1
) STRICT;
CREATE INDEX filters_by_owner ON task_filters(project,owner,shared);

-- Board version covers the ordering, membership, status, links and thumbnails.
ALTER TABLE projects ADD COLUMN board_revision INTEGER NOT NULL DEFAULT 1;
CREATE TABLE page_secret (secret TEXT NOT NULL) STRICT;
INSERT INTO page_secret VALUES(lower(hex(randomblob(32))));
CREATE TRIGGER revision_on_task_create AFTER INSERT ON tasks BEGIN
    UPDATE projects SET board_revision=board_revision+1 WHERE id=NEW.project;
END;
CREATE TRIGGER revision_on_task_change AFTER UPDATE ON tasks BEGIN
    UPDATE projects SET board_revision=board_revision+1 WHERE id=NEW.project;
    UPDATE sprints SET revision=revision+1 WHERE project=NEW.project AND id=(
        SELECT sprint FROM task_plan WHERE project=NEW.project AND task=NEW.id
    ) AND status!='closed';
END;
CREATE TRIGGER revision_on_reorder AFTER UPDATE OF rank,sprint ON task_plan BEGIN
    UPDATE projects SET board_revision=board_revision+1 WHERE id=NEW.project;
    UPDATE sprints SET revision=revision+1 WHERE project=NEW.project
        AND id IN (OLD.sprint,NEW.sprint) AND status!='closed';
END;
CREATE TRIGGER revision_on_sprint_change AFTER UPDATE OF status ON sprints BEGIN
    UPDATE projects SET board_revision=board_revision+1 WHERE id=NEW.project;
END;
CREATE TRIGGER revision_on_link_add AFTER INSERT ON links BEGIN
    UPDATE projects SET board_revision=board_revision+1 WHERE id=NEW.project;
END;
CREATE TRIGGER revision_on_link_remove AFTER DELETE ON links BEGIN
    UPDATE projects SET board_revision=board_revision+1 WHERE id=OLD.project;
END;
CREATE TRIGGER revision_on_attachment AFTER INSERT ON attachments BEGIN
    UPDATE projects SET board_revision=board_revision+1 WHERE id=NEW.project;
END;
