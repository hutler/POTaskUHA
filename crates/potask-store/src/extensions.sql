-- Immutable package bytes, mutable activation and append-only lifecycle.
CREATE TABLE extension_plans (
 id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id),
 actor TEXT NOT NULL REFERENCES users(id), hash TEXT NOT NULL,
 generation INTEGER NOT NULL, expires INTEGER NOT NULL
) STRICT;
CREATE TABLE extensions (
 id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id), name TEXT NOT NULL,
 current_hash TEXT NOT NULL, previous_hash TEXT, enabled INTEGER NOT NULL,
 revision INTEGER NOT NULL, UNIQUE(project,name), UNIQUE(project,id)
) STRICT;
CREATE TABLE extension_packages (
 project TEXT NOT NULL, extension TEXT NOT NULL, hash TEXT NOT NULL, version TEXT NOT NULL,
 package TEXT NOT NULL, PRIMARY KEY(extension,hash), UNIQUE(extension,version),
 FOREIGN KEY(project,extension) REFERENCES extensions(project,id)
) STRICT;
CREATE TABLE extension_history (
 seq INTEGER PRIMARY KEY, extension TEXT NOT NULL REFERENCES extensions(id),
 action TEXT NOT NULL, version TEXT NOT NULL, actor TEXT NOT NULL REFERENCES users(id), at TEXT NOT NULL
) STRICT;
CREATE INDEX extension_history_key ON extension_history(extension,seq);
CREATE TABLE adapter_keys (
 agent TEXT PRIMARY KEY REFERENCES users(id), extension TEXT NOT NULL REFERENCES extensions(id),
 generation INTEGER NOT NULL
) STRICT;
CREATE INDEX keys_by_extension ON adapter_keys(extension);
CREATE TABLE build_events (
 sequence INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, project TEXT NOT NULL,
 task TEXT NOT NULL, cycle TEXT NOT NULL UNIQUE REFERENCES qa_cycles(id),
 revision INTEGER NOT NULL, candidate TEXT NOT NULL, at TEXT NOT NULL,
 FOREIGN KEY(project,task) REFERENCES tasks(project,id),
 FOREIGN KEY(project,candidate) REFERENCES packages(project,id)
) STRICT;
CREATE TABLE extension_deliveries (
 extension TEXT NOT NULL, generation INTEGER NOT NULL, hash TEXT NOT NULL,
 sequence INTEGER NOT NULL REFERENCES build_events(sequence), payload TEXT NOT NULL,
 PRIMARY KEY(extension,hash,sequence),
 FOREIGN KEY(extension,hash) REFERENCES extension_packages(extension,hash)
) STRICT;
CREATE INDEX delivery_page ON extension_deliveries(extension,generation,sequence);
CREATE TABLE suggestions (
 id TEXT PRIMARY KEY, extension TEXT NOT NULL, hash TEXT NOT NULL, sequence INTEGER NOT NULL,
 body TEXT NOT NULL, created_at TEXT NOT NULL, decision TEXT, decided_by TEXT REFERENCES users(id),
 decided_at TEXT, comment TEXT REFERENCES comments(id), UNIQUE(extension,hash,sequence),
 FOREIGN KEY(extension,hash,sequence) REFERENCES extension_deliveries(extension,hash,sequence)
) STRICT;
CREATE INDEX events_by_task ON build_events(project,task,sequence);
CREATE INDEX deliveries_by_sequence ON extension_deliveries(sequence);
