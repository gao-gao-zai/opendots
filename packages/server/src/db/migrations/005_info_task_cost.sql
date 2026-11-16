-- SPDX-License-Identifier: GPL-3.0-or-later
-- 日花费只对花费求和（m2-spec 3.7，第三轮审查 storage-1）：日花费原来把今天开始的信息搜集整行读出来做 JSON 解析，只为把
-- usage.costUsd 加起来；已完成的带着结果全文（最多 20 万字），schedule 在"到上限、没暂停、有排着的任务"时每条命令都要算一遍。
-- 现在 core 的 StateView.sum 只读花费那一列。只改表结构：新列由 Projector 按 store/tables.ts 写入；
-- PROJECTION_SCHEMA_VERSION 升到 4，启动时按事件重建读模型，所以这里不回填（照 004 的做法）。字符串常量只能用单引号（DQS=0）。

-- 1. 信息搜集的花费（usage.costUsd）单放一列。dot_turns 的 cost_usd 列在 001 就有。
ALTER TABLE info_tasks ADD COLUMN cost_usd REAL;

-- 2. 按 Dot 和开始时间的索引带上花费，成了日花费求和的覆盖索引：只读索引，不读表里的行。
--    ADD COLUMN 加的列排在 payload_json 后面，回表读它要先走完结果全文占的溢出页，所以一定要放进索引。
--    前两列不变，原来按 (dot_id, started_at) 查的照样能用。
DROP INDEX info_tasks_by_dot_started;
CREATE INDEX info_tasks_by_dot_started ON info_tasks(dot_id, started_at, cost_usd);
