// SPDX-License-Identifier: GPL-3.0-or-later
// 两种原生大脑共用的平台背景断言：检查可信来源、版本和内容，不忽略新增的通知。
import { expect } from "vitest";
import { REPLY_STYLE_VERSION, type DotSession } from "@opendots/contracts";
import { parseEnvelope } from "../../server/src/dot/compaction/envelope-items.ts";
import { DEFAULT_DOT_BEHAVIOR } from "../../server/src/dot/prompt.ts";

type Items = ReturnType<typeof parseEnvelope>["items"];

export function expectSkillContext(items: Items, session: Pick<DotSession, "skillSnapshot">): void {
  const notices = items.filter((item) => item.attrs.skill_context === "snapshot");
  expect(notices).toHaveLength(1);
  expect(notices[0]).toMatchObject({ source: "platform", kind: "platform_notice", attrs: { skill_context: "snapshot" } });
  if (session.skillSnapshot.length === 0) expect(notices[0]!.body).toContain("本会话没有绑定可用的平台 Skill");
  else for (const pkg of session.skillSnapshot) { expect(notices[0]!.body).toContain(pkg.skillId); expect(notices[0]!.body).toContain(pkg.contentHash); }
}

export function expectReplyStyleContext(items: Items): void {
  const rules = items.filter((item) => item.attrs.reply_style_version !== undefined);
  expect(rules).toHaveLength(1);
  expect(rules[0]).toMatchObject({ source: "platform", kind: "platform_notice", attrs: { reply_style_version: String(REPLY_STYLE_VERSION) } });
  expect(rules[0]!.body).toContain(DEFAULT_DOT_BEHAVIOR);
}
