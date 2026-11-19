// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 F 块的网页，确认搬家页（m5-spec 10.6）：关口是 confirm_move 时整页问"这是搬家"还是"不是，退出"；
// 服务端回 409 表示原来的目录上还有 OpenDots 在跑，要照实写出来；选了退出写明已经退出、不再重拉。
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { ApiRequestError } from "./api/client.ts";
import { qk } from "./api/keys.ts";
import {
  ConfirmMovePage,
  ConfirmMoveView,
  confirmMoveBody,
  confirmMoveErrorText,
  confirmMoveText,
  exitHint,
  exitSteps,
  hereText,
  moveHint,
} from "./pages/gate/ConfirmMovePage.tsx";
import { dataDirView } from "./test/fixtures.ts";
import { ssr } from "./test/ssr.ts";

const noop = () => {};
const view = (over: Partial<Parameters<typeof ConfirmMoveView>[0]> = {}) =>
  ssr()(createElement(ConfirmMoveView, { from: "/home/u/.opendots", pending: null, outcome: null, error: null, onMove: noop, onExit: noop, ...over }));

describe("文字", () => {
  it("写明从哪复制来的、两份同时用会互相破坏工作区；不知道从哪来时也说得通", () => {
    expect(confirmMoveBody("/old")).toBe("这个数据目录是从 /old 复制来的，/old 还在。两份同时用会互相破坏工作区。");
    expect(confirmMoveBody(null)).toContain("原来的目录还在");
    expect(moveHint("/old")).toContain("在 /old 里留一个标记");
    expect(moveHint(null)).toContain("在原来的目录里留一个标记");
  });

  it("“这是搬家”写明原来目录里的工作区副本会停用；退出按现在的来源写具体怎么用回原来那份（审查 F-06）", () => {
    expect(moveHint("/old")).toContain("/old 里各个工作区的副本会停用（.git 改名");
    expect(moveHint("/old")).toContain("/old 里的数据停在现在这一刻");
    expect(hereText({ path: "/mnt/new", source: "env" })).toBe("现在用的是 /mnt/new（来源：环境变量 OPENDOTS_DATA_DIR）。");
    expect(hereText({ path: "/home/u/.opendots", source: "default" })).toBe("现在用的是 /home/u/.opendots（来源：默认位置）。");
    expect(exitSteps("env", "/old")).toBe("要接着用原来那份：把环境变量 OPENDOTS_DATA_DIR 改成 /old，再启动 OpenDots。照原样再启动的话，还会停在这一页。");
    expect(exitSteps("pointer", "/old")).toContain("启动时把环境变量 OPENDOTS_DATA_DIR 设成 /old（它比网页搬家时记下的位置优先）");
    expect(exitSteps("default", null)).toContain("启动时把环境变量 OPENDOTS_DATA_DIR 设成原来的目录");
    expect(exitHint("env", "/old")).toMatch(/^什么都不改，OpenDots 退出。要接着用原来那份：/);
  });

  it("409：原来的目录上还有 OpenDots 在跑，说下一步；invalid_state 是已经不用确认了；别的错误照服务端说", () => {
    const running = confirmMoveErrorText(new ApiRequestError(409, "conflict", "有别的 OpenDots 正在用 /old"), "/old");
    expect(running).toContain("/old 上还有 OpenDots 在跑");
    expect(running).toContain("先把那边的 OpenDots 停掉");
    expect(confirmMoveErrorText(new ApiRequestError(409, "invalid_state", "现在不用确认搬家"), "/old")).toContain("已经不用确认了");
    expect(confirmMoveErrorText(new ApiRequestError(500, "internal", "坏了"), "/old")).toBeNull();
    expect(confirmMoveErrorText(null, "/old")).toBeNull();
  });
});

describe("确认搬家页", () => {
  it("两个按钮、各自的说明", () => {
    const out = view();
    expect(out).toContain(confirmMoveText.title);
    expect(out).toContain("这个数据目录是从 /home/u/.opendots 复制来的");
    expect(out).toContain(`>${confirmMoveText.move}</button>`);
    expect(out).toContain(`>${confirmMoveText.exit}</button>`);
    expect(out).toContain(exitHint(null, "/home/u/.opendots"));
    expect(out).not.toContain('disabled=""');
  });

  it("从 GET /data-dir 拿原来的目录", () => {
    const out = ssr((qc) => qc.setQueryData(qk.dataDir(), dataDirView({ gate: "confirm_move", confirmMove: { from: "/mnt/old/opendots" } })))(createElement(ConfirmMovePage));
    expect(out).toContain("这个数据目录是从 /mnt/old/opendots 复制来的，/mnt/old/opendots 还在。");
    expect(out).toContain(`现在用的是 ${dataDirView().path}（来源：`);
    expect(out).toContain(exitHint(dataDirView().source, "/mnt/old/opendots"));
  });

  it("服务端回 409：写出原来的目录上还有 OpenDots 在跑，带上服务端的说法，按钮还能点", () => {
    const out = view({ error: new ApiRequestError(409, "conflict", "有别的 OpenDots 正在用 /home/u/.opendots") });
    expect(out).toContain('role="alert"');
    expect(out).toContain("/home/u/.opendots 上还有 OpenDots 在跑，现在不能认作搬家");
    expect(out).toContain("服务端说：有别的 OpenDots 正在用 /home/u/.opendots");
    expect(out).not.toContain("conflict");
    expect(out).not.toContain('disabled=""');
  });

  it("正在确认：两个按钮都灰着", () => {
    const out = view({ pending: "move" });
    expect(out).toContain(`${confirmMoveText.moving}</button>`);
    expect(out.match(/disabled=""/g)).toHaveLength(2);
  });

  it("确认了：写正在接着启动；退出了：写已经退出、可以关掉", () => {
    expect(view({ outcome: "moved" })).toContain(confirmMoveText.moved);
    const exited = view({ outcome: "exited" });
    expect(exited).toContain("OpenDots 已退出");
    expect(exited).toContain("可以关掉这个页面了");
    const exitedEnv = view({ outcome: "exited", here: { path: "/mnt/new", source: "env" } });
    expect(exitedEnv).toContain("把环境变量 OPENDOTS_DATA_DIR 改成 /home/u/.opendots，再启动 OpenDots");
    expect(exitedEnv).toContain("还会停在这一页");
    expect(exited).not.toContain("</button>");
  });
});
