-- SPDX-License-Identifier: GPL-3.0-or-later
-- 目标费用包括其他 Dot 和已替换的历史单，不按当前成员或可见范围裁剪。
CREATE INDEX work_orders_by_goal ON work_orders(json_extract(payload_json, '$.managed.goalId'), work_order_id)
  WHERE json_extract(payload_json, '$.managed.goalId') IS NOT NULL;
-- 已退出和遗留的进程也参与恢复判断。
CREATE INDEX processes_by_agent ON processes(agent_id, process_id) WHERE agent_id IS NOT NULL;
