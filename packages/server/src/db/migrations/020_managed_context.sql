-- SPDX-License-Identifier: GPL-3.0-or-later
-- 消息沿用事件与投递。用户确认的副本独立保存，绝不写进旧版按 Dot 共享的 FTS 或 Git。
CREATE INDEX deliveries_by_session_time ON deliveries(dot_session_id, created_at, delivery_id);
CREATE TABLE managed_memories (
  id TEXT PRIMARY KEY, dot_id TEXT NOT NULL, generation INTEGER NOT NULL,
  layer TEXT NOT NULL, audience_id TEXT NOT NULL, source_id TEXT REFERENCES managed_memories(id) ON DELETE CASCADE,
  title TEXT NOT NULL, body TEXT NOT NULL
) STRICT;
CREATE INDEX managed_audience ON managed_memories(dot_id, generation, layer, audience_id);
CREATE INDEX managed_copies ON managed_memories(source_id);
CREATE TABLE managed_memory_receipts (
  command_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, memory_id TEXT NOT NULL
) STRICT;
ALTER TABLE command_receipts ADD COLUMN managed_request_hash TEXT;
