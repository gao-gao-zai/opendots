// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 表单里"能在哪些服务器上派电脑任务"（m7-spec 11.1、13.2）：和"允许电脑任务"放在一起，只有你在网页上能改
// （外部程序的令牌改不了，core 的 dot.update 拒绝）。新建 Dot 时没有这一项（core 建成空的），建好后在设置 → Dot 里选。
import { useMachines } from "../../api/machines.ts";
import { PickRow } from "../../components/fields.tsx";
import { links } from "../../lib/router.ts";
import { hostMachineChoices, toggleHostMachine } from "./dotForm.ts";

export const hostMachinesText = {
  intro: "默认只在本机派电脑任务。勾上的服务器上也能派：电脑任务会在服务器上以你的账号运行；没有沙箱的服务器上只能完全访问、每次要你批准。只能在网页上改。",
  creating: "默认只在本机派电脑任务。要在 SSH 服务器上派，建好以后在设置 → Dot 里选服务器。",
  loading: "正在读取登记的服务器…",
} as const;

export function HostMachinePicks({ editing, selected, onChange }: { editing: boolean; selected: readonly string[]; onChange: (ids: string[]) => void }) {
  const machines = useMachines();
  if (!editing) {
    return (
      <div className="set-row set-row-note">
        <p className="muted small">{hostMachinesText.creating}</p>
      </div>
    );
  }
  const choices = hostMachineChoices(machines.data?.items ?? [], selected);
  return (
    <>
      <div className="set-row set-row-note">
        <p className="muted small">{hostMachinesText.intro}</p>
      </div>
      {choices.map((c) => (
        <PickRow key={c.id} label={c.label} hint={c.hint} monoHint={!c.stale} checked={c.checked} onChange={(on) => onChange(toggleHostMachine(selected, c.id, on))} />
      ))}
      {machines.isPending && (
        <div className="set-row">
          <span className="muted">{hostMachinesText.loading}</span>
        </div>
      )}
      {!machines.isPending && choices.length === 0 && (
        <div className="set-row">
          <span className="muted">
            还没有登记服务器，到 <a href={links.settings("machines")}>设置 → 机器</a> 添加。
          </span>
        </div>
      )}
    </>
  );
}
