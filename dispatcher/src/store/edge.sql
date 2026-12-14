-- One optional public Edge for this Dispatcher. Its keys never enter Host sync.
CREATE TABLE edge (
    id INTEGER PRIMARY KEY CHECK(id=1),
    origin TEXT NOT NULL,
    nonce BLOB NOT NULL,
    sealed BLOB NOT NULL,
    revoking INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 0,
    confirmed INTEGER,
    last_sync INTEGER,
    stats TEXT,
    last_rejection TEXT
);
CREATE TABLE edge_routes (
    rule TEXT PRIMARY KEY REFERENCES rules(name) ON DELETE CASCADE,
    route TEXT NOT NULL UNIQUE,
    version TEXT NOT NULL
);
CREATE TRIGGER edge_published AFTER INSERT ON edge_routes BEGIN
    UPDATE edge SET revision=revision+1;
END;
CREATE TRIGGER edge_unpublished AFTER DELETE ON edge_routes BEGIN
    UPDATE edge SET revision=revision+1;
END;
-- Rotating a private signing key invalidates queued copies at the public URL too.
CREATE TRIGGER edge_rotated AFTER UPDATE OF route ON rules BEGIN
    DELETE FROM edge_routes WHERE rule=NEW.name;
END;
