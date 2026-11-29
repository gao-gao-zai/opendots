// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 7 E1 块：远端动作的队列键 machine:<机器编号>（m7-spec 4.8、12.2）。
import { describe, expect, it } from "vitest";
import { MACHINE_QUEUED_EFFECT_TYPES, effectQueueKey, machineIdOfQueueKey, machineQueueKey, type EffectBody } from "../src/index.ts";

describe("按机器排队（m7-spec 4.8）", () => {
  it("machineQueueKey 和 machineIdOfQueueKey 互逆；别的队列键不是机器的", () => {
    expect(machineQueueKey("mch_1")).toBe("machine:mch_1");
    expect(machineIdOfQueueKey("machine:mch_1")).toBe("mch_1");
    for (const k of ["system", "agent:ag_1", "machine:", "machine:a:b", "workspace:machine:mch_1"]) expect(machineIdOfQueueKey(k), k).toBeNull();
    expect(() => machineQueueKey("")).toThrow();
    expect(() => machineQueueKey("a:b")).toThrow();
  });

  it("12.2 那四种动作排进 machine:<编号>；缺 machineId 直接抛错，不悄悄排进别的队列", () => {
    expect([...MACHINE_QUEUED_EFFECT_TYPES].sort()).toEqual(["machine.connect", "machine.install_sdk", "machine.probe", "project.clone"]);
    for (const type of MACHINE_QUEUED_EFFECT_TYPES) {
      // 这几种动作的 body 由 K3、C2、L1 加；这里只验排队键的规则。
      const body = { type, payload: { machineId: "mch_9" } } as unknown as EffectBody;
      expect(effectQueueKey(body, "eff_1"), type).toBe("machine:mch_9");
      expect(() => effectQueueKey({ type, payload: {} } as unknown as EffectBody, "eff_1"), type).toThrow(/machineId/);
    }
  });

  it("本机的动作照旧：system.probe 还是 system，带 workspaceId 的还是 workspace:<编号>", () => {
    expect(effectQueueKey({ type: "system.probe", payload: {} }, "eff_1")).toBe("system");
    expect(effectQueueKey({ type: "workspace.remove", payload: { workspaceId: "ws_1" } }, "eff_1")).toBe("workspace:ws_1");
  });
});
