-- SPDX-License-Identifier: GPL-3.0-or-later
-- 审核费用独立存于请求快照；按开始时间和当时任务单归属查询，不迁移历史请求。
CREATE INDEX requests_review_by_dot_started ON requests (
  dot_id,
  json_extract(payload_json, '$.autoReview.startedAt'),
  json_extract(payload_json, '$.autoReview.usage.costUsd')
);
CREATE INDEX requests_review_by_work_order ON requests (
  json_extract(payload_json, '$.autoReview.workOrderId'),
  json_extract(payload_json, '$.autoReview.startedAt'),
  json_extract(payload_json, '$.autoReview.usage.costUsd')
);
