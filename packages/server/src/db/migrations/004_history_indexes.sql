-- SPDX-License-Identifier: GPL-3.0-or-later
-- 长期运行（D-03）：读模型不裁剪（D-129、D-145），历史只会一直涨。热路径上的查询只该和"在办的"或"今天的"有关，
-- 这里补上它们要的索引列和索引。只改表结构：新列由 Projector 按 store/tables.ts 写入；PROJECTION_SCHEMA_VERSION 升到 3，
-- 启动时按事件重建读模型，所以这里不回填。字符串常量只能用单引号（DQS=0）。

-- 1. Dot 轮次按 Dot 查（日花费只看今天的、dot_status 的最近一轮）。原来 dot_turns 没有 dot_id 列，只能全表 json_extract。
--    带上主键：ORDER BY started_at, dot_turn_id 整个由索引给出，不用临时 B 树。
ALTER TABLE dot_turns ADD COLUMN dot_id TEXT;
CREATE INDEX dot_turns_by_dot ON dot_turns(dot_id, started_at, dot_turn_id);

-- 2. 信息搜集按发起的 Dot 和开始时间查（日花费只看今天开始的，m2-spec 3.7）。
CREATE INDEX info_tasks_by_dot_started ON info_tasks(dot_id, started_at);

-- 3. 任务单的建单时间：每小时下单数检查按时间取最近几张（m2-spec 3.5 防来回），按 createdAt 排序不再走 json_extract。
ALTER TABLE work_orders ADD COLUMN created_at TEXT;
CREATE INDEX work_orders_by_issuer_created ON work_orders(issuer_dot_id, created_at, work_order_id) WHERE issuer_dot_id IS NOT NULL;
-- 去重查询（同一个总 Dot、同一个 dedupeKey）按 createdAt 排：去重索引带上建单时间和主键，整个由它给出，
-- 免得查询规划器为了省掉排序改走上面那个索引、把这个总 Dot 全部的单读一遍。
DROP INDEX work_orders_by_dedupe;
CREATE INDEX work_orders_by_dedupe ON work_orders(issuer_dot_id, dedupe_key, created_at, work_order_id) WHERE dedupe_key IS NOT NULL;
-- 总 Dot 的 work_order_list 不带办理方时按状态查（默认只列没结束的，已结束的只数个数）。只放状态一列：
-- 带上 created_at 的话，按办理方和单个状态查、按建单时间排的查询会被规划器改走这里，读所有 Dot 这个状态的单。
CREATE INDEX work_orders_by_status ON work_orders(status);

-- 4. 引用原单（basedOnWorkOrderId，建单后不变，m2-spec 2.4）：原单变了，要找引用它的单让办理 Dot 的缓存失效。
ALTER TABLE work_orders ADD COLUMN based_on_work_order_id TEXT;
CREATE INDEX work_orders_by_based_on ON work_orders(based_on_work_order_id) WHERE based_on_work_order_id IS NOT NULL;

-- 5. Agent 按状态查（capabilities 数占名额的、总 Dot 的 agent_list 默认不列归档的，调度、看门狗也按状态查）。
CREATE INDEX agents_by_status ON agents(status);
-- 按任务单查的索引带上状态：同时按任务单和单个状态查（agent_list 带 workOrderId 和 status）时走这里，
-- 不会被规划器改走上面那个、把这个状态（比如 archived）的全部 Agent 读一遍。只按任务单查的照样能用（前缀）。
DROP INDEX agents_by_work_order;
CREATE INDEX agents_by_work_order ON agents(work_order_id, status);
