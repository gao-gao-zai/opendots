-- SPDX-License-Identifier: GPL-3.0-or-later
-- 一次性确认随命令事务消费。主控重启后不恢复短期读取/提议权限。
CREATE TABLE config_changes (
  id TEXT PRIMARY KEY,
  proposal TEXT NOT NULL,
  decision TEXT CHECK (decision IN ('approved','rejected','conflict')),
  decided_at INTEGER
) STRICT;
CREATE INDEX config_dot_version ON events(stream_id, sequence DESC) WHERE event_type = 'dot.updated';
CREATE INDEX config_settings_version ON events(sequence DESC) WHERE event_type = 'settings.updated';
