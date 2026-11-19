// SPDX-License-Identifier: GPL-3.0-or-later
// 服务的关口（m5-spec 9.9、10.8）：open、locked、confirm_move、maintenance。HTTP 的中间件（http/gate.ts）按它挡请求，
// app.ts 的启动（startLocked → unlock）、quiesce()、stop() 推动它。
//
// 关口由两样东西算出来：
// - 阶段（phase）：starting（startLocked() 到 unlock() 做完之间）、open（unlock() 做完）、quiesced（quiesce() 之后）、stopped；
// - 挡住启动第 6 步的原因（holds）：locked（口令模式还没解锁，m5-spec 9.9）、confirm_move（数据目录像是复制来的，等你确认，10.6）。
//
// starting 阶段有挡着的原因时，关口就是那个原因（confirm_move 先于 locked：先确认目录，再解锁）；没有时是 maintenance（正在启动）。
// quiesced、stopped 一律 maintenance。
import type { Gate } from "@opendots/contracts";

/** 挡住启动第 6 步的原因，排在前面的先显示。 */
export const STARTUP_HOLDS = ["confirm_move", "locked"] as const;
export type StartupHold = (typeof STARTUP_HOLDS)[number];

export type GatePhase = "starting" | "open" | "quiesced" | "stopped";

export class GateController {
  private phaseValue: GatePhase = "starting";
  private readonly holds = new Set<StartupHold>();
  private readonly listeners = new Set<(gate: Gate) => void>();

  /** 现在的关口。 */
  gate(): Gate {
    if (this.phaseValue === "open") return "open";
    if (this.phaseValue === "starting") for (const h of STARTUP_HOLDS) if (this.holds.has(h)) return h;
    return "maintenance";
  }

  phase(): GatePhase {
    return this.phaseValue;
  }

  /** 加一个挡住第 6 步的原因（只在 starting 阶段有意义）。 */
  hold(h: StartupHold): void {
    this.change(() => this.holds.add(h));
  }

  release(h: StartupHold): void {
    this.change(() => this.holds.delete(h));
  }

  isHeld(h?: StartupHold): boolean {
    return h ? this.holds.has(h) : this.holds.size > 0;
  }

  /** 第 6 步做完：打开关口。还有挡着的原因时不该调用（抛错）。 */
  open(): void {
    if (this.phaseValue !== "starting") throw new Error(`关口现在是 ${this.phaseValue}，不能打开`);
    if (this.holds.size > 0) throw new Error(`还有挡着的：${[...this.holds].join("、")}`);
    this.change(() => (this.phaseValue = "open"));
  }

  /** quiesce()：关口设为 maintenance，不再回到 open（要接着用就重启，m5-spec 10.3）。 */
  quiesce(): void {
    if (this.phaseValue === "stopped") return;
    this.change(() => (this.phaseValue = "quiesced"));
  }

  stopped(): void {
    this.change(() => (this.phaseValue = "stopped"));
  }

  /** 关口变了时调用（同步）。返回取消订阅的函数。 */
  subscribe(fn: (gate: Gate) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private change(fn: () => unknown): void {
    const before = this.gate();
    fn();
    const after = this.gate();
    if (after === before) return;
    for (const l of Array.from(this.listeners)) {
      try {
        l(after);
      } catch {
        // 监听器出错不影响关口
      }
    }
  }
}
