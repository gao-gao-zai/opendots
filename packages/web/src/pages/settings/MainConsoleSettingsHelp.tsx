// SPDX-License-Identifier: GPL-3.0-or-later
import { links } from "../../lib/router.ts";
export function MainConsoleSettingsHelp({ topic }: { topic: "builtin-agent" }) {
  if (topic !== "builtin-agent") return null;
  return <div className="notice"><p>在「设置 → Dot 与智能体 → 外部智能体 → 轻量助手 → 更多设置」选择供应商和模型，凭据只在密钥库填写并引用。配置完成后启用；执行能力仍取决于当前沙箱与授权。</p>
    <a className="link" href={links.settings("runtimes", "rt:builtin")}>打开轻量助手的更多设置</a></div>;
}
