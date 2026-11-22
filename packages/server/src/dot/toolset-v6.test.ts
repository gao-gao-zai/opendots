// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { dotToolJsonSchemasV6 } from "@opendots/contracts";

it("V7 上线后两个角色的完整 V6 工具定义逐字节冻结", () => {
  // 开工前从 HEAD=5ccbc04 的原始工具表生成。
  const expected = {chief:"fc9ee18105ad67c60d50bfba967749fcd770509890c2c9da46feb6f98ecab84f",specialist:"c475a4a84e75e188f587a84cf961127c11a886d2dd3ad7cac318dd9cb76f1486"};
  for (const role of ["chief", "specialist"] as const) expect(createHash("sha256").update(JSON.stringify(dotToolJsonSchemasV6(role))).digest("hex")).toBe(expected[role]);
});
