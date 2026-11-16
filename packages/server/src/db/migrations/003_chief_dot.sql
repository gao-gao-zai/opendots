-- SPDX-License-Identifier: GPL-3.0-or-later
-- 里程碑 2（m2-spec 7.7）：总 Dot、总 Dot 下发的任务单、Dot 之间的消息、信息搜集任务。
-- 只改表结构。payload 里的新字段由 projectionOf 的 upcast 补默认值；PROJECTION_SCHEMA_VERSION 升到 2，
-- 启动时按事件重建读模型（D-129），所以这里不用 json_set 回填。
-- CHECK 改不了，要加取值的两张表（deliveries.source、requests.kind）整表重建。字符串常量只能用单引号（DQS=0）。

-- 1. Dot 的身份。总 Dot 最多一个。
ALTER TABLE dots ADD COLUMN role TEXT NOT NULL DEFAULT 'specialist' CHECK (role IN ('chief','specialist'));
CREATE UNIQUE INDEX dots_one_chief ON dots(role) WHERE role = 'chief';

-- 2. 任务单：下单的总 Dot、去重键。
ALTER TABLE work_orders ADD COLUMN issuer_dot_id TEXT;
ALTER TABLE work_orders ADD COLUMN dedupe_key TEXT;
CREATE INDEX work_orders_by_dot ON work_orders(dot_id, status);
CREATE INDEX work_orders_by_issuer ON work_orders(issuer_dot_id, status) WHERE issuer_dot_id IS NOT NULL;
CREATE INDEX work_orders_by_dedupe ON work_orders(issuer_dot_id, dedupe_key) WHERE dedupe_key IS NOT NULL;

-- 3. 投递：来源加 dot。
CREATE TABLE deliveries_m2 (
  delivery_id TEXT PRIMARY KEY, dot_id TEXT NOT NULL,
  dot_session_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('held','pending','delivered','dropped')),
  kind   TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('user','platform','agent','external','dot')),
  created_at TEXT NOT NULL, delivered_at TEXT, payload_json TEXT NOT NULL
) STRICT;
INSERT INTO deliveries_m2 (delivery_id, dot_id, dot_session_id, status, kind, source, created_at, delivered_at, payload_json)
  SELECT delivery_id, dot_id, dot_session_id, status, kind, source, created_at, delivered_at, payload_json FROM deliveries;
DROP TABLE deliveries;
ALTER TABLE deliveries_m2 RENAME TO deliveries;
CREATE INDEX deliveries_pending ON deliveries(dot_id, status, created_at);
CREATE INDEX deliveries_by_source ON deliveries(dot_id, source, created_at);   -- Dot 之间的总闸（3.5）

-- 4. 请求：种类加 dot_proposal、info_approval。
CREATE TABLE requests_m2 (
  request_id TEXT PRIMARY KEY, agent_id TEXT, dot_id TEXT,
  kind   TEXT NOT NULL CHECK (kind IN ('agent_approval','agent_question','dot_question','workspace_request','spawn_approval','command_config_approval','dot_proposal','info_approval')),
  status TEXT NOT NULL CHECK (status IN ('pending','answered','resolved','expired','cancelled')),
  response_capability TEXT NOT NULL CHECK (response_capability IN ('live','message','not_resumable','platform')),
  created_at TEXT NOT NULL, resolved_at TEXT, payload_json TEXT NOT NULL
) STRICT;
INSERT INTO requests_m2 (request_id, agent_id, dot_id, kind, status, response_capability, created_at, resolved_at, payload_json)
  SELECT request_id, agent_id, dot_id, kind, status, response_capability, created_at, resolved_at, payload_json FROM requests;
DROP TABLE requests;
ALTER TABLE requests_m2 RENAME TO requests;
CREATE INDEX requests_pending ON requests(status, created_at);

-- 5. Dot 之间的消息（3.5）。
CREATE TABLE dot_mails (
  dot_mail_id   TEXT PRIMARY KEY,
  from_dot_id   TEXT NOT NULL,
  to_dot_id     TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('help','notice')),
  work_order_id TEXT,
  created_at    TEXT NOT NULL,
  payload_json  TEXT NOT NULL
) STRICT;
CREATE INDEX dot_mails_by_pair ON dot_mails(from_dot_id, to_dot_id, created_at);   -- 限频
CREATE INDEX dot_mails_by_to ON dot_mails(to_dot_id, created_at);
CREATE INDEX dot_mails_by_work_order ON dot_mails(work_order_id) WHERE work_order_id IS NOT NULL;

-- 6. 信息搜集任务（第 4 节）。
CREATE TABLE info_tasks (
  info_task_id  TEXT PRIMARY KEY,
  dot_id        TEXT NOT NULL,
  work_order_id TEXT,
  mode   TEXT NOT NULL CHECK (mode IN ('local','web')),
  status TEXT NOT NULL CHECK (status IN ('awaiting_approval','queued','running','completed','failed','stopped','interrupted')),
  dedupe_key    TEXT,
  created_at    TEXT NOT NULL,
  started_at    TEXT,
  completed_at  TEXT,
  updated_at    TEXT NOT NULL,
  payload_json  TEXT NOT NULL
) STRICT;
CREATE INDEX info_tasks_by_status ON info_tasks(status, created_at);   -- schedule 先来先启动
CREATE INDEX info_tasks_by_dot ON info_tasks(dot_id, status);
CREATE INDEX info_tasks_by_work_order ON info_tasks(work_order_id) WHERE work_order_id IS NOT NULL;   -- 任务单结束时停下（2.4）
CREATE INDEX info_tasks_by_dedupe ON info_tasks(dot_id, dedupe_key) WHERE dedupe_key IS NOT NULL;

-- 7. Dot 消息里的状态板快照（m2-spec 3.3"读基线"）。dot_messages 没有 payload_json（message_json 只放 pi 的消息），
--    快照单放一列；M1 留下的消息为 NULL。m2-spec 7.7 写的是"board 放在 payload 里"，这张表没有 payload，见 m2-impl-notes.md。
ALTER TABLE dot_messages ADD COLUMN board_json TEXT;
