// SPDX-License-Identifier: GPL-3.0-or-later
// 真模型验收脚本（e2e/real-m2-acceptance.ts 等）的 DeepSeek 密钥文件从哪来：只认 OPENDOTS_E2E_DEEPSEEK_KEY_FILE，没有默认位置。
// 只测取环境变量的纯函数和报错的话，不起脚本、不读任何密钥文件。
import { describe, expect, it } from "vitest";
import * as m2 from "../e2e/m2-acceptance/run.ts";

const { KEY_FILE_ENV, MISSING_KEY_FILE_MESSAGE, keyFileFromEnv } = m2;

describe("DeepSeek 密钥文件（OPENDOTS_E2E_DEEPSEEK_KEY_FILE）", () => {
  it("只看环境变量：设了就是它，没设、空的为 null", () => {
    expect(KEY_FILE_ENV).toBe("OPENDOTS_E2E_DEEPSEEK_KEY_FILE");
    expect(keyFileFromEnv({ OPENDOTS_E2E_DEEPSEEK_KEY_FILE: "/k/deepseek.key" })).toBe("/k/deepseek.key");
    expect(keyFileFromEnv({})).toBeNull();
    expect(keyFileFromEnv({ OPENDOTS_E2E_DEEPSEEK_KEY_FILE: "" })).toBeNull();
  });

  it("没有默认位置；没设时的报错说怎么设、怎么干跑", () => {
    expect(Object.keys(m2)).not.toContain("DEFAULT_KEY_FILE");
    expect(MISSING_KEY_FILE_MESSAGE).toContain("OPENDOTS_E2E_DEEPSEEK_KEY_FILE=<文件>");
    expect(MISSING_KEY_FILE_MESSAGE).toContain("没有默认位置");
    expect(MISSING_KEY_FILE_MESSAGE).toContain("OPENDOTS_E2E_DRY=1");
  });
});
