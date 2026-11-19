-- SPDX-License-Identifier: GPL-3.0-or-later
-- 里程碑 5：外部程序的令牌（m5-spec 5、13.4）。api_tokens 是读模型（api_token.updated 投影），按令牌的哈希查；
-- 令牌原文从不落库。字符串常量只能用单引号（DQS=0）。
CREATE TABLE api_tokens (
  token_id     TEXT PRIMARY KEY,
  token_hash   TEXT UNIQUE,   -- 领取前为空
  status       TEXT NOT NULL CHECK (status IN ('pending','active','revoked')),
  payload_json TEXT NOT NULL
) STRICT;
-- 最后使用时间：请求时写，不走事件。不是投影，重建读模型时不清（和 web_sessions 一样）。
CREATE TABLE api_token_usage (token_id TEXT PRIMARY KEY, last_used_at TEXT NOT NULL) STRICT;
