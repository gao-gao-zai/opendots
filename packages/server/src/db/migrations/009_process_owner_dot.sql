-- SPDX-License-Identifier: GPL-3.0-or-later
-- 里程碑 5：外部大脑的 Dot 每个一个大脑进程（Codex 的 app-server、Claude 的 runner），经进程管理器登记，归属是这个 Dot
-- （m5-spec 3.1、13.4）：processes.owner_kind 加 'dot'。SQLite 改不了 CHECK，照 008 的办法整表重建，数据原样搬过去。
-- 字符串常量只能用单引号（DQS=0）。
CREATE TABLE processes_new (
  process_id TEXT PRIMARY KEY,
  owner_kind TEXT NOT NULL CHECK (owner_kind IN ('agent','check_run','workspace','runtime','dot')), owner_id TEXT NOT NULL, agent_id TEXT,
  generation INTEGER NOT NULL, pid INTEGER NOT NULL, started_at_os TEXT NOT NULL, command_line TEXT NOT NULL,
  container  TEXT NOT NULL,            -- cgroup 路径或 Job 对象名（D-138）
  status     TEXT NOT NULL CHECK (status IN ('running','exited')),
  updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL             -- 比 5.7 多出的一列：完整快照（terminateReason、exitCode 没有单独的列）
) STRICT;
INSERT INTO processes_new (process_id, owner_kind, owner_id, agent_id, generation, pid, started_at_os, command_line, container, status, updated_at, payload_json)
  SELECT process_id, owner_kind, owner_id, agent_id, generation, pid, started_at_os, command_line, container, status, updated_at, payload_json FROM processes;
DROP TABLE processes;
ALTER TABLE processes_new RENAME TO processes;
