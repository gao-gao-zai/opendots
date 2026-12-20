-- SPDX-License-Identifier: GPL-3.0-or-later
-- Persist only the delivery identity. Never reconstruct a queue from historical events.
CREATE TABLE managed_pending (delivery_id TEXT PRIMARY KEY) STRICT;

ALTER TABLE managed_memories ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
CREATE TABLE managed_memory_history (
  memory_id TEXT NOT NULL REFERENCES managed_memories(id) ON DELETE CASCADE,
  version INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
  PRIMARY KEY (memory_id, version)
) STRICT;

-- Separate from the legacy index. Memory visibility is always checked on the primary table.
CREATE VIRTUAL TABLE managed_memory_fts USING fts5(memory_id UNINDEXED, title, body, tokenize = 'trigram');
INSERT INTO managed_memory_fts(memory_id,title,body) SELECT id,title,body FROM managed_memories;
CREATE TRIGGER managed_memory_insert AFTER INSERT ON managed_memories BEGIN
  INSERT INTO managed_memory_fts(memory_id,title,body) VALUES (new.id,new.title,new.body);
END;
CREATE TRIGGER managed_memory_remove AFTER DELETE ON managed_memories BEGIN
  DELETE FROM managed_memory_fts WHERE memory_id=old.id;
END;
CREATE TRIGGER managed_memory_edit AFTER UPDATE OF title,body ON managed_memories BEGIN
  UPDATE managed_memory_fts SET title=new.title,body=new.body WHERE memory_id=old.id;
END;
