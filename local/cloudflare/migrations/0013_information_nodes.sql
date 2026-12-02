CREATE TABLE InformationSource (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  note TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
  ttl_seconds INTEGER NOT NULL CHECK (ttl_seconds BETWEEN 300 AND 2592000),
  token_hash TEXT,
  day_bucket INTEGER NOT NULL DEFAULT 0,
  day_count INTEGER NOT NULL DEFAULT 0,
  minute_bucket INTEGER NOT NULL DEFAULT 0,
  minute_count INTEGER NOT NULL DEFAULT 0,
  last_report_at INTEGER,
  last_success_at INTEGER,
  last_report_status TEXT,
  report_nonce TEXT
);

CREATE TABLE InformationNode (
  source_id TEXT NOT NULL REFERENCES InformationSource(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  uuid TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 9999 CHECK (position BETWEEN 0 AND 9999),
  created_at INTEGER NOT NULL,
  observed_at INTEGER NOT NULL,
  reported_at INTEGER NOT NULL,
  status_changed_at INTEGER NOT NULL,
  deleted_at INTEGER,
  PRIMARY KEY (source_id, id)
);

CREATE TABLE InformationSubscription (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  mark_stale INTEGER NOT NULL CHECK (mark_stale IN (0,1)),
  token_hash TEXT
);

CREATE TABLE InformationSubscriptionEntry (
  subscription_id TEXT NOT NULL REFERENCES InformationSubscription(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  source_id TEXT NOT NULL REFERENCES InformationSource(id) ON DELETE CASCADE,
  node_id TEXT,
  PRIMARY KEY (subscription_id, position)
);
CREATE INDEX information_entries_by_source ON InformationSubscriptionEntry(source_id);
