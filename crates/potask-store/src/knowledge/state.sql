-- One host-local trust epoch. Returning to an older certificate must not
-- recover that certificate's old grants. Never include this in a snapshot.
CREATE TABLE IF NOT EXISTS knowledge_state (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    version INTEGER NOT NULL, epoch TEXT NOT NULL
) STRICT;
