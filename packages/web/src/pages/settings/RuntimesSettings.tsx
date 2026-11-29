// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 外部智能体（m4-spec 11.2 第一条，取代原来的"系统和 Codex"）：
// 最上面是默认外部智能体（settings.agents.defaultRuntime），然后每个条目一张卡片（RuntimeCard），
// 底下"从注册表添加""填本地命令"两个按钮，在右边的抽屉里打开（#/settings/runtimes/registry、…/local）。
// 抽屉一律浮在设置内容上面（宽屏也不把主栏推开：卡片挤到四百多像素宽就乱了）。
import { useCallback, useEffect, useId, useState } from "react";
import type { AgentRuntime, MachineView, Settings } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useMachines } from "../../api/machines.ts";
import { useDots, useSettings, useSystem } from "../../api/queries.ts";
import { useRuntimes } from "../../api/runtimes.ts";
import { ButtonLink } from "../../components/Button.tsx";
import { Drawer, DrawerPanel } from "../../components/Drawer.tsx";
import { FormRows, SelectRow } from "../../components/fields.tsx";
import { Section } from "../../components/Layout.tsx";
import { StatusDot } from "../../components/Status.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { rtText } from "../../i18n/zh.ts";
import { runtimeGroups, runtimesOnMachine } from "../../lib/machineRefs.ts";
import type { RuntimeGroup } from "../../lib/machineRefs.ts";
import { links, navigate } from "../../lib/router.ts";
import { LocalRuntimeForm, RegistryList } from "./RuntimeAdd.tsx";
import { RuntimeCard } from "./RuntimeCard.tsx";
import type { RuntimeCardEnv } from "./RuntimeCard.tsx";
import { linkKind, linkText } from "./machines.ts";
import { remoteRtText } from "./remoteRuntime.ts";
import { defaultRuntimeOptions, errorMessage, knownSecretNames } from "./runtimeForm.ts";

/** 抽屉里能打开的两样（路由的 itemId）。 */
export type RuntimeDrawerItem = "registry" | "local";

export function runtimeDrawerItem(itemId: string | null): RuntimeDrawerItem | null {
  return itemId === "registry" || itemId === "local" ? itemId : null;
}

/** 默认外部智能体：只列启用、可用的，选了马上保存（PATCH /settings 的 agents 整段），名字旁边短暂写"已保存"。 */
function DefaultRuntimeRow({ runtimes, settings }: { runtimes: readonly AgentRuntime[]; settings: Settings }) {
  const [saved, setSaved] = useState(0);
  const save = useCommand((id: string) => commands.settingsUpdate({ agents: { ...settings.agents, defaultRuntime: id } }), {
    invalidate: () => [qk.settings()],
    onSuccess: () => setSaved((n) => n + 1),
  });
  const [showSaved, setShowSaved] = useState(false);
  useEffect(() => {
    if (saved === 0) return;
    setShowSaved(true);
    const h = window.setTimeout(() => setShowSaved(false), 2_000);
    return () => window.clearTimeout(h);
  }, [saved]);
  const current = settings.agents.defaultRuntime;
  return (
    <FormRows className="rt-default">
      <SelectRow
        label={
          <>
            {rtText.defaultRuntime}
            {showSaved && (
              <span className="rt-saved" role="status">
                {rtText.saved}
              </span>
            )}
          </>
        }
        ariaLabel={rtText.defaultRuntime}
        hint={rtText.defaultRuntimeHint}
        value={current}
        options={defaultRuntimeOptions(runtimes, current)}
        disabled={save.isPending}
        error={save.error ? errorMessage(save.error) : undefined}
        onChange={(id) => {
          if (id !== current) save.mutate(id);
        }}
      />
    </FormRows>
  );
}

export function RuntimesSettings() {
  const runtimes = useRuntimes();
  const system = useSystem();
  const settings = useSettings();
  const dots = useDots();
  const machines = useMachines();
  const secretListId = useId();
  if (runtimes.isPending || settings.isPending) return <Loading />;
  if (runtimes.error || settings.error) return <ErrorBox error={runtimes.error ?? settings.error} />;
  const list = runtimes.data.items;
  const secretNames = knownSecretNames({ providers: settings.data.providers, dots: dots.data?.items, runtimes: list });
  const env = { system: system.data, settings: settings.data, secretListId };
  // 里程碑 7（m7-spec 13.2）：按机器分组，本机一组，每台登记的服务器一组
  const machineList = machines.data?.items ?? [];
  const groups = runtimeGroups(list, machineList);
  const local = groups[0]!;
  return (
    <Section title={rtText.section} desc={rtText.sectionDesc}>
      <div className="set-stack rt-list">
        {/* 默认条目只列本机的：服务器上的条目只能派到那台服务器上的项目 */}
        <DefaultRuntimeRow runtimes={runtimesOnMachine(list, null)} settings={settings.data} />
        {groups.length > 1 && (
          <div className="rt-group-title">
            <h3>{remoteRtText.groupLocal}</h3>
          </div>
        )}
        {local.items.map((rt) => (
          <RuntimeCard key={rt.id} rt={rt} env={env} />
        ))}
        <div className="actions-row">
          <ButtonLink href={links.settings("runtimes", "registry")} icon="plus">
            {rtText.addRegistry}
          </ButtonLink>
          <ButtonLink href={links.settings("runtimes", "local")} icon="plus">
            {rtText.addLocal}
          </ButtonLink>
        </div>
        {groups.slice(1).map((g) => (
          <MachineRuntimeGroup key={g.machineId} group={g} machine={machineList.find((m) => m.id === g.machineId) ?? null} env={env} />
        ))}
      </div>
      <datalist id={secretListId}>
        {secretNames.map((n) => (
          <option key={n} value={n} />
        ))}
      </datalist>
    </Section>
  );
}

/** 一台服务器上的条目（m7-spec 8.1、13.2）：标题写服务器名和连接状态，点了去机器页；还没有条目的写怎么来。 */
function MachineRuntimeGroup({ group, machine, env }: { group: RuntimeGroup<AgentRuntime>; machine: MachineView | null; env: RuntimeCardEnv }) {
  const offline = machine !== null && machine.link.state !== "ready";
  return (
    <>
      <div className="rt-group-title">
        <h3>{group.title}</h3>
        {machine && <StatusDot kind={linkKind(machine)} label={linkText(machine)} />}
        {group.machineId && (
          <a className="link small" href={links.settings("machines", group.machineId)}>
            {remoteRtText.machineLink}
          </a>
        )}
      </div>
      {group.items.length === 0 ? (
        <p className="muted small">{remoteRtText.groupEmpty}</p>
      ) : (
        offline && <p className="muted small">{remoteRtText.groupOffline}</p>
      )}
      {group.items.map((rt) => (
        <RuntimeCard key={rt.id} rt={rt} env={env} />
      ))}
    </>
  );
}

/** 右边的抽屉：从注册表添加、填本地命令，浮在设置内容上面（.rt-drawer-float）。关上回到 #/settings/runtimes。 */
export function RuntimeDrawer({ item }: { item: RuntimeDrawerItem | null }) {
  const close = useCallback(() => navigate(links.settings("runtimes")), []);
  return (
    <div className="rt-drawer-float">
      <Drawer open={item !== null} onClose={close} label={rtText.section}>
        {item === "registry" && (
          <DrawerPanel kicker={rtText.section} title={rtText.addRegistry}>
            <RegistryList />
          </DrawerPanel>
        )}
        {item === "local" && (
          <DrawerPanel kicker={rtText.section} title={rtText.addLocal}>
            <LocalRuntimeForm />
          </DrawerPanel>
        )}
      </Drawer>
    </div>
  );
}
