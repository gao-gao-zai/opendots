-- SPDX-License-Identifier: GPL-3.0-or-later
-- Private operational metadata, outside rebuildable event projections. No text,
-- authorization or executable action is copied into this queue.
CREATE TABLE coordination_consumer (
  consumer TEXT PRIMARY KEY,
  last_sequence INTEGER NOT NULL DEFAULT 0 CHECK(last_sequence >= 0)
) STRICT;
CREATE TABLE coordination_pending (
  work_order_id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL CHECK(revision > 0),
  dot_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  source_sequence INTEGER NOT NULL CHECK(source_sequence > 0),
  state TEXT NOT NULL CHECK(state IN ('pending','running','checked')),
  enqueued_at TEXT NOT NULL,
  checked_at TEXT,
  last_served INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX coordination_pending_ready ON coordination_pending(state,dot_id,last_served,enqueued_at,work_order_id);
CREATE TABLE coordination_rotation (dot_id TEXT PRIMARY KEY,last_served INTEGER NOT NULL) STRICT;
CREATE INDEX coordination_rotation_order ON coordination_rotation(last_served,dot_id);
