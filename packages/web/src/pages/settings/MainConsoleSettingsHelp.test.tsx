// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ssr } from "../../test/ssr.ts";
import { MainConsoleSettingsHelp } from "./MainConsoleSettingsHelp.tsx";
import { MainConsoleConfigDraft } from "./MainConsoleConfigDraft.tsx";
import { links } from "../../lib/router.ts";
describe("普通聊天设置卡", () => {
  it("静态帮助无数据依赖，直接打开既有轻量助手设置", () => {
    const html = renderToStaticMarkup(<MainConsoleSettingsHelp topic="builtin-agent"/>);
    expect(html).toContain(links.settings("runtimes","rt:builtin"));
    expect(html).toContain("更多设置");
  });
  it("渲染只保留草案，不读取当前值也不批准", () => {
    const html = ssr()(<MainConsoleConfigDraft text="把全局并发改为4"/>);
    expect(html).toContain("maxConcurrentAgents");
    expect(html).toContain("核对方案差异");
    expect(html).not.toContain("本人批准并应用这一项");
    expect(html).not.toContain("本人核验密钥库口令");
  });
  it("帮助和否定不填入变更", () => {
    for(const text of ["如何配置轻量级agent？","先不改","不要把全局并发改为4"]) {
      const html = ssr()(<MainConsoleConfigDraft text={text}/>);
      expect(html).not.toContain("maxConcurrentAgents");
    }
  });
});
