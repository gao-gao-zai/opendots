// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 常规的最下面：OpenDots 自己的版本、数据目录、平台、Agent 数，和自检结果（GET /system）。
// 原来在"系统和 Codex"里；里程碑 4 那一节换成"外部智能体"（m4-spec 11.2），Codex 的几项进了 Codex 卡片，这几行挪到这里。
// 里程碑 6（m6-spec 10.2）：加 GET /system 的 install：安装方式、安装位置、架构、commit（Node 版本就是下面自检的那一行）。
// 开发版的安装位置、commit 是 null，照实写"没有（开发版直接跑源码）"；老的后台没有 install，不写这几行。
import type { ReactNode } from "react";
import type { InstallInfo } from "@opendots/contracts";
import { useSystem } from "../../api/queries.ts";
import { FormRows } from "../../components/fields.tsx";
import { Section } from "../../components/Layout.tsx";
import { StatusDot } from "../../components/Status.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { rtText } from "../../i18n/zh.ts";
import { friendlyTime } from "../dots/time.ts";
import { channelText, installText, orNone } from "./startup.ts";

/** 只读的一行：左边名字，右边值（左对齐，能换行）。 */
export function InfoRow({ k, children }: { k: ReactNode; children: ReactNode }) {
  return (
    <div className="set-row set-kv">
      <div className="k">{k}</div>
      <div className="v">{children}</div>
    </div>
  );
}

/** 自检的一项：通过的只写字（点只给状态用，灰点在这里会读成"停了"）；没通过的红点；不知道的写"未知"。 */
export function Ok({ ok, yes, no }: { ok: boolean | null; yes: string; no: string }) {
  if (ok === null) return <span className="muted">未知</span>;
  return ok ? <span>{yes}</span> : <StatusDot status="failed" label={no} />;
}

/** "git version 2.43.0" → "2.43.0"（名字已经在左边了）。 */
export function gitVersion(v: string | null): string | null {
  return v ? v.replace(/^git version\s+/i, "") : null;
}

/** 安装方式那几行（10.2）。 */
export function InstallRows({ install }: { install: InstallInfo }) {
  const ch = install.channel;
  return (
    <>
      <InfoRow k="安装方式">{channelText(ch)}</InfoRow>
      <InfoRow k="安装位置">{install.installDir ? <code>{install.installDir}</code> : orNone(null, ch)}</InfoRow>
      <InfoRow k="架构">{install.arch}</InfoRow>
      <InfoRow k="commit">
        {install.commit ? (
          <span className="set-inline">
            <code>{install.commit}</code>
            {install.builtAt && <span className="muted">{installText.builtAt(friendlyTime(install.builtAt))}</span>}
          </span>
        ) : (
          orNone(null, ch)
        )}
      </InfoRow>
    </>
  );
}

export function SystemInfoSection() {
  const system = useSystem();
  if (system.isPending) return <Loading />;
  if (system.error) return <ErrorBox error={system.error} />;
  const s = system.data;
  return (
    <Section title={rtText.system}>
      <FormRows>
        <InfoRow k="OpenDots">{s.version}</InfoRow>
        <InfoRow k="数据目录">
          <code>{s.dataDir}</code>
        </InfoRow>
        <InfoRow k="平台">{s.platform}</InfoRow>
        {s.install && <InstallRows install={s.install} />}
        <InfoRow k="Agent">
          {s.runningAgents} 个在运行，上限 {s.maxConcurrentAgents}
        </InfoRow>
        <InfoRow k="Node">
          <Ok ok={s.checks.node.ok} yes={s.checks.node.version} no={`${s.checks.node.version}（版本太低）`} />
        </InfoRow>
        <InfoRow k="SQLite">
          <span className="set-inline">
            {s.checks.sqlite.version ?? "—"}
            <span className="set-sep">·</span>FTS5 <Ok ok={s.checks.sqlite.fts5} yes="可用" no="不可用" />
            <span className="set-sep">·</span>trigram 分词 <Ok ok={s.checks.sqlite.trigram} yes="可用" no="不可用" />
          </span>
        </InfoRow>
        <InfoRow k="git">
          <Ok ok={s.checks.git.ok} yes={gitVersion(s.checks.git.version) ?? "可用"} no={gitVersion(s.checks.git.version) ?? "没找到"} />
        </InfoRow>
      </FormRows>
    </Section>
  );
}
