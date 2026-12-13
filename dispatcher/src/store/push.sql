-- Kept out of the named credentials table. No git, Host, agent or machine
-- credential selector can refer to the provider key.
CREATE TABLE push_key (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    nonce BLOB NOT NULL,
    sealed BLOB NOT NULL
);

CREATE TABLE push_registrations (
    device TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
    topic TEXT NOT NULL,
    environment TEXT NOT NULL,
    token TEXT NOT NULL,
    generation TEXT NOT NULL UNIQUE,
    registered_at INTEGER NOT NULL,
    blocked_until INTEGER NOT NULL DEFAULT 0,
    UNIQUE (topic, environment, token)
);

CREATE TABLE push_deliveries (
    item TEXT NOT NULL REFERENCES inbox_items(id) ON DELETE CASCADE,
    generation TEXT NOT NULL REFERENCES push_registrations(generation) ON DELETE CASCADE,
    due INTEGER NOT NULL,
    expires INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    lease TEXT,
    accepted_at INTEGER,
    finished INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (item, generation)
);
CREATE INDEX push_due ON push_deliveries(due) WHERE finished = 0;
CREATE INDEX push_generation ON push_deliveries(generation);

-- Give the app 30 seconds to show a request. Stop at the Host deadline or
-- one hour after creation, whichever comes first. Times are milliseconds.
CREATE VIEW push_pending AS
    SELECT id AS item, created_at + 30000 AS due,
        min(created_at + 3600000, coalesce(json_extract(request, '$.expiresAt'), created_at + 3600000)) AS expires
    FROM inbox_items WHERE seen_at IS NULL AND resolved_at IS NULL;

CREATE TRIGGER push_on_item AFTER INSERT ON inbox_items BEGIN
    INSERT INTO push_deliveries(item, generation, due, expires)
        SELECT item, generation, max(due, blocked_until), expires FROM push_pending, push_registrations
        WHERE item = NEW.id AND due < expires;
END;
CREATE TRIGGER push_on_registration AFTER INSERT ON push_registrations BEGIN
    INSERT INTO push_deliveries(item, generation, due, expires)
        SELECT item, NEW.generation, due, expires FROM push_pending
        WHERE due < expires AND expires > NEW.registered_at;
END;
CREATE TRIGGER push_on_end AFTER UPDATE OF seen_at, resolved_at ON inbox_items
WHEN NEW.seen_at IS NOT NULL OR NEW.resolved_at IS NOT NULL BEGIN
    -- Retain a live fence so a response already in flight can still record acceptance.
    UPDATE push_deliveries SET finished = 1
        WHERE item = NEW.id AND finished = 0;
END;
