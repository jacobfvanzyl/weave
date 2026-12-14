-- WVE-283. Webhook signing keys, reads and writes are independent grants.
-- A replaced grant cannot commit an old worker's cursor or enable a write.
CREATE TABLE github_access (
    connection TEXT PRIMARY KEY REFERENCES connections(name) ON DELETE CASCADE,
    generation TEXT UNIQUE NOT NULL,
    branch TEXT NOT NULL,
    read_nonce BLOB NOT NULL,
    read_key BLOB NOT NULL,
    write_nonce BLOB,
    write_key BLOB,
    label TEXT,
    cursor TEXT NOT NULL DEFAULT '{}',
    health TEXT NOT NULL DEFAULT 'pending',
    failures INTEGER NOT NULL DEFAULT 0,
    next_poll INTEGER NOT NULL DEFAULT 0,
    last_poll INTEGER,
    CHECK ((write_nonce IS NULL) = (write_key IS NULL)),
    CHECK ((write_key IS NULL) = (label IS NULL))
);
CREATE INDEX github_due ON github_access(next_poll);

-- One logical operation even across reruns, key rotation or two rules.
-- After an abandoned lease the next owner must check provider state first.
CREATE TABLE github_labels (
    effect TEXT PRIMARY KEY,
    lease TEXT NOT NULL,
    until_ms INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('sending','uncertain','done'))
);
