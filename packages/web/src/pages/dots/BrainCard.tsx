// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 详情里外部大脑的卡片（m5-spec 2.11、2.16、11.2）：进程在不在、"重试中"、大脑的版本、开线程的自检、Codex 的 dotToolCheck、
// 花费来源、读数和它的上限，以及第 2.16 节的如实标注（哪些平台强制、哪些尽力而为）；外部大脑还没有用真模型验收过，卡片上照实写
// （第 1 节的表、第 16 节第 22 题）。API 大脑的 Dot 没有这张卡片。
// 数据来自 GET /dots/:id/brain（A 块的路由，响应形状见 api/dotBrain.ts）。
import { toolCheckAckable, type Dot } from "@opendots/contracts";
import { ApiRequestError } from "../../api/client.ts";
import { useDotBrain } from "../../api/dotBrain.ts";
import type { BrainLabel, DotBrainView } from "../../api/dotBrain.ts";
import { DrawerSection } from "../../components/Drawer.tsx";
import { KeyValue } from "../../components/Layout.tsx";
import { StatusDot, Tag } from "../../components/Status.tsx";
import { ErrorBox, Fold, Loading } from "../../components/ui.tsx";
import { brainText } from "../../i18n/zh.ts";
import { formatTokens } from "../../lib/format.ts";
import { links } from "../../lib/router.ts";
import { GUARANTEE_TEXT, brainProcessLine, brainVersion, fallbackModeText, selfCheckText, toolCheckText, usageQualityText } from "./brainCard.ts";
import { brainOfDot } from "./dotForm.ts";
import { friendlyTime } from "./time.ts";

/** 一直显示的那条：Dot 会不会执行命令、改文件（Codex 只能尽力而为，D-147）。 */
const KEY_RULE = "不执行命令、不改文件、不读源码";

function LabelRow({ l }: { l: BrainLabel }) {
  return (
    <tr>
      <th scope="row">{l.rule}</th>
      <td>
        <Tag tone={l.guarantee === "best_effort" ? "warn" : undefined}>{GUARANTEE_TEXT[l.guarantee]}</Tag>
      </td>
      <td>{l.text}</td>
    </tr>
  );
}

function LabelTable({ labels }: { labels: readonly BrainLabel[] }) {
  return (
    <table className="brain-labels">
      <tbody>
        {labels.map((l) => (
          <LabelRow key={l.rule} l={l} />
        ))}
      </tbody>
    </table>
  );
}

/** 勾了退路、条目核对出多了自带工具：一开会话就是退路模式（A 块的 inReadOnlyFallback；核对没跑成的退路不放行）。 */
function dotAck(v: DotBrainView): boolean {
  return v.brain.kind === "codex" && v.brain.readOnlyCommandsAck && !!v.dotToolCheck && toolCheckAckable(v.dotToolCheck);
}

function BrainBody({ v }: { v: DotBrainView }) {
  const proc = brainProcessLine(v);
  const self = selfCheckText(v.selfCheck);
  const check = v.brain.kind === "codex" ? toolCheckText(v.dotToolCheck) : null;
  const version = brainVersion(v);
  const kindName = brainText.kindShort[v.brain.kind];
  const key = v.labels.find((l) => l.rule === KEY_RULE) ?? null;
  const rest = v.labels.filter((l) => l !== key);
  const l = v.limits;
  return (
    <>
      <KeyValue
        items={[
          ["进程", <StatusDot key="p" kind={proc.tone} label={proc.text} />],
          ["版本", version ? `${kindName} ${version}` : "还不知道（进程起来后读到）"],
          (v.readOnlyFallback || dotAck(v)) && ["模式", <span key="m" className="brain-bad">{fallbackModeText(v.readOnlyFallback === true)}</span>],
          v.runtime && [
            "条目",
            <a key="rt" className="link" href={links.settings("runtimes", v.runtime.id)}>
              {v.runtime.name}
              {v.runtime.enabled ? "" : "（已停用）"}
            </a>,
          ],
          ["自检", <span key="s" className={self.ok === false ? "brain-bad" : undefined}>{self.text}</span>],
          check && [
            "核对",
            <span key="c" className={check.ok === false ? "brain-bad" : undefined}>
              {check.text}
              {check.next ? `。${check.next}` : ""}
            </span>,
          ],
          !!v.costLabel && ["花费", v.costLabel],
          v.usage && [
            "读数",
            <span key="u">
              {formatTokens(v.usage.tokens)} token <Tag title="真实读数是对方这次采样的输入用量；估计是对方压缩后、恢复后 OpenDots 自己估的">{usageQualityText(v.usage.quality)}</Tag>
              <span className="muted"> {friendlyTime(v.usage.at)}</span>
            </span>,
          ],
          l && [
            "上限",
            [
              l.limit !== null ? `实际上限 ${formatTokens(l.limit)}` : "实际上限未知",
              `触发点 ${formatTokens(l.trigger)}`,
              l.hard !== null ? `硬线 ${formatTokens(l.hard)}` : null,
            ]
              .filter(Boolean)
              .join(" · "),
          ],
          !!v.lastError && v.process === "running" && ["最近出错", <span key="e" className="brain-bad">{v.lastError}</span>],
        ]}
      />
      {key && (
        <p className="brain-key">
          <Tag tone={key.guarantee === "best_effort" ? "warn" : undefined}>{GUARANTEE_TEXT[key.guarantee]}</Tag> {key.rule}：{key.text}
        </p>
      )}
      {rest.length > 0 && (
        <Fold className="cv-more" summary={<span>别的规则能保证到什么程度（{rest.length} 条）</span>}>
          <LabelTable labels={rest} />
        </Fold>
      )}
    </>
  );
}

/** 外部大脑的 Dot 才有；接口回 404（大脑还没接上）时写一句，不当成错误。 */
export function BrainCard({ dot }: { dot: Dot }) {
  const brain = brainOfDot(dot);
  const external = brain.kind !== "api";
  const q = useDotBrain(dot.id, external);
  if (!external) return null;
  const missing = q.error instanceof ApiRequestError && q.error.status === 404;
  return (
    <DrawerSection title={`大脑：${brainText.kindShort[brain.kind]}`} more={<a className="link" href={links.settings("runtimes")}>外部智能体</a>}>
      {/* 外部大脑都还没有用真模型验收过：卡片上一直写着，接口没回来时也写 */}
      <div className="notice brain-not-accepted">
        <p>{brainText.notAccepted}</p>
      </div>
      {q.data ? (
        <BrainBody v={q.data} />
      ) : missing ? (
        <p className="cv-hint">大脑还没接上：平台起来后、第一次有事时会启动。</p>
      ) : q.error ? (
        <ErrorBox error={q.error} />
      ) : (
        <Loading />
      )}
    </DrawerSection>
  );
}
