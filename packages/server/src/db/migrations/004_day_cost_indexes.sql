-- SPDX-License-Identifier: GPL-3.0-or-later
-- 日花费（m1-spec 3.7，m2-spec 3.7）按天只读那一天的：core 的 dotCostOnDay 从新到旧分批取一个 Dot 的会话、
-- 每个会话的轮次、它的信息搜集任务，取到那一天之前的就停。schedule 每条命令都可能算一次，DotRuntime 每次请求前算一次，
-- 不能随历史变慢。排序是"开始时间 + 主键"同方向（store/where.ts 的 orderSql），索引带上主键，LIMIT 才能直接从索引尾部取。
-- 只加索引，不改列，读模型不用重建。

-- 1. 一个 Dot 的会话，按开始时间。
CREATE INDEX dot_sessions_by_dot ON dot_sessions(dot_id, started_at, dot_session_id);

-- 2. 一个会话的轮次，按开始时间（001 的 dot_turns_by_session 没有主键这一列，排序时还要临时排一遍）。
CREATE INDEX dot_turns_by_session_started ON dot_turns(dot_session_id, started_at, dot_turn_id);

-- 3. 一个 Dot 的信息搜集任务，按开始时间（没开始的 started_at 是 NULL，从新到旧排在最后）。
CREATE INDEX info_tasks_by_dot_started ON info_tasks(dot_id, started_at, info_task_id);
