-- SPDX-License-Identifier: GPL-3.0-or-later
-- 里程碑 4：检测外部智能体条目的短命进程也经进程管理器登记（m4-spec 7.1、第 15 节第 15 条），平台崩溃后重启时按记录清理：
-- processes.owner_kind 加 'runtime'。SQLite 改不了 CHECK，照官方的办法重建表，数据原样搬过去（读模型不用重建）。
-- 字符串常量只能用单引号（DQS=0）。
CREATE TABLE processes_new (
  process_id TEXT PRIMARY KEY,
  owner_kind TEXT NOT NULL CHECK (owner_kind IN ('agent','check_run','workspace','runtime')), owner_id TEXT NOT NULL, agent_id TEXT,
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
