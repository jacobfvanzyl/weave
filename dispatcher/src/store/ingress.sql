-- WVE-146. Rules own a route and its key. An accepted event and its
-- effect are committed together. Neither a path nor a delivery id grants access.
CREATE TABLE connections (
    name TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE TABLE rules (
    name TEXT PRIMARY KEY,
    connection TEXT NOT NULL REFERENCES connections(name) ON DELETE RESTRICT,
    route TEXT NOT NULL UNIQUE,
    spec TEXT NOT NULL,
    host_id TEXT REFERENCES hosts(host_id) ON DELETE CASCADE,
    bot_id TEXT REFERENCES bots(id) ON DELETE CASCADE,
    nonce BLOB NOT NULL,
    sealed BLOB NOT NULL,
    fingerprint BLOB UNIQUE NOT NULL,
    paused INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
);
CREATE INDEX rules_by_connection ON rules(connection);
CREATE TABLE receipts (
    id TEXT PRIMARY KEY,
    rule TEXT NOT NULL REFERENCES rules(name) ON DELETE CASCADE,
    identity TEXT NOT NULL,
    external_id TEXT NOT NULL,
    event TEXT,
    subject TEXT NOT NULL,
    version INTEGER NOT NULL,
    received_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    state TEXT NOT NULL,
    delivery TEXT UNIQUE REFERENCES deliveries(id) ON DELETE SET NULL,
    item TEXT REFERENCES inbox_items(id) ON DELETE SET NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    thread_id TEXT,
    turn_id TEXT,
    UNIQUE(rule,identity),
    UNIQUE(rule,external_id)
);
CREATE INDEX receipt_subject ON receipts(rule, subject, version);
CREATE INDEX receipt_backlog ON receipts(rule,state,expires_at);
CREATE INDEX receipt_age ON receipts(received_at);
CREATE TRIGGER receipt_delivered AFTER UPDATE OF state ON deliveries
WHEN NEW.state IN ('failed','delivered') BEGIN
    UPDATE receipts SET state=NEW.state WHERE delivery=NEW.id AND state IN ('queued','sending');
END;

-- A deleted Bot, Host or rule must never orphan an unsent delivery.
CREATE TRIGGER cancel_rule BEFORE DELETE ON rules BEGIN
    UPDATE deliveries SET state='failed', error='rule removed'
      WHERE state='pending' AND id IN (SELECT delivery FROM receipts WHERE rule=OLD.name);
END;
CREATE TRIGGER finish_receipt AFTER UPDATE OF state ON receipts
WHEN NEW.state IN ('expired','superseded','uncertain') BEGIN
    UPDATE deliveries SET state='failed', error=NEW.state WHERE id=NEW.delivery AND state='pending';
    UPDATE inbox_items SET resolved_at=coalesce(resolved_at,NEW.expires_at),reason=NULL WHERE id=NEW.item;
END;
