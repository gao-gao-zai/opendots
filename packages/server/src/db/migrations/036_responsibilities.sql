-- SPDX-License-Identifier: GPL-3.0-or-later
-- Local owner preferences and cursors are not event-log projections. Replaying
-- a workspace must neither retrigger an alert nor resurrect a deleted rule.
CREATE TABLE watch_rules (
  id TEXT PRIMARY KEY,
  dot_id TEXT NOT NULL,
  next_check INTEGER,
  value_json TEXT NOT NULL CHECK(json_valid(value_json))
) STRICT;
CREATE INDEX watch_owner ON watch_rules(dot_id);
CREATE INDEX watch_due ON watch_rules(next_check) WHERE next_check IS NOT NULL;
-- A single coalescing inbox slot per watch. The cursor/transition and
-- notification are committed in the same transaction.
CREATE TABLE watch_notices (
  watch_id TEXT PRIMARY KEY REFERENCES watch_rules(id) ON DELETE CASCADE,
  notice_id TEXT NOT NULL UNIQUE,
  occurred_at INTEGER NOT NULL,
  text TEXT NOT NULL,
  seen INTEGER NOT NULL DEFAULT 0
) STRICT;
-- Only unresolved incident fingerprints, never the order body.
CREATE TABLE watch_issues (
  watch_id TEXT NOT NULL REFERENCES watch_rules(id) ON DELETE CASCADE,
  order_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  PRIMARY KEY(watch_id,order_id)
) STRICT;
CREATE TABLE watch_receipts (
  command_id TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL,
  preview_hash TEXT UNIQUE,
  applied_at INTEGER NOT NULL
) STRICT;

-- Owner-confirmed advice has no event/Git copy and cannot be restored by projection replay.
CREATE TABLE experience_sources (
  id TEXT PRIMARY KEY, dot_id TEXT NOT NULL, generation INTEGER NOT NULL,
  session_id TEXT, version INTEGER NOT NULL DEFAULT 1,
  text TEXT NOT NULL, label TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('live','deleted')),
  created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL
) STRICT;
CREATE TABLE experiences (
  id TEXT PRIMARY KEY, dot_id TEXT NOT NULL, generation INTEGER NOT NULL, session_id TEXT,
  scope_json TEXT NOT NULL, scope_key TEXT NOT NULL, scope_label TEXT NOT NULL,
  title TEXT NOT NULL, body TEXT NOT NULL,
  source_id TEXT NOT NULL REFERENCES experience_sources(id), source_version INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('preview','saved','rejected','revoked','invalidated')),
  version INTEGER NOT NULL DEFAULT 1, expires_ms INTEGER NOT NULL,
  created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL
) STRICT;
CREATE INDEX experience_dot_scope ON experiences(dot_id,generation,state,scope_key);
CREATE INDEX experience_source ON experiences(source_id);
CREATE TABLE experience_receipts (
  command_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, dot_id TEXT NOT NULL,
  target_id TEXT NOT NULL, kind TEXT NOT NULL
) STRICT;
-- Codes preserve restrictions without retaining private source text. Saving/rejecting advice cannot remove them.
CREATE TABLE experience_limits (
  id TEXT PRIMARY KEY, dot_id TEXT NOT NULL, generation INTEGER NOT NULL,
  scope_json TEXT NOT NULL, scope_key TEXT NOT NULL, code TEXT NOT NULL, created_ms INTEGER NOT NULL,
  UNIQUE(dot_id,generation,scope_key,code)
) STRICT;
