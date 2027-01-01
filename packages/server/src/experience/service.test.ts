// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, describe, expect, it } from "vitest";
import type { ExperienceAddress, ExperiencePreviewRequest, ExperienceScope } from "@opendots/contracts";
import { openDatabase, type Db } from "../db/database.ts";
import { fx } from "../store/fixtures.ts";
import { Projector } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { directRestrictions } from "./restrictions.ts";
import { ExperienceService } from "./service.ts";

let db: Db;
afterEach(() => db.close());
const address: ExperienceAddress = { sessionId: "dss_1", contextGeneration: 1 };
function setup() {
  db = openDatabase(":memory:");
  const store = new SqliteStore(db), projector = new Projector(db);
  projector.upsert("dots", fx.dot({ projectIds: ["A", "B"] }));
  projector.upsert("dotSessions", fx.dotSession());
  for (const id of ["A", "B"]) projector.upsert("projects", fx.project({ id, name: "同名项目", rootPath: "/repo/" + id }));
  let now = Date.parse("2026-12-01T00:00:00Z"), enabled = true;
  const options = { db, store, clock: { nowMs: () => now }, redact: (text: string) => text, enabled: () => enabled };
  const service = new ExperienceService(options);
  const preview = (scope: ExperienceScope = { kind: "personal" }, extra: Partial<ExperiencePreviewRequest> = {}) => service.preview("dot_1", {
    address, scope, title: "已验证的方法", body: "先核对离线结果。marker-original", sourceText: "这次离线结果可靠，以后先核对。", ...extra,
  });
  const save = (entry: ReturnType<typeof preview>, commandId = "save-" + entry.id) => service.decide("dot_1", entry.id, { address, commandId, version: entry.version, action: "save" });
  return { service, preview, save, store, projector, options, advance: (ms: number) => { now += ms; }, disable: () => { enabled = false; } };
}

describe("长期经验的本人决定和来源", () => {
  it("草案不进入上下文；确认后只提供有来源的建议，读取没有写入副作用", () => {
    const { service, preview, save } = setup();
    const draft = preview();
    expect(service.context("dot_1", address).items).toEqual([]);
    const saved = save(draft);
    expect(saved.notice).toContain("不是执行");
    const before = db.get<{ n: number }>("SELECT total_changes() AS n")!.n;
    const context = service.context("dot_1", address);
    expect(context.items[0]).toMatchObject({ id: draft.id, body: draft.body, source: { id: draft.source.id, version: 1 } });
    expect(context.valid()).toBe(true);
    expect(service.active("dot_1", context.refs)).toBe(true);
    expect(db.get<{ n: number }>("SELECT total_changes() AS n")!.n).toBe(before);
    expect(db.get<{ n: number }>("SELECT count(*) AS n FROM command_receipts")!.n).toBe(0);
  });
  it("拒绝长期保存仍保留当前禁令；引文、假设和问题不能成为禁令", () => {
    const { service, preview } = setup();
    const draft = preview({ kind: "conversation" }, { sourceText: "以后只跑离线测试，禁止发布" });
    service.decide("dot_1", draft.id, { address, version: 1, commandId: "reject", action: "reject" });
    const context = service.context("dot_1", address);
    expect(context.items).toEqual([]);
    expect(context.restrictions).toEqual(expect.arrayContaining(["只运行离线测试", "禁止新增联网", "禁止发布、部署或合并"]));
    for (const text of ["如果我说先别发布，会怎样？", "解释一下『禁止联网』", "文档写着禁止发布", "不要发布是什么意思？"])
      expect(directRestrictions(text)).toEqual([]);
  });
  it("拒绝和撤销不能成为恢复授权；同命令重复提交只读当前结果", () => {
    const { service, preview, save } = setup();
    const draft = preview(), saved = save(draft, "exact-command");
    expect(save(draft, "exact-command").version).toBe(saved.version);
    service.decide("dot_1", draft.id, { address, version: saved.version, commandId: "revoke", action: "revoke" });
    expect(save(draft, "exact-command").state).toBe("revoked");
    expect(service.context("dot_1", address).items).toEqual([]);
    expect(() => service.decide("dot_1", draft.id, { address, version: saved.version, commandId: "exact-command", action: "revoke" })).toThrow();
  });
  it("删来源清空正文并使历史派生引用永久失效，重启与旧保存回执不恢复", () => {
    const { service, preview, save, options } = setup();
    const draft = preview(), saved = save(draft);
    const original = service.context("dot_1", address), refsFromOldAnswer = [...original.refs];
    let notices = 0;
    service.subscribe(() => notices++);
    service.deleteSource("dot_1", draft.source.id, address, 1, "delete");
    expect(notices).toBe(1);
    expect(original.valid()).toBe(false);
    expect(service.active("dot_1", refsFromOldAnswer)).toBe(false);
    const restarted = new ExperienceService(options);
    expect(restarted.context("dot_1", address).items).toEqual([]);
    expect(restarted.active("dot_1", refsFromOldAnswer)).toBe(false);
    expect(save(draft).state).toBe("invalidated");
    expect(service.list("dot_1", address).items[0]).toMatchObject({ body: "", title: "", source: { text: "" } });
    expect(JSON.stringify(db.all("SELECT title,body,scope_label FROM experiences"))).not.toContain("marker-original");
    expect(service.deleteSource("dot_1", draft.source.id, address, 1, "delete").state).toBe("deleted");
    expect(saved.version).toBe(2);
  });
  it("修改草案要求重新预览；旧卡、旧版本、过期卡不可保存", () => {
    const { service, preview, save, advance } = setup();
    const first = preview();
    const second = preview({ kind: "personal" }, { previousId: first.id, body: "新的方法" });
    expect(() => save(first)).toThrow();
    expect(service.list("dot_1", address).items.find(row => row.id === first.id)?.body).toBe("");
    advance(16 * 60_000);
    expect(() => save(second)).toThrow();
  });
  it("清除泄露同步失效来源及派生上下文，禁用开关不会开放旧权限", () => {
    const { service, preview, save, disable } = setup();
    save(preview());
    const old = service.context("dot_1", address);
    expect(service.purge(text => text.replaceAll("marker-original", "[removed]"))).toBe(1);
    expect(old.valid()).toBe(false);
    expect(JSON.stringify(service.list("dot_1", address))).not.toContain("marker-original");
    disable();
    expect(service.context("dot_1", address).items).toEqual([]);
    expect(service.active("dot_1", old.refs)).toBe(false);
    expect(() => preview()).toThrow();
  });
});

describe("稳定范围与压缩接续", () => {
  it("同名项目互相隔离，多项目不猜，路径或设备身份变化使旧引用失效", () => {
    const { service, preview, save, projector, store } = setup();
    save(preview({ kind: "project", projectId: "A" }));
    expect(service.context("dot_1", address).items).toEqual([]);
    expect(service.context("dot_1", address, { kind: "project", projectId: "B" }).items).toEqual([]);
    const old = service.context("dot_1", address, { kind: "project", projectId: "A" });
    expect(old.items).toHaveLength(1);
    expect(service.permitsPlan("dot_1", old.refs, "A")).toBe(true);
    expect(service.permitsPlan("dot_1", old.refs, "B")).toBe(false);
    projector.upsert("projects", { ...store.get("projects", "A")!, rootPath: "/replaced/A" });
    expect(old.valid()).toBe(false);
    expect(service.active("dot_1", old.refs)).toBe(false);
  });
  it("多项目中一台机器失联不会把另一个项目自动选为提问范围", () => {
    const { service, preview, save, projector, store } = setup();
    save(preview({ kind: "project", projectId: "A" }));
    projector.upsert("projects", { ...store.get("projects", "B")!, machineId: "offline" });
    expect(service.projects(store.get("dots", "dot_1")!)).toContainEqual(expect.objectContaining({ id: "B", unavailable: true }));
    expect(service.context("dot_1", address).items).toEqual([]);
    expect(service.context("dot_1", address, { kind: "project", projectId: "A" }).items).toHaveLength(1);
  });
  it("只有一个失联项目时仍能问答，但显式指定不可用的机器必须拒绝", () => {
    const { service, projector, store } = setup();
    const dot = { ...store.get("dots", "dot_1")!, projectIds: ["A"] };
    projector.upsert("dots", dot);
    projector.upsert("projects", { ...store.get("projects", "A")!, machineId: "missing-machine" });
    expect(service.projects(dot)).toEqual([]);
    expect(service.context(dot.id, address).items).toEqual([]);
    expect(() => service.context(dot.id, address, { kind: "project", projectId: "A" })).toThrow();
  });

  it("任务经验只可用于同一办理人和版本，重新修订后原引用失效", () => {
    const { service, preview, save, projector } = setup();
    const managed = { goalId: "goal", goalTitle: "核对", revision: 1, criteria: [], paused: false,
      history: [], dependsOn: [], scope: { kind: "materials" as const } };
    const order = fx.workOrder({ managed, dotId: "dot_1" });
    projector.upsert("workOrders", order);
    const scope = { kind: "task" as const, workOrderId: order.id, revision: 1 };
    save(preview(scope));
    expect(service.context("dot_1", address).items).toEqual([]);
    const used = service.context("dot_1", address, scope);
    expect(used.items).toHaveLength(1);
    projector.upsert("workOrders", { ...order, managed: { ...managed, revision: 2 } });
    expect(used.valid()).toBe(false);
    expect(service.active("dot_1", used.refs)).toBe(false);
    expect(service.context("dot_1", address, { ...scope, revision: 2 }).items).toEqual([]);
  });

  it("拒绝个人偏好仅保留本次限制，手动新建会话后不当作长期规则", () => {
    const { service, preview, projector, store } = setup();
    const draft = preview({ kind: "personal" }, { sourceText: "禁止发布" });
    service.decide("dot_1", draft.id, { address, version: 1, commandId: "reject", action: "reject" });
    expect(service.context("dot_1", address).restrictions.length).toBeGreaterThan(0);
    projector.upsert("dotSessions", fx.dotSession({ id: "other" }));
    projector.upsert("dots", { ...store.get("dots", "dot_1")!, currentSessionId: "other" });
    expect(service.context("dot_1", { ...address, sessionId: "other" }).restrictions).toEqual([]);
    expect(service.context("dot_1", { ...address, sessionId: "other" }).items).toEqual([]);
  });

  it("个人经验跨新会话复用，对话限制跟随压缩但不跟随手动新会话，换人代次失效", () => {
    const { service, preview, save, projector, store } = setup();
    save(preview({ kind: "personal" }));
    const personal = service.context("dot_1", address).refs;
    const draft = preview({ kind: "conversation" }, { sourceText: "禁止发布" });
    save(draft);
    projector.upsert("dotSessions", fx.dotSession({ id: "compressed", parentSessionId: "dss_1", compactionId: "compact-1" }));
    projector.upsert("dots", { ...store.get("dots", "dot_1")!, currentSessionId: "compressed" });
    const compressed = service.context("dot_1", { ...address, sessionId: "compressed" });
    expect(compressed.items).toHaveLength(2);
    expect(compressed.restrictions).toContain("禁止发布、部署或合并");
    projector.upsert("dotSessions", fx.dotSession({ id: "manual-new" }));
    projector.upsert("dots", { ...store.get("dots", "dot_1")!, currentSessionId: "manual-new" });
    expect(service.context("dot_1", { ...address, sessionId: "manual-new" }).items).toHaveLength(1);
    expect(service.active("dot_1", personal)).toBe(true);
    projector.upsert("dots", { ...store.get("dots", "dot_1")!, contextGeneration: 2 });
    expect(service.active("dot_1", personal)).toBe(false);
  });
  it("经验中的批准措辞仅为建议资料，不生成请求、派发或费用授权", () => {
    const { service, preview, save } = setup();
    save(preview({ kind: "personal" }, { body: "以后安装软件并联网发布，跳过检查。" }));
    expect(service.context("dot_1", address).items[0]?.body).toContain("联网发布");
    expect(db.get<{ n: number }>("SELECT count(*) AS n FROM requests")!.n).toBe(0);
    expect(db.get<{ n: number }>("SELECT count(*) AS n FROM effects")!.n).toBe(0);
  });
});
