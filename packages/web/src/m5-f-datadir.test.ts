// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 F 块的网页，设置 → 数据目录（m5-spec 第 10 节、11.2）：路径、来源、主密钥的位置、各部分大小；"搬到别的位置"对话框
// （填路径 → 检查结果，问题和警告逐条列出、警告逐条勾选 → 正在跑的 Agent 和 Dot → 开始 → 进度条）；旧目录和"删除"按钮。
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { createApiClient } from "./api/client.ts";
import { dataDirCalls } from "./api/dataDir.ts";
import type { ActiveRelocation } from "./api/dataDir.ts";
import { qk } from "./api/keys.ts";
import {
  canCancel,
  canProceed,
  dataDirText,
  lastRelocationText,
  partLabel,
  progressPercent,
  progressText,
  copyNoteText,
  runningText,
  sourceText,
  spaceText,
} from "./pages/settings/dataDir.ts";
import { CheckResultView, DataDirSettings, RelocateDialog, RelocationProgress, moveBlocked } from "./pages/settings/DataDirSettings.tsx";
import { dataDirCheck, dataDirView } from "./test/fixtures.ts";
import { ssr } from "./test/ssr.ts";

const warn = (code: string, message: string) => ({ code, message });
const active = (over: Partial<ActiveRelocation> = {}): ActiveRelocation => ({
  active: true,
  moveId: "move_1",
  from: "/home/u/.opendots",
  to: "/data/opendots",
  phase: "copying",
  copiedBytes: 536_870_912,
  totalBytes: 1_073_741_824,
  error: null,
  ...over,
});

describe("纯逻辑", () => {
  it("来源：环境变量的提醒搬完要改；指针、默认不用", () => {
    expect(sourceText("env").note).toContain("搬完要把这个环境变量改成新位置");
    expect(sourceText("pointer")).toEqual({ label: "网页上搬家时记下的位置", note: null });
    expect(sourceText("default").label).toBe("默认位置");
    expect(partLabel("opendots.db")).toBe("数据库");
    expect(partLabel("worktrees")).toBe("工作区");
    expect(partLabel("something-new")).toBe("something-new");
    // 照服务端实际建的目录写（审查 F-09）：外部智能体在 acp/，没有 runtimes/
    expect(partLabel("acp")).toBe("外部智能体");
    expect(partLabel("runtimes")).toBe("runtimes");
    expect(partLabel("reports")).toBe("汇报");
    expect(partLabel("claude-sdk")).toBe("Claude 组件");
    for (const n of ["bin", "empty-hooks", "instance.lock"]) expect(partLabel(n)).toMatch(/^其他/);
    expect(partLabel("opendots.db-wal")).toContain("数据库");
  });

  it("检查通过、警告都勾了才能往下走；有问题的不行", () => {
    const w = dataDirCheck({ warnings: [warn("sync_folder", "在同步目录里"), warn("env_source", "环境变量")] });
    expect(canProceed(w, new Set())).toBe(false);
    expect(canProceed(w, new Set(["sync_folder"]))).toBe(false);
    expect(canProceed(w, new Set(["sync_folder", "env_source"]))).toBe(true);
    expect(canProceed(dataDirCheck({ ok: false, problems: [warn("not_empty", "里面有东西")] }), new Set())).toBe(false);
    expect(canProceed(null, new Set())).toBe(false);
    expect(spaceText({ requiredBytes: 2 * 1024 ** 3, freeBytes: 50 * 1024 ** 3 })).toBe("要 2.0 GB，剩 50.0 GB");
    expect(spaceText({ requiredBytes: 1024, freeBytes: null })).toContain("查不到剩余空间");
    expect(runningText({ agents: 2, dots: 1 })).toBe("正在跑的 Agent 2 个、正在处理消息的 Dot 1 个。");
    expect(runningText({ agents: 0, dots: 0 })).toContain("现在没有正在跑的");
  });

  it("进度：复制、核对各按字节，停下时 0，核对以后满，没搬成不画；停下、复制、核对时能取消", () => {
    expect(progressPercent(active())).toBe(50);
    expect(progressText(active())).toBe("正在复制：512 MB / 1.0 GB");
    expect(progressPercent(active({ phase: "quiescing" }))).toBe(0);
    // 核对按服务端报的核对过的字节数，不一进核对就停在 100%（审查 F-14）
    expect(progressPercent(active({ phase: "verifying", copiedBytes: 256 * 1024 * 1024 }))).toBe(25);
    expect(progressText(active({ phase: "verifying", copiedBytes: 256 * 1024 * 1024 }))).toBe("正在核对：256 MB / 1.0 GB");
    expect(progressPercent(active({ phase: "switching" }))).toBe(100);
    for (const phase of ["failed", "crashed", "exiting"] as const) expect(progressPercent(active({ phase }))).toBeNull();
    expect(progressPercent(active({ totalBytes: 0, copiedBytes: 0 }))).toBe(0);
    expect(progressText(active({ phase: "restarting" }))).toBe("正在用新位置重启");
    expect(canCancel("copying")).toBe(true);
    expect(canCancel("verifying")).toBe(true);
    expect(canCancel("switching")).toBe(false);
    expect(canCancel("restarting")).toBe(false);
  });

  it("上次搬家：搬过来了、没搬成（写原因，现在的数据目录没被改过）、还没做完", () => {
    const base = { active: false as const, moveId: "m", from: "/old", to: "/new", reason: null, updatedAt: "2026-11-19T01:00:00.000Z" };
    expect(lastRelocationText({ ...base, state: "done" }, "/new")).toBe("从 /old 搬到了这里。");
    const failed = lastRelocationText({ ...base, state: "failed", reason: "核对没过：worktrees/a 变了" }, "/old");
    expect(failed).toContain("没搬成：核对没过");
    // “旧目录”留给搬走以后留下的目录；这里写现在的数据目录和路径（审查 F-14）
    expect(failed).toContain("现在的数据目录 /old 没被改过");
    expect(failed).not.toContain("旧目录");
    expect(copyNoteText("/home/u/.opendots")).toContain("取消后在原地重启，现在的数据目录 /home/u/.opendots 没被改过");
    expect(lastRelocationText({ ...base, state: "switched" }, "/new")).toContain("下次启动时会补完");
  });
});

describe("请求", () => {
  it("检查、开始搬、取消、删旧目录：不是命令，不带 commandId", async () => {
    const calls: { url: string; method: string; body: unknown }[] = [];
    const fetch = (async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null });
      return new Response("{}", { status: 202, headers: { "content-type": "application/json" } });
    }) as typeof globalThis.fetch;
    const api = createApiClient({ fetch });
    await dataDirCalls.check(api, "/data/opendots");
    await dataDirCalls.relocate(api, "/data/opendots", ["sync_folder"]);
    await dataDirCalls.cancel(api);
    await dataDirCalls.deletePrevious(api, "move_a/b");
    await dataDirCalls.confirmMove(api, true);
    expect(calls).toEqual([
      { url: "/api/v1/data-dir/check", method: "POST", body: { target: "/data/opendots" } },
      { url: "/api/v1/data-dir/relocate", method: "POST", body: { target: "/data/opendots", acceptWarnings: ["sync_folder"] } },
      { url: "/api/v1/data-dir/relocate/cancel", method: "POST", body: {} },
      { url: "/api/v1/data-dir/previous/move_a%2Fb/delete", method: "POST", body: {} },
      { url: "/api/v1/data-dir/confirm-move", method: "POST", body: { moved: true } },
    ]);
  });
});

describe("设置 → 数据目录", () => {
  const render = (v = dataDirView()) => ssr((qc) => qc.setQueryData(qk.dataDir(), v))(createElement(DataDirSettings));

  it("路径、来源、主密钥位置、各部分大小、搬家按钮", () => {
    const out = render();
    expect(out).toContain("<code>/home/u/.opendots</code>");
    expect(out).toContain("默认位置");
    expect(out).toContain("<code>/home/u/.config/opendots/master.key</code>");
    expect(out).toContain("1.2 GB，18,342 个文件");
    expect(out).toContain("工作区");
    expect(out).toContain("数据库");
    expect(out).toMatch(/<button[^>]*>搬到别的位置<\/button>/);
    expect(out).not.toMatch(/<button[^>]*disabled=""[^>]*>搬到别的位置<\/button>/);
  });

  it("旧目录：每个带删除按钮，写明工作区已经停用；已经不在的写出来", () => {
    const out = render(
      dataDirView({
        previous: [
          { moveId: "move_1", path: "/old/opendots", movedAt: "2026-11-18T01:00:00.000Z", exists: true, bytes: 1024 ** 3 },
          { moveId: "move_2", path: "/older/opendots", movedAt: "2026-11-10T01:00:00.000Z", exists: false, bytes: null },
        ],
      }),
    );
    expect(out).toContain(dataDirText.previousNote);
    expect(out).toContain("<code>/old/opendots</code>");
    expect(out).toContain("1.0 GB");
    expect(out).toContain("已经不在了");
    expect(out.match(/class="btn btn-sm">删除<\/button>/g)).toHaveLength(2);
    expect(out).not.toContain("move_1");
  });

  it("上次没搬成写原因；正在搬时显示进度条、按钮灰着", () => {
    const failed = render(
      dataDirView({ relocation: { active: false, moveId: "m", from: "/home/u/.opendots", to: "/data/x", state: "failed", reason: "你取消了", updatedAt: "2026-11-19T01:00:00.000Z" } }),
    );
    expect(failed).toContain("上次搬到 /data/x 没搬成：你取消了");
    const moving = render(dataDirView({ relocation: active() }));
    expect(moving).toContain('role="progressbar"');
    expect(moving).toContain("50%");
    expect(moving).toMatch(/<button[^>]*disabled=""[^>]*>搬到别的位置<\/button>/);
    expect(moveBlocked(dataDirView({ relocationEnabled: false }), "open")).toContain("没有开数据目录搬家");
    expect(moveBlocked(dataDirView(), "locked")).toContain("先解锁");
    expect(moveBlocked(dataDirView(), "open")).toBeNull();
  });
});

describe("搬到别的位置的对话框", () => {
  it("第一步：填路径，写现在多大", () => {
    const out = ssr()(createElement(RelocateDialog, { view: dataDirView(), onClose: () => {} }));
    expect(out).toContain("新位置（绝对路径）");
    expect(out).toContain("现在的数据目录是 <code>/home/u/.opendots</code>，1.2 GB");
    expect(out).toMatch(/<button[^>]*disabled=""[^>]*>检查<\/button>/);
  });

  it("检查结果：问题逐条列出不能往下走；警告逐条勾选；空间", () => {
    const result = dataDirCheck({
      ok: false,
      problems: [warn("not_empty", "目标 /data/opendots 已经存在，而且里面有东西。"), warn("inside_project", "目标在项目 /src/app 里面。")],
      warnings: [warn("sync_folder", "目标在同步目录（OneDrive）里。同步软件会锁文件、改文件，SQLite 可能损坏。")],
    });
    const out = ssr()(createElement(RelocateDialog, { view: dataDirView(), onClose: () => {}, initial: { step: "check", target: result.target, result } }));
    expect(out).toContain("不能搬到这里：");
    expect(out).toContain("里面有东西");
    expect(out).toContain("目标在项目 /src/app 里面");
    expect(out).toContain('<input type="checkbox"/>');
    expect(out).toContain("同步软件会锁文件");
    expect(out).toContain("要 1.8 GB，剩 50.0 GB");
    expect(out).toMatch(/<button[^>]*disabled=""[^>]*>下一步<\/button>/);
    // 检查不过时也能直接退出，不用按 Esc 或者退回第一步（审查 F-08）
    expect(out).toMatch(/<button[^>]*>取消<\/button>/);
    // 不出现程序用的代号
    expect(out).not.toContain("not_empty");
    expect(out).not.toContain("sync_folder");
  });

  it("勾了的警告打上勾", () => {
    const result = dataDirCheck({ warnings: [warn("sync_folder", "在同步目录里"), warn("long_path", "路径会超过 260 个字符")] });
    const out = ssr()(createElement(CheckResultView, { result, accepted: new Set(["sync_folder"]), onToggle: () => {} }));
    expect(out).toContain("能搬，但这些要你逐条确认：");
    expect(out.match(/<input type="checkbox" checked=""\/>/g)).toHaveLength(1);
  });

  it("确认：正在跑的 Agent 和 Dot、搬家像一次重启、开始搬", () => {
    const result = dataDirCheck();
    const out = ssr()(createElement(RelocateDialog, { view: dataDirView(), onClose: () => {}, initial: { step: "confirm", target: result.target, result } }));
    expect(out).toContain("正在跑的 Agent 2 个、正在处理消息的 Dot 1 个。");
    expect(out).toContain(dataDirText.restartNote);
    // 照实说：Agent 停下记为"已中断"，由 Dot 决定接着做，不会自己续跑（design 8.2）
    expect(dataDirText.restartNote).toContain("正在跑的 Agent 会停下，记为“已中断”，搬完后 Dot 会收到通知，由它决定让哪些接着做");
    expect(dataDirText.restartNote).not.toContain("搬完接着跑");
    expect(out).toContain(">开始搬</button>");
    // 确认这一步也有“取消”（审查 F-08）
    expect(out).toMatch(/<button[^>]*>取消<\/button>/);
  });

  it("确认那一步的个数用 GET /data-dir 最新的那份，不用打开设置页时的旧数（审查 F-13）", () => {
    const result = dataDirCheck();
    const fresh = dataDirView({ running: { agents: 5, dots: 0 } });
    const out = ssr((qc) => qc.setQueryData(qk.dataDir(), fresh))(
      createElement(RelocateDialog, { view: dataDirView(), onClose: () => {}, initial: { step: "confirm", target: result.target, result } }),
    );
    expect(out).toContain("正在跑的 Agent 5 个、正在处理消息的 Dot 0 个。");
    expect(out).not.toContain("Agent 2 个");
  });

  it("进度：从哪到哪、百分比、阶段、复制时能取消", () => {
    const out = ssr()(createElement(RelocationProgress, { r: active() }));
    expect(out).toContain("<code>/home/u/.opendots</code>");
    expect(out).toContain("<code>/data/opendots</code>");
    expect(out).toContain('style="width:50%"');
    expect(out).toContain("正在复制：512 MB / 1.0 GB");
    expect(out).toContain(">取消搬家</button>");
    const late = ssr()(createElement(RelocationProgress, { r: active({ phase: "switching" }) }));
    expect(late).not.toContain("取消搬家");
    expect(late).toContain("会自动重连");
  });
});
