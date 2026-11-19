// SPDX-License-Identifier: GPL-3.0-or-later
// 密钥库锁定的系统通知（m5-spec 8.2 的"密钥库"分类，第 9.9 节）：GET /system 的 gate 从别的状态变成 locked 时，
// 交给通知器弹一次"密钥库已锁定"。打开网页时就锁着的不弹（那是打开前就有的）；断线重连回到 live 时
// api/services.ts 会重新拉 GET /system，服务以口令模式重启后就能看到。App 里挂一次。
import { useEffect } from "react";
import { useSystem } from "../api/queries.ts";
import { useServices } from "../api/services.ts";

export function useGateNotice(): void {
  const { notifier, live } = useServices();
  const system = useSystem();
  const gate = system.data ? (system.data.gate ?? "open") : undefined;
  useEffect(() => {
    if (gate === undefined || !notifier) return;
    notifier.noteGate(gate, live.lastSequence);
  }, [gate, notifier, live]);
}
