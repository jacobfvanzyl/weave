-- WVE-282. Host requests and Dispatcher notices have different lifetimes. Keep
-- the existing opaque references and every APNs lease, including accepted jobs.
DROP TRIGGER push_on_item;
DROP TRIGGER push_on_registration;
DROP TRIGGER push_on_end;
DROP VIEW push_pending;
CREATE TEMP TABLE saved_push AS SELECT * FROM push_deliveries;
DROP TABLE push_deliveries;
ALTER TABLE inbox_items RENAME TO previous_inbox;
CREATE TABLE inbox_items (
    id TEXT PRIMARY KEY,
    host_id TEXT REFERENCES hosts(host_id) ON DELETE CASCADE,
    pending_id TEXT,
    request TEXT,
    created_at INTEGER NOT NULL,
    seen_at INTEGER,
    resolved_at INTEGER,
    resolution TEXT,
    kind TEXT NOT NULL,
    thread_id TEXT,
    project_id TEXT,
    bot_id TEXT,
    source_key TEXT UNIQUE,
    subject TEXT,
    reason TEXT,
    UNIQUE(host_id, pending_id),
    CHECK ((pending_id IS NULL) = (request IS NULL)),
    CHECK (pending_id IS NULL OR host_id IS NOT NULL)
);
INSERT INTO inbox_items (id, host_id, pending_id, request, created_at, seen_at, resolved_at, resolution, kind, thread_id)
    SELECT *, CASE json_extract(request, '$.kind') WHEN 'permission' THEN 'permission' ELSE 'question' END,
           json_extract(request, '$.threadId') FROM previous_inbox;
DROP TABLE previous_inbox;
CREATE INDEX inbox_by_resolution ON inbox_items (resolved_at, created_at, id);
CREATE INDEX inbox_by_source ON inbox_items (host_id, thread_id, kind, created_at);
CREATE INDEX inbox_by_bot ON inbox_items (bot_id, kind, created_at);
CREATE TABLE notification_preferences (
    scope TEXT NOT NULL,
    kind TEXT NOT NULL,
    mode TEXT,
    grace INTEGER,
    PRIMARY KEY(scope, kind)
);
CREATE TABLE offline_since (
    host_id TEXT PRIMARY KEY REFERENCES hosts(host_id) ON DELETE CASCADE,
    since INTEGER NOT NULL
);
-- A missing field inherits independently. All clients and the outbox use this view.
CREATE VIEW inbox_policy AS
    SELECT i.*,
           coalesce(b.mode, p.mode, g.mode,
              CASE WHEN i.kind IN ('permission','question','review') THEN 'alerts' ELSE 'off' END) AS mode,
           i.created_at + 1000 * coalesce(b.grace, p.grace, g.grace, 30) AS due,
           min(i.created_at + 3600000, coalesce(json_extract(i.request, '$.expiresAt'), i.created_at + 3600000)) AS expires
    FROM inbox_items i
    LEFT JOIN notification_preferences b ON b.scope = i.bot_id AND b.kind = i.kind
    LEFT JOIN notification_preferences p ON p.scope = i.project_id AND p.kind = i.kind
    LEFT JOIN notification_preferences g ON g.scope = 'global' AND g.kind = i.kind;
CREATE VIEW push_pending AS
    SELECT id AS item, due, expires FROM inbox_policy
    WHERE mode = 'alerts' AND seen_at IS NULL AND resolved_at IS NULL AND due < expires;
CREATE TABLE push_deliveries (
    item TEXT NOT NULL REFERENCES inbox_items(id) ON DELETE CASCADE,
    generation TEXT NOT NULL REFERENCES push_registrations(generation) ON DELETE CASCADE,
    due INTEGER NOT NULL,
    expires INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    lease TEXT,
    accepted_at INTEGER,
    finished INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(item, generation)
);
INSERT INTO push_deliveries SELECT * FROM saved_push;
DROP TABLE saved_push;
CREATE INDEX push_due ON push_deliveries(due) WHERE finished = 0;
CREATE INDEX push_generation ON push_deliveries(generation);
CREATE TRIGGER push_on_item AFTER INSERT ON inbox_items BEGIN
    INSERT INTO push_deliveries(item, generation, due, expires)
        SELECT item, generation, max(due, blocked_until), expires FROM push_pending, push_registrations
        WHERE item = NEW.id;
END;
CREATE TRIGGER push_on_registration AFTER INSERT ON push_registrations BEGIN
    INSERT INTO push_deliveries(item, generation, due, expires)
        SELECT item, NEW.generation, due, expires FROM push_pending WHERE expires > NEW.registered_at;
END;
CREATE TRIGGER push_on_end AFTER UPDATE OF seen_at, resolved_at ON inbox_items
WHEN NEW.seen_at IS NOT NULL OR NEW.resolved_at IS NOT NULL BEGIN
    UPDATE push_deliveries SET finished = 1 WHERE item = NEW.id AND finished = 0;
END;
-- Track only turns observed after opt-in. An initial snapshot of old idle
-- threads must not alert the person about historical failures.
CREATE TABLE watched_turns (
    host_id TEXT NOT NULL REFERENCES hosts(host_id) ON DELETE CASCADE,
    thread_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    PRIMARY KEY(host_id,thread_id)
);
CREATE TRIGGER discard_bot_preferences AFTER DELETE ON bots BEGIN
    DELETE FROM notification_preferences WHERE scope=OLD.id;
END;
CREATE TRIGGER discard_project_preferences AFTER DELETE ON projects BEGIN
    DELETE FROM notification_preferences WHERE scope=OLD.id;
END;
