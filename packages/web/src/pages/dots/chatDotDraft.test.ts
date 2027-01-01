// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { chatDotDraft } from "./chatDotDraft.ts";

describe("chatDotDraft", () => {
  it.each([
    ["帮我建一个dot用于开发opendots", { name: "opendots 开发", charter: "开发opendots" }],
    ["请帮我创建一个 Dot，用于开发 OpenDots。", { name: "OpenDots 开发", charter: "开发 OpenDots" }],
    ["麻烦你为我新建个专业 DOT，负责开发 OpenDots 项目！", { name: "OpenDots 开发", charter: "开发 OpenDots 项目" }],
    ["为我新建一个 Dot，命名为 OpenDots 开发，专门用于 OpenDots 项目的开发、调试、测试和维护。",
      { name: "OpenDots 开发", charter: "OpenDots 项目的开发、调试、测试和维护" }],
    ["创建一个 Dot，叫作开发助手，主要负责开发、调试和维护 OpenDots", { name: "开发助手", charter: "开发、调试和维护 OpenDots" }],
    ["帮我新建一个 Dot，命名为开发助手", { name: "开发助手", charter: "" }],
    ["给我添加一个 Dot，用来整理项目资料", { name: "", charter: "整理项目资料" }],
    ["建立一个 Dot", { name: "", charter: "" }],
    ["  帮我建一个dot用于开发opendots。  ", { name: "opendots 开发", charter: "开发opendots" }],
  ] as const)("提取可编辑名称和用途：%s", (text, expected) => {
    expect(chatDotDraft(text)).toEqual(expected);
    expect(Object.keys(chatDotDraft(text)!).sort()).toEqual(["charter", "name"]);
  });

  it.each([
    "", "你好", "帮我开发 OpenDots", "帮我新建一个总 Dot", "新建一个 dotnet 项目",
    "怎么创建一个 Dot", "能否帮我创建一个 Dot", "帮我创建一个 Dot 可以吗？", "创建一个 Dot 好么", "创建一个 Dot 呢",
    "如果帮我建一个 Dot 用于开发 OpenDots", "例如帮我建一个dot用于开发opendots", "他说帮我建一个 Dot",
    "解释下面这句话：帮我建一个 Dot", "“帮我建一个dot用于开发opendots”", "`帮我建一个dot用于开发opendots`",
    "帮我建一个 Dot\n用于开发 OpenDots", "帮我建一个 Dot; 然后运行测试",
    "不要帮我建一个 Dot", "先不创建一个 Dot", "不用建一个 Dot", "别帮我创建一个 Dot",
    "帮我建一个 Dot，然后部署 OpenDots", "帮我建一个 Dot 并启动开发任务", "帮我建一个 Dot，同时删除旧 Dot",
    "帮我建一个 Dot，用于开发 OpenDots，执行测试", "帮我建一个 Dot，用于开发 OpenDots 并运行测试",
    "帮我建一个 Dot 用于开发 OpenDots 再部署", "帮我建一个 Dot 用于开发 OpenDots 和删除旧项目",
    "帮我建一个 Dot，命名为助手，然后部署", "帮我建一个 Dot，命名为助手并执行测试",
    "帮我创建一个 Dot 按钮", "创建 Dot 的接口", "帮我建一个 Dot 页面，用于开发 OpenDots",
    "帮我建一个 Dot 功能", "帮我建一个 Dot，用于开发 OpenDots，权限为 full_access",
    "帮我建一个 Dot，用于开发 OpenDots 并授予全部权限", "创建一个 Dot，命名为开发助手。运行测试",
    "创建一个 Dot，命名为助手用于开发 OpenDots", "帮我建一个 Dot，用于", "帮我建一个 Dot，命名为",
  ])("不从疑问、材料或复合操作中提取创建请求：%s", text => {
    expect(chatDotDraft(text)).toBeNull();
  });

  it("不从用途猜测项目编号、权限、模型或其他配置", () => {
    expect(chatDotDraft("帮我建一个 Dot，专门用于 OpenDots 项目的开发、调试、测试和维护")).toEqual({
      name: "", charter: "OpenDots 项目的开发、调试、测试和维护",
    });
  });

  it("拒绝超长输入和名称", () => {
    expect(chatDotDraft("创建一个 Dot，用于" + "开发".repeat(800))).toBeNull();
    expect(chatDotDraft("创建一个 Dot，命名为" + "名".repeat(101))).toBeNull();
  });
});
