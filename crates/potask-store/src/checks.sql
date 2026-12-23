-- Each check belongs to exactly one immutable package selection. No inferred
-- manual or GPU evidence for verdicts that predate this table.
CREATE TABLE qa_checks (
    cycle TEXT NOT NULL REFERENCES qa_cycles(id),
    kind TEXT NOT NULL CHECK(kind IN ('manual','automation','gpu','regression')),
    profile TEXT NOT NULL,
    reviewer TEXT NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL,
    result TEXT NOT NULL CHECK(result IN ('passed','failed')),
    scenario TEXT NOT NULL, comment TEXT,
    device TEXT, graphics_api TEXT, expected TEXT, actual TEXT,
    PRIMARY KEY(cycle,kind),
    CHECK(kind!='gpu' OR (device IS NOT NULL AND graphics_api IS NOT NULL)),
    CHECK(result!='failed' OR (expected IS NOT NULL AND actual IS NOT NULL AND comment IS NOT NULL))
) STRICT;
