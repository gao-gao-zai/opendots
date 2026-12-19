// SPDX-License-Identifier: GPL-3.0-or-later
// 场景：探测 Codex（4.4）。启动时的探测结果进读模型：可选模型出现在 Dot 的 capabilities 和 /system 里；
// 没登录、版本和测试过的不同各发一次通知，再探测、重启都不重复发；改了 codex 的设置会重新探测。
import { afterEach, expect, test } from "vitest";
import { versionMessage } from "@opendots/adapter-codex";
import type { DriverProbe } from "@opendots/contracts";
import { Scenario } from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const VM = versionMessage("0.170.0")!;

function probeResult(loggedIn: boolean): DriverProbe {
  return {
    version: "0.170.0",
    loggedIn,
    models: ["gpt-6-luna", "gpt-6-sol"],
    windowsSandbox: null,
    message: loggedIn ? VM : `${VM}；Codex 没有登录，请在终端里运行 codex login`,
    versionMessage: VM,
  };
}

function notes(sc: Scenario, kind: string) {
  return sc.find("notifications", {}).filter((n) => n.kind === kind);
}

test("探测结果：可选模型、没登录和版本通知（去重）、改设置重新探测", async () => {
  let loggedIn = false;
  let probes = 0;
  const fakeCodex = { probe: () => (probes++, probeResult(loggedIn)) };
  s = await Scenario.create({ fakeCodex });
  const sc = s;
  await sc.waitFor("启动时的探测", () => sc.app.store.system()?.codex.version === "0.170.0");
  await sc.settle();

  expect(sc.app.store.system()?.codex).toMatchObject({ loggedIn: false, models: ["gpt-6-luna", "gpt-6-sol"] });
  expect(notes(sc, "codex_login_required")).toHaveLength(1);
  expect(notes(sc, "driver_version")).toMatchObject([{ title: "Codex 版本 0.170.0", body: VM }]);
  const info = await sc.app.systemInfo();
  expect(info.codex.models).toEqual(["gpt-6-luna", "gpt-6-sol"]);

  // Dot 的 capabilities（第 4 版会话，m4-spec 7.3）：Codex 没登录就不给派，末尾写明原因
  const cap = await sc.dotTool<{ text: string }>("capabilities", {});
  expect(cap.text).toContain("外部智能体「codex」需要登录或配置密钥");
  expect(cap.text).toContain("Codex 没有登录，请在终端里运行 codex login");

  // 改了 codex 的位置：重新探测；还是没登录、版本没变，不重复发通知
  const before = probes;
  await sc.run("user", { type: "settings.update", payload: { patch: { codex: { binary: "/opt/codex-new" } } } });
  await sc.settle();
  expect(probes).toBe(before + 1);
  expect(notes(sc, "codex_login_required")).toHaveLength(1);
  expect(notes(sc, "driver_version")).toHaveLength(1);
  // 和 Codex 无关的设置不触发探测
  await sc.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: 3 } } });
  await sc.settle();
  expect(probes).toBe(before + 1);

  // 登录了再掉线：再发一次
  loggedIn = true;
  await sc.run("user", { type: "settings.update", payload: { patch: { codex: { codexHome: null, binary: null } } } });
  await sc.settle();
  expect(sc.app.store.system()?.codex.loggedIn).toBe(true);
  loggedIn = false;
  await sc.run("user", { type: "settings.update", payload: { patch: { codex: { binary: "/opt/codex-new" } } } });
  await sc.settle();
  expect(notes(sc, "codex_login_required")).toHaveLength(2);

  // 重启：探测结果和上次一样，不再发通知
  const n = probes;
  s = await sc.restart({ fakeCodex });
  const sc2 = s;
  await sc2.waitFor("重启后的探测", () => probes > n);
  await sc2.settle();
  expect(notes(sc2, "codex_login_required")).toHaveLength(2);
  expect(notes(sc2, "driver_version")).toHaveLength(1);
});

test("探测本身出错：只更新提示，不拿 null 冲掉已知的版本和登录状态，恢复后不重复发通知", async () => {
  let broken = false;
  let probes = 0;
  const fakeCodex = {
    probe: () => {
      probes++;
      if (broken) throw new Error("app-server 没有响应");
      return probeResult(false);
    },
  };
  s = await Scenario.create({ fakeCodex });
  const sc = s;
  await sc.waitFor("启动时的探测", () => sc.app.store.system()?.codex.version === "0.170.0");
  await sc.settle();
  broken = true;
  const before = probes;
  await sc.run("user", { type: "settings.update", payload: { patch: { codex: { binary: "/opt/codex-broken" } } } });
  await sc.settle();
  expect(probes).toBe(before + 1);
  expect(sc.app.store.system()?.codex).toMatchObject({ version: "0.170.0", loggedIn: false, models: ["gpt-6-luna", "gpt-6-sol"], message: "探测失败：app-server 没有响应" });
  broken = false;
  await sc.run("user", { type: "settings.update", payload: { patch: { codex: { binary: null } } } });
  await sc.settle();
  expect(notes(sc, "codex_login_required")).toHaveLength(1);
  expect(notes(sc, "driver_version")).toHaveLength(1);
});
