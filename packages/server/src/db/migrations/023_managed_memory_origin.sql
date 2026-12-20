-- SPDX-License-Identifier: GPL-3.0-or-later
-- Record provenance at creation. Do not infer earlier revisions from today's bindings.
CREATE TABLE managed_memory_origin (
  memory_id TEXT PRIMARY KEY REFERENCES managed_memories(id) ON DELETE CASCADE,
  work_order_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  scope_kind TEXT NOT NULL,
  resource_id TEXT,
  source_version INTEGER
) STRICT;
