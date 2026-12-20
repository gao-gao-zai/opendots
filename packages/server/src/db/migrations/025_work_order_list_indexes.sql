-- SPDX-License-Identifier: GPL-3.0-or-later
-- 最新任务单和单个 Dot 的任务单可按索引逆序读到 LIMIT。更新时间相同则按单号排序。
CREATE INDEX work_orders_by_updated ON work_orders(updated_at, work_order_id);
CREATE INDEX work_orders_by_dot_updated ON work_orders(dot_id, updated_at, work_order_id);
