// SPDX-License-Identifier: GPL-3.0-or-later
// 顶部横幅（m7-spec 2.6 第 1 条、13.2）：有机器连不上、上面有 Agent 断线停下时，每台一条，点了去机器页。
// 重新连上后（2.7）横幅自己消失；Dot 收到的消息、机器页的"有 N 个进程没确认清掉"另有地方写。
import { useAgents } from "../api/queries.ts";
import { useMachines } from "../api/machines.ts";
import { machineBanners } from "../lib/machineRefs.ts";
import type { MachineBanner } from "../lib/machineRefs.ts";
import { links } from "../lib/router.ts";

/** 横幅本身（纯展示，测试直接渲染）。 */
export function MachineBannerView({ banners }: { banners: readonly MachineBanner[] }) {
  if (banners.length === 0) return null;
  return (
    <>
      {banners.map((b) => (
        <div key={b.machineId} className="ro-banner machine-banner" role="status">
          <span className="st st-err" aria-hidden="true" />
          <div className="ro-text">{b.text}</div>
          <a className="link small" href={links.settings("machines", b.machineId)}>
            去机器页
          </a>
        </div>
      ))}
    </>
  );
}

export function MachineLinkBanner() {
  const machines = useMachines();
  const agents = useAgents({});
  const banners = machineBanners(machines.data?.items ?? [], agents.data?.items ?? []);
  return <MachineBannerView banners={banners} />;
}
