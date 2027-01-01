// SPDX-License-Identifier: GPL-3.0-or-later
import { watchAction, type Dot, type ExperienceScope } from "@opendots/contracts";
import { WatchManager, WatchReview } from "../activity/WatchPanel.tsx";
import { ExperienceReview } from "../memory/ExperiencePanel.tsx";
import { Button } from "../../components/Button.tsx";

export function ResponsibilityCard({ dot, kind, text, task, onDone, onClose }: {
  task?: Extract<ExperienceScope, { kind: "task" }>;
  dot: Dot; kind: "watch" | "experience"; text: string; onDone: (message: string) => void; onClose: () => void;
}) {
  if (kind === "experience") return <ExperienceReview dot={dot} task={task} text={text} onDone={onDone} onCancel={onClose} />;
  const action = watchAction(text);
  if (action === "create") return <WatchReview dotId={dot.id} text={text} onDone={message => { onDone(message); onClose(); }} onCancel={onClose} />;
  return <div className="ongoing-summary"><WatchManager dotId={dot.id} text={text} requestedAction={action} onDone={onDone} />
    <Button viewOnly onClick={onClose}>关闭关注管理</Button></div>;
}
