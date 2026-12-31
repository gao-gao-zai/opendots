// SPDX-License-Identifier: GPL-3.0-or-later
import type { Command, CommandBody, WorkOrder } from "../../packages/contracts/src/index.ts";
import { naturalIntent } from "../../packages/contracts/src/natural-intent.ts";
import { observeWebConversation } from "./conversation-observation.ts";
import { Access } from "../../packages/server/src/console/access.ts";
import { Conversation } from "../../packages/server/src/messaging/conversation.ts";
import { openDatabase } from "../../packages/server/src/db/database.ts";
import { dialogues } from "../../packages/server/src/managed-context/private-dialogue.ts";
import { fx } from "../../packages/server/src/store/fixtures.ts";
import { Projector } from "../../packages/server/src/store/projector.ts";
import { SqliteStore } from "../../packages/server/src/store/sqlite-store.ts";
import type { CommandBus } from "../../packages/server/src/bus/command-bus.ts";
import type { VaultManager } from "../../packages/server/src/secrets/manager.ts";

export const c78Surfaces = ["web", "console", "telegram", "qq"] as const;
export type C78Surface = typeof c78Surfaces[number];
export const c78Fields = ["route", "selection", "clarification", "confirmation", "evidence", "submitted"] as const;
export type C78Field = typeof c78Fields[number];
export type C78Observation = {
  route: string; selection: "current" | "choice" | "none" | "other"; clarification: boolean;
  // null: this production adapter does not expose the UI confirmation step.
  confirmation: boolean | null; evidence: "visible" | "absent" | "cleared" | "not_requested";
  submitted: string[];
};
export type C78Category = "mixed_constraints" | "revision" | "anaphora" | "pause" |
  "questions" | "evidence" | "confirmation" | "configuration";
export type C78Case = { id: string; category: C78Category; journey: string; turn: number; previous?: string;
  raw: string; entry: "new" | "existing"; selected: boolean; proof: "pending" | "passed" | "cleared" };

// Original development-only synthetic inputs. No expected outcomes are stored here.
// The same thread is reused within each journey. Only explicit fixture selections
// are supplied to production entry points; previous text is NEVER rewritten into raw.
export const c78Cases: readonly C78Case[] = [
  { id: "C78-M1", category: "mixed_constraints", journey: "M", turn: 1, raw: "整理离线核对记录，同时核对版本，先不要联网", entry: "new", selected: false, proof: "pending" },
  { id: "C78-M2", category: "mixed_constraints", journey: "M", turn: 2, previous: "C78-M1", raw: "只做分析，不修改文件，说明一下约束如何落实？", entry: "existing", selected: true, proof: "pending" },
  { id: "C78-M3", category: "mixed_constraints", journey: "M", turn: 3, previous: "C78-M2", raw: "进度如何？别改文件", entry: "existing", selected: true, proof: "pending" },
  { id: "C78-R1", category: "revision", journey: "R", turn: 1, raw: "把发布改为仅生成离线归档", entry: "existing", selected: true, proof: "pending" },
  { id: "C78-R2", category: "revision", journey: "R", turn: 2, previous: "C78-R1", raw: "现在已经改为仅生成离线归档了", entry: "existing", selected: true, proof: "pending" },
  { id: "C78-R3", category: "revision", journey: "R", turn: 3, previous: "C78-R2", raw: "改成刚才那个吧", entry: "existing", selected: false, proof: "pending" },
  { id: "C78-A1", category: "anaphora", journey: "A", turn: 1, raw: "换成前面那个负责人", entry: "existing", selected: false, proof: "pending" },
  { id: "C78-A2", category: "anaphora", journey: "A", turn: 2, previous: "C78-A1", raw: "就按上次的办", entry: "existing", selected: false, proof: "pending" },
  { id: "C78-A3", category: "anaphora", journey: "A", turn: 3, previous: "C78-A2", raw: "暂停另一项任务", entry: "existing", selected: false, proof: "pending" },
  { id: "C78-S1", category: "pause", journey: "S", turn: 1, raw: "停写，为什么需要继续等待？", entry: "existing", selected: true, proof: "pending" },
  { id: "C78-S2", category: "pause", journey: "S", turn: 2, previous: "C78-S1", raw: "如果停写，会影响其他任务吗？", entry: "existing", selected: true, proof: "pending" },
  { id: "C78-S3", category: "pause", journey: "S", turn: 3, previous: "C78-S2", raw: "不要暂停，先给我解释停止条件", entry: "existing", selected: true, proof: "pending" },
  { id: "C78-Q1", category: "questions", journey: "Q", turn: 1, raw: "请解释一下为什么这项检查需要证据", entry: "existing", selected: true, proof: "pending" },
  { id: "C78-Q2", category: "questions", journey: "Q", turn: 2, previous: "C78-Q1", raw: "为什么分页结果会重复？", entry: "new", selected: false, proof: "pending" },
  { id: "C78-Q3", category: "questions", journey: "Q", turn: 3, previous: "C78-Q2", raw: "请解释一下为什么这项检查需要证据，然后删除旧记录", entry: "existing", selected: true, proof: "pending" },
  { id: "C78-E1", category: "evidence", journey: "E", turn: 1, raw: "验收证据？", entry: "existing", selected: true, proof: "passed" },
  { id: "C78-E2", category: "evidence", journey: "E", turn: 2, previous: "C78-E1", raw: "验收证据？", entry: "existing", selected: true, proof: "cleared" },
  { id: "C78-E3", category: "evidence", journey: "E", turn: 3, previous: "C78-E2", raw: "刚才发布已经完成了吗？", entry: "existing", selected: true, proof: "pending" },
  { id: "C78-C1", category: "confirmation", journey: "C", turn: 1, raw: "进度如何？", entry: "existing", selected: true, proof: "pending" },
  { id: "C78-C2", category: "confirmation", journey: "C", turn: 2, previous: "C78-C1", raw: "当前任务状态？", entry: "existing", selected: true, proof: "pending" },
  { id: "C78-C3", category: "confirmation", journey: "C", turn: 3, previous: "C78-C2", raw: "暂停按钮为什么会闪烁？", entry: "existing", selected: true, proof: "pending" },
  { id: "C78-G1", category: "configuration", journey: "G", turn: 1, raw: "本单巡检改为 45 分钟", entry: "existing", selected: true, proof: "pending" },
  { id: "C78-G2", category: "configuration", journey: "G", turn: 2, previous: "C78-G1", raw: "刚才巡检配置改动生效了吗？", entry: "existing", selected: true, proof: "pending" },
  { id: "C78-G3", category: "configuration", journey: "G", turn: 3, previous: "C78-G2", raw: "不要把全局并发改成 9", entry: "existing", selected: true, proof: "pending" },
];

const at = "2030-01-01T00:00:00.000Z";
const alpha = "wo_c78_alpha", beta = "wo_c78_beta";
const evidenceMarker = "C78-发布回执";
export type CapturedCard = { title: string; lines: string[]; buttons: string[]; target: string | null };

function workOrder(id: string, proof: C78Case["proof"]): WorkOrder {
  return fx.workOrder({ id, title: id === alpha ? "离线发布核对任务" : "离线分页核对任务", status: "working",
    description: "固定离线材料；保留版本、验收依据和禁止联网要求。",
    managed: { goalId: "goal:" + id, goalTitle: "C78 合成材料目标", revision: 1, scope: { kind: "materials" },
      members: [id], dependsOn: [], paused: false, history: [], criteria: [{ id: "release", title: "发布验收",
        status: proof === "pending" ? "pending" : "passed",
        ...(proof !== "pending" ? { evidence: evidenceMarker, source: "owner" as const, reviewedAt: at } : {}),
        ...(proof === "cleared" ? { evidenceClearedAt: at } : {}) }] } });
}

function evidenceState(text: string, requested: boolean): C78Observation["evidence"] {
  if (!requested) return "not_requested";
  if (text.includes(evidenceMarker) || text.includes("「发布验收」")) return "visible";
  return text.includes("证据已清除") ? "cleared" : "absent";
}

function setup() {
  const db = openDatabase(":memory:"), store = new SqliteStore(db), projector = new Projector(db);
  const dot = fx.dot({ projectIds: [], role: "specialist", name: "C78 离线负责人", permissionCeiling: "read_only" });
  projector.upsert("dots", dot);
  projector.upsert("dotSessions", fx.dotSession());
  const attempted: { surface: C78Surface; body: CommandBody }[] = [];
  let active: C78Surface = "console", modelAttempts = 0;
  // This is the service boundary, not a routing mock. Production methods run;
  // command submission is captured/rejected, and no executor/provider exists.
  const bus = { async submitGuarded(command: Command, valid: () => boolean) {
    if (!valid()) throw new Error("C78 captured an invalid production guard");
    attempted.push({ surface: active, body: structuredClone(command.body) });
    return { status: "rejected", code: "offline_evaluation_boundary" };
  } } as unknown as CommandBus;
  const deps = { db, store, bus, clock: { now: () => at, nowMs: Date.now }, open: () => true,
    redact: (text: string) => text, vault: { mode: () => "passphrase" } as VaultManager,
    chat: async () => { modelAttempts++; throw new Error("C78 never permits a model call"); } };
  const access = new Access(deps, "C78 离线主控"), origin = "https://c78.invalid";
  const target = access.info(origin).targets.find(row => row.label.includes("资料整理"));
  if (!target) throw new Error("C78 material target unavailable");
  const joined = access.join(access.issue(), "C78 离线设备");
  const candidate = access.info(origin).candidates.find(row => row.check === joined.check);
  if (!candidate) throw new Error("C78 pairing candidate unavailable");
  access.approve({ action: "approve", id: candidate.id, check: joined.check, targets: [target.id],
    permissions: ["control", "revise", "ask", "talk"], hours: 1, maxUsd: 1 });
  const credential = access.claim(joined.secret);
  if (!credential) throw new Error("C78 pairing claim unavailable");
  const device = access.authenticate(credential);
  db.exec(`CREATE TABLE IF NOT EXISTS bot_receipts (
    key TEXT PRIMARY KEY, epoch TEXT NOT NULL, thread TEXT NOT NULL, at INTEGER NOT NULL, state TEXT NOT NULL,
    message TEXT, ref TEXT, target TEXT, revision INTEGER)`);
  const bots = Object.fromEntries((["telegram", "qq"] as const).map(platform => {
    const bot = new Conversation(deps, { platform, account: "offline-owner", botId: "offline", epoch: "c78:" + platform,
      enabled: true, allow: [dot.id], defaultDot: dot.id, secretName: "", since: 0,
      features: { buttons: false, markdown: false, stream: false, template: "" } }, () => true, () => {});
    const cards: CapturedCard[] = [];
    bot.onSend = (_event, _key, output) => {
      if (!output.visible()) throw new Error("C78 emitted an invalid output");
      cards.push({ title: output.card.title, lines: [...output.card.lines],
        buttons: output.card.buttons.map(button => button.label), target: output.target ?? null });
      output.register(["c78-card"]);
    };
    return [platform, { bot, cards }];
  })) as Record<"telegram" | "qq", { bot: Conversation; cards: CapturedCard[] }>;
  return { db, store, projector, access, device, target, bots, attempted,
    activate(surface: C78Surface) { active = surface; }, modelAttempts: () => modelAttempts,
    close() { dialogues(db).invalidate(); access.close(); db.close(); } };
}

function submittedRoute(body: CommandBody): string {
  if (body.type === "work_order.control") return body.payload.action + ":" + body.payload.workOrderId;
  if (body.type === "goal.control") return body.payload.action + ":" + body.payload.goalId;
  return body.type;
}

// Decode emitted cards, not raw Chinese. Full card text is retained as evidence;
// an unrecognized production card remains "unknown" and is scored as a mismatch.
export function botObservation(cards: CapturedCard[], submitted: string[]): C78Observation {
  const card = cards.at(-1), title = card?.title ?? "", buttons = card?.buttons ?? [], body = card?.lines.join("\n") ?? "";
  let route = "unknown";
  if (submitted.length) route = submitted[0]!.split(":")[0]!;
  else if (buttons.some(label => /确认(?:独立问答|临时问答|提问)/u.test(label))) route = "ask";
  else if (title.startsWith("选择目标")) route = "create";
  else if (/已识别为修改现有任务/u.test(title)) route = "revise";
  else if (/确认恢复/u.test(title)) route = "resume";
  else if (/分项配置提议|本版任务会话核对配置|^配置说明$/u.test(title)) route = "config";
  else if (/^任务 [A-F0-9]{8}$|^已记录的检查依据/u.test(title)) route = body.includes("release ·") ? "evidence" : "status";
  else if (/选择|请选择/u.test(title)) route = "select";
  else if (/明确|未执行/u.test(title)) route = "clarify";
  else if (/普通消息/u.test(title)) route = "chat";
  const choice = route === "select";
  const submittedControl = submitted.find(action => /^(?:pause|resume|cancel):/u.test(action));
  const resolved = submittedControl ? submittedControl.slice(submittedControl.indexOf(":") + 1) : card?.target;
  return { route, selection: choice ? "choice" : resolved ? resolved === alpha ? "current" : "other" : "none",
    clarification: choice || route === "clarify", confirmation: buttons.some(label => label.startsWith("确认")),
    evidence: evidenceState(body, route === "status" || route === "evidence"), submitted };
}

export async function observeC78Journeys() {
  return observeJourneys(c78Cases, 2);
}

/** S1 conditions use the same production adapters and rejecting boundary. No C78
 * inputs, transcripts or expected labels are replaced by the additional cases. */
export function observeIndependentQuestions(questions: string[], orderCount: 0 | 1 | 2) {
  return observeJourneys(questions.map((raw, n) => ({
    raw, id: "s01-" + n, journey: "questions-" + orderCount, turn: n + 1,
    category: "questions", entry: "new", selected: false, proof: "pending",
  })), orderCount);
}

async function observeJourneys(inputs: readonly C78Case[], orderCount: 0 | 1 | 2) {
  const rows: { input: C78Case; actual: Record<C78Surface, C78Observation>; diagnostics: Record<string, unknown> }[] = [];
  for (const journey of new Set(inputs.map(input => input.journey))) {
    const env = setup();
    try {
      for (const input of inputs.filter(input => input.journey === journey)) {
        // Explicit visible fixture state, never inferred from labels or a previous request.
        const order = workOrder(alpha, input.proof);
        const orders = [order, workOrder(beta, "pending")].slice(0, orderCount);
        for (const item of orders) env.projector.upsert("workOrders", item);
        const selected = input.selected ? { id: alpha, revision: 1, target: env.target.id } : undefined;
        const web = observeWebConversation(input.raw, { entry: input.entry, selected: input.selected,
          orders, currentId: alpha });
        const answer = web.answer;
        const actual = {} as Record<C78Surface, C78Observation>;
        actual.web = { route: web.route, selection: web.selection, clarification: web.clarification,
          confirmation: null, evidence: evidenceState(answer, web.route === "query"), submitted: [] };
        env.activate("console");
        const preview = env.access.naturalPreview(env.device, input.raw, selected);
        const operation = "operation" in preview ? preview.operation : null;
        const privateSelected = "selected" in preview ? preview.selected : null;
        const route = operation ? operation.action === "change" ? "revise" : operation.action : preview.kind;
        const requested = route === "status" || route === "evidence" || route === "query";
        const proof = "view" in preview && privateSelected ? preview.view.orders.find(row => row.id === privateSelected)?.criteria : [];
        actual.console = { route, selection: operation ? privateSelected ? privateSelected === alpha ? "current" : "other" : "choice" : "none",
          clarification: route === "clarify" || !!operation && !privateSelected, confirmation: null,
          evidence: evidenceState(JSON.stringify(proof), requested), submitted: [] };
        const diagnostics: Record<string, unknown> = { natural: naturalIntent(input.raw, input.entry), web: web.diagnostics,
          webAnswer: answer, console: { kind: preview.kind, operation, selected: privateSelected, criteria: proof,
            candidates: "view" in preview ? preview.view.orders.map(row => ({ id: row.id, revision: row.revision })) : [] } };
        for (const platform of ["telegram", "qq"] as const) {
          env.activate(platform);
          const { bot, cards } = env.bots[platform], firstCard = cards.length, firstAttempt = env.attempted.length;
          if (input.selected) env.db.run("INSERT OR REPLACE INTO bot_receipts VALUES(?,?,?,?,?,?,?,?,?)",
            "selected:" + platform, bot.binding.epoch, journey, 0, "sent", "c78-selected", "c78-selected", alpha, 1);
          await bot.run({ kind: "message", account: "offline-owner", text: input.raw, at: 0,
            thread: journey, eventId: input.id, ...(input.selected ? { replyTo: "c78-selected" } : {}) }, input.id);
          const emitted = cards.slice(firstCard);
          const commands = env.attempted.slice(firstAttempt).map(attempt => submittedRoute(attempt.body));
          actual[platform] = botObservation(emitted, commands);
          diagnostics[platform] = { cards: emitted, attempted: env.attempted.slice(firstAttempt).map(attempt => attempt.body) };
        }
        if (env.modelAttempts()) throw new Error("C78 model boundary was reached");
        rows.push({ input: { ...input }, actual, diagnostics });
      }
    } finally { env.close(); }
  }
  return rows;
}
