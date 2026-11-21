// SPDX-License-Identifier: GPL-3.0-or-later
// No model call: list models and their reasoning efforts.
import { AppServer } from "./client.ts";
const s = new AppServer("logs/models.jsonl");
const init = await s.init();
console.log("init", init.userAgent);
const r = await s.request("model/list", { includeHidden: true });
for (const m of r.data)
  console.log(m.id, "| hidden", m.hidden, "| default", m.isDefault, "| efforts", m.supportedReasoningEfforts.map((e) => e.reasoningEffort).join(","), "| tiers", m.serviceTiers.map((t) => t.id).join(","), "|", m.description);
s.close();
