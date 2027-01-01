// SPDX-License-Identifier: GPL-3.0-or-later
import { recentDialogueContext, type DialoguePage } from "./dialogue.ts";

type Model = DialoguePage["model"];
type Review = { reference: boolean; reviewContext: boolean; followUp: boolean };

/** A send click permits only its text, never an implicit historical context or
 * project experience. Old servers must explicitly retain the confirmation UI. */
export function dialogueSendMode(shown: Model | undefined, current: DialoguePage, review: Review): "unavailable" | "changed" | "review" | "direct" {
  if (!current.model.available || !current.model.revision) return "unavailable";
  if (shown && (shown.revision !== current.model.revision || shown.brain !== current.model.brain)) return "changed";
  if (current.model.confirmationRequired !== false || review.reference || review.reviewContext ||
      review.followUp && recentDialogueContext(current.items).length > 0) return "review";
  return "direct";
}

export function dialogueUsageHint(model: Model | undefined, fallbackBrain: "api" | "codex" | "claude") {
  const name = { api: "API", codex: "Codex", claude: "Claude" }[model?.brain ?? fallbackBrain];
  return `发送会消耗当前 ${name} 大脑用量。回答在本机保留 24 小时；行动前会申请授权。`;
}
