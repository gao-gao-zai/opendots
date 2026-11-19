// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 F 块的网页，解锁卡片和只读横幅（m5-spec 9.9～9.11）：锁定时整页显示解锁卡片；口令错时按服务端回的次数、等待时间提示；
// "忘了口令"写明没有后门、要输确认文字、选新的模式；"先只看看"进只读模式，顶上一条横幅、主区的按钮输入框置灰。
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { ApiRequestError } from "./api/client.ts";
import { qk } from "./api/keys.ts";
import { gateOf, gateScreen } from "./pages/gate/gate.ts";
import { GatedMain, ResetForm, UnlockGate, attemptsLine, unlockStatus, unlockText } from "./pages/gate/UnlockGate.tsx";
import { vaultText } from "./pages/settings/vault.ts";
import { passVault } from "./test/fixtures.ts";
import { ssr } from "./test/ssr.ts";

describe("关口决定显示哪一屏", () => {
  it("锁定：解锁卡片；选了先只看看：照常显示加只读横幅；确认搬家、维护中各一页；没有 gate 的老后台当作开着", () => {
    expect(gateScreen("locked", false)).toEqual({ screen: "unlock", readOnly: false });
    expect(gateScreen("locked", true)).toEqual({ screen: "app", readOnly: true });
    expect(gateScreen("open", true)).toEqual({ screen: "app", readOnly: false });
    expect(gateScreen("confirm_move", true).screen).toBe("confirm_move");
    expect(gateScreen("maintenance", false).screen).toBe("maintenance");
    expect(gateScreen(undefined, false)).toEqual({ screen: "app", readOnly: false });
    expect(gateOf(undefined)).toBeUndefined();
    expect(gateOf({})).toBe("open");
    expect(gateOf({ gate: "locked" })).toBe("locked");
  });
});

describe("口令框下面那一行（9.10）", () => {
  it("口令错：写错了几次、还要等几秒；没错过什么都不写", () => {
    expect(attemptsLine(0, 0)).toBeNull();
    expect(attemptsLine(3, 0)).toBe("已经错了 3 次");
    expect(attemptsLine(4, 1500)).toBe("已经错了 4 次，2 秒后才能再试");
    const wrong = new ApiRequestError(403, "wrong_passphrase", "口令不对", { failedAttempts: 4, retryAfterMs: 2000 });
    expect(unlockStatus(wrong, 4, 2000)).toBe("口令不对：已经错了 4 次，2 秒后才能再试");
    expect(unlockStatus(wrong, 4, 0)).toBe("口令不对：已经错了 4 次");
    // 429：还要等就只写等多久；正在核对写稍后再试
    const busy = new ApiRequestError(429, "busy", "口令错了 5 次，8 秒后再试", { retryAfterMs: 8000, failedAttempts: 5 });
    expect(unlockStatus(busy, 5, 8000)).toBe("已经错了 5 次，8 秒后才能再试");
    expect(unlockStatus(new ApiRequestError(429, "busy", "正在核对口令", { retryAfterMs: 1000 }), 0, 0)).toBe("正在核对口令，稍后再试");
    // 别的错误照服务端的说法显示
    expect(unlockStatus(new ApiRequestError(409, "conflict", "密钥库已经解锁"), 0, 0)).toBe("error");
    expect(unlockStatus(null, 0, 0)).toBeNull();
  });
});

describe("解锁卡片", () => {
  const render = (v = passVault({ state: "locked" })) => ssr((qc) => qc.setQueryData(qk.vault(), v))(createElement(UnlockGate));

  it("口令框给密码管理器填（current-password）、解锁、忘了口令、先只看看、离线猜的说明", () => {
    const out = render();
    expect(out).toContain(unlockText.title);
    expect(out).toMatch(/<input type="password" autoComplete="current-password"/);
    expect(out).toContain(`>${unlockText.unlock}</button>`);
    expect(out).toContain(unlockText.forgot);
    expect(out).toContain(unlockText.peek);
    expect(out).toContain(vaultText.offline);
    // 口令框是空的：解锁按钮先灰着
    expect(out).toMatch(/<button type="submit" class="btn btn-primary" disabled="">解锁<\/button>/);
  });

  it("服务端说已经错了 3 次、还要等 4 秒：写出来，按钮写几秒后再试", () => {
    const out = render(passVault({ state: "locked", failedAttempts: 3, retryAfterMs: 4000 }));
    expect(out).toContain("已经错了 3 次，4 秒后才能再试");
    expect(out).toContain("4 秒后再试</button>");
  });

  it("忘了口令：没有后门、丢的只是密钥，确认文字是“放弃 N 个密钥”，能选默认或新口令", () => {
    const out = ssr()(createElement(ResetForm, { v: passVault({ state: "locked", secretCount: 5 }), onBack: () => {} }));
    expect(out).toContain("OpenDots 没有存你的口令，也没有后门。忘了口令，已保存的 5 个密钥就再也解不开");
    expect(out).toContain("别的数据（Dot、任务单、记忆、工作区）没有用口令加密，不受影响");
    expect(out).toContain("输入“放弃 5 个密钥”确认");
    expect(out).toContain("默认模式");
    expect(out).toContain("设一个新口令");
    expect(out).toMatch(/<button type="submit" class="btn btn-danger" disabled="">/);
  });
});

describe("只读模式（先只看看）", () => {
  it("顶上一条横幅带解锁按钮，页面包在 disabled 的 fieldset 里", () => {
    const out = ssr()(createElement(GatedMain, { readOnly: true, children: createElement("button", { type: "button" }, "发送") }));
    expect(out).toContain(unlockText.banner);
    expect(out).toContain('<main class="main is-readonly">');
    expect(out).toContain('<fieldset class="readonly-scope" disabled="">');
    expect(out.indexOf("readonly-scope")).toBeLessThan(out.indexOf("发送"));
  });

  it("没锁定时照常", () => {
    const out = ssr()(createElement(GatedMain, { readOnly: false, children: createElement("p", null, "x") }));
    expect(out).toBe('<main class="main"><p>x</p></main>');
  });
});
