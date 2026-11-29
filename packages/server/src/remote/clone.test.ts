// SPDX-License-Identifier: GPL-3.0-or-later
// 在服务器上 clone（m7-spec 第 10 节，L1 块）：本机这一头的 project.clone 动作、进度、GET /machines/:id/clones；
// 合同和助手各一份的地址校验对得上（助手不能引用 contracts）。会话换成假的，不起 ssh、不连网。
import * as contracts from "@opendots/contracts";
import type { EffectRecord } from "@opendots/contracts";
import * as helper from "@opendots/remote-helper/protocol";
import { ConnectionClosedError, type Evt, RemoteOpError } from "@opendots/remote-helper/protocol";
import { describe, expect, it } from "vitest";
import { fx } from "../store/fixtures.ts";
import { routeAccess } from "../http/auth.ts";
import { FakeClock, makeHarness } from "../http/test-helpers.ts";
import { EffectFatalError } from "../types.ts";
import { type CloneSession, type CloneStatus, CloneTracker, cloneView, createProjectCloneHandler } from "./clone.ts";

const URLS = [
  "https://github.com/acme/repo.git",
  "ssh://git@github.com/acme/repo.git",
  "git@github.com:acme/repo.git",
  "ssh://git@[::1]:2222/r",
  "https://h.example:8443/a/b",
  "https://bot@h.example/a",
  "https://ghp_0123456789abcdefABCDEF0123456789abcd@github.com/acme/repo.git",
  "http://github.com/acme/repo.git",
  "file:///srv/repo.git",
  "ext::sh -c touch% /tmp/x",
  "ext::sh",
  "fd::3",
  "-uhttps://x/y",
  "https://github.com/acme/repo.git --upload-pack=x",
  "https://github.com/a\nb",
  "https://github.com/a\u0000b",
  "https://user:token@github.com/a/b.git",
  "ssh://u:p@h/a",
  "/srv/repo.git",
  "./repo",
  "git@-oProxyCommand=x:a/b",
  "-oProxyCommand=x@h:a",
  "https://-host/a",
  "https://h:99999/a",
  "https:///a",
  "",
  "h:a",
  "user@h:",
  "C:\\repo",
];
const BRANCHES = ["main", "feature/x-1.2", "-x", "a..b", "a b", "a~1", "x.lock", "/a", "a/", "a\tb", "@{", "", "v1^", "a:b", "a?b", "a*b", "a[b", "a\\b"];

describe("合同和助手的校验一致（10.2）", () => {
  it("地址：每一个都是同一个结论", () => {
    for (const u of URLS) expect(helper.cloneUrlProblem(u) === null, JSON.stringify(u)).toBe(contracts.cloneUrlProblem(u) === null);
    expect(URLS.filter((u) => contracts.cloneUrlProblem(u) === null)).toEqual(URLS.slice(0, 5));
    // https 地址里把令牌当用户名的写法不收（会留在事件库和服务器上仓库的配置里）；ssh 的用户名照收
    expect(contracts.cloneUrlProblem("https://ghp_0123456789abcdefABCDEF0123456789abcd@github.com/acme/repo.git")).toContain("不能带用户名");
  });

  it("分支、临时目录的标记、打码", () => {
    for (const b of BRANCHES) expect(helper.cloneBranchProblem(b) === null, JSON.stringify(b)).toBe(contracts.cloneBranchProblem(b) === null);
    expect(helper.CLONE_TMP_MARK).toBe(contracts.CLONE_TMP_MARK);
    for (const t of ["fatal: https://bot@h/a and ssh://git@h/b", "no url here", "https://a:b@h/x"]) expect(helper.redactUrlUserinfo(t)).toBe(contracts.redactUrlUserinfo(t));
    expect(contracts.redactUrlUserinfo("fatal: https://bot@h/a")).toBe("fatal: https://***@h/a");
  });
});

interface FakeSession extends CloneSession {
  calls: { op: string; params: unknown; signal?: AbortSignal }[];
  emit(evt: Evt): void;
  listeners: Set<(evt: Evt) => void>;
}

function fakeSession(answer: (params: { cloneId: string }, s: FakeSession) => Promise<unknown>): FakeSession {
  const s: FakeSession = {
    calls: [],
    listeners: new Set(),
    emit: (evt) => {
      for (const l of s.listeners) l(evt);
    },
    request: (op, params, opts) => {
      s.calls.push({ op, params, ...(opts?.signal ? { signal: opts.signal } : {}) });
      return answer(params as { cloneId: string }, s);
    },
    onEvent: (l) => {
      s.listeners.add(l);
      return () => s.listeners.delete(l);
    },
  };
  return s;
}

function effect(over: Partial<{ url: string; branch: string | null }> = {}) {
  return {
    effectId: "eff_1",
    commandId: "cmd_1",
    body: { type: "project.clone", payload: { machineId: "mch_1", url: "ssh://bot@h.example/acme/repo.git", targetPath: "/home/u/repo", branch: null, name: "repo", ...over } },
  } as unknown as EffectRecord & { body: { type: "project.clone"; payload: { machineId: string; url: string; targetPath: string; branch: string | null; name: string } } };
}

function setup(session: CloneSession | null, machine = true) {
  const clock = new FakeClock();
  const tracker = new CloneTracker(clock);
  const store = { get: (_t: string, id: string) => (machine && id === "mch_1" ? fx.machine() : undefined) } as never;
  const handler = createProjectCloneHandler({ store, session: () => session, tracker, redact: (t) => t.replaceAll("s3cret", "[已打码]"), newCloneId: () => "clone_0123456789abcdef" });
  return { tracker, handler, clock };
}

const ctx = () => ({ attempt: 1, signal: new AbortController().signal });

describe("project.clone 动作（本机，10.3）", () => {
  it("成功：发给助手（带新的 cloneId、本机的取消信号），进度按 cloneId 记下，结果是 realpath 和默认分支", async () => {
    const session = fakeSession(async (p, s) => {
      s.emit({ event: "clone.progress", cloneId: p.cloneId, phase: "Receiving objects", percent: 40 });
      s.emit({ event: "clone.progress", cloneId: "clone_ffffffffffffffff", phase: "别人的", percent: 90 });
      s.emit({ event: "clone.progress", cloneId: p.cloneId, phase: "x", percent: 500 });
      s.emit({ event: "proc.exited", processId: "p", code: 0, signal: null });
      expect(t.tracker.get("eff_1")).toMatchObject({ state: "running", phase: "Receiving objects", percent: 40 });
      return { rootPath: "/data/u/repo", defaultBranch: "trunk" };
    });
    const t = setup(session);
    const c = ctx();
    await expect(t.handler(effect({ branch: "trunk" }), c)).resolves.toEqual({ rootPath: "/data/u/repo", defaultBranch: "trunk" });
    expect(session.calls).toEqual([
      { op: "project.clone", params: { cloneId: "clone_0123456789abcdef", url: "ssh://bot@h.example/acme/repo.git", targetPath: "/home/u/repo", branch: "trunk" }, signal: c.signal },
    ]);
    expect(session.listeners.size).toBe(0);
    expect(t.tracker.list("mch_1")).toEqual([
      expect.objectContaining({ effectId: "eff_1", commandId: "cmd_1", url: "ssh://***@h.example/acme/repo.git", state: "succeeded", percent: 100, rootPath: "/data/u/repo", message: null }),
    ]);
  });

  it("助手报错：不重试（EffectFatalError），原因带错误码的说明和打码后的 stderr", async () => {
    const t = setup(fakeSession(async () => Promise.reject(new RemoteOpError("clone_failed", "git clone 退出码 128：\nfatal: https://bot@h/x token s3cret"))));
    const err = await t.handler(effect(), ctx()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EffectFatalError);
    expect((err as EffectFatalError).failureKind).toBe("git");
    expect((err as Error).message).toBe("clone 失败：git clone 退出码 128：\nfatal: https://***@h/x token [已打码]");
    expect(t.tracker.get("eff_1")).toMatchObject({ state: "failed", message: (err as Error).message });
    const e2 = await setup(fakeSession(async () => Promise.reject(new RemoteOpError("target_exists", "目标 /home/u/repo 已经存在")))).handler(effect(), ctx()).catch((e: unknown) => e);
    expect((e2 as Error).message).toContain("目标目录已经存在、又不是空目录");
  });

  it("连接断了：不重试，写明目标没动", async () => {
    const t = setup(fakeSession(async () => Promise.reject(new ConnectionClosedError("断了"))));
    await expect(t.handler(effect(), ctx())).rejects.toMatchObject({ name: "EffectFatalError", message: expect.stringContaining("目标目录没动；不自动重试") });
  });

  it("机器没连着：直接失败，不等它连上；机器删了也直接失败", async () => {
    const t = setup(null);
    await expect(t.handler(effect(), ctx())).rejects.toMatchObject({ name: "EffectFatalError", message: expect.stringContaining("没连着") });
    expect(t.tracker.get("eff_1")?.state).toBe("failed");
    await expect(setup(fakeSession(async () => ({})), false).handler(effect(), ctx())).rejects.toBeInstanceOf(EffectFatalError);
  });

  it("每台机器只在内存里留最近 20 次，新的在前", () => {
    const tracker = new CloneTracker(new FakeClock());
    for (let i = 0; i < 25; i++) tracker.start({ effectId: `eff_${i}`, commandId: `cmd_${i}`, machineId: "mch_1", url: "u", targetPath: `/r${i}` });
    tracker.start({ effectId: "eff_x", commandId: "cmd_x", machineId: "mch_2", url: "u", targetPath: "/x" });
    const list = tracker.list("mch_1");
    expect(list).toHaveLength(20);
    expect(list[0]?.effectId).toBe("eff_24");
    expect(list.at(-1)?.effectId).toBe("eff_5");
    expect(tracker.list("mch_2")).toHaveLength(1);
  });
});

describe("clone 好了以后的登记情况（cloneView，EDGE-3）", () => {
  const done = (over: Partial<CloneStatus> = {}): CloneStatus => ({
    effectId: "eff_1",
    commandId: "cmd_1",
    machineId: "mch_1",
    url: "https://h/a",
    targetPath: "/home/u/a",
    state: "succeeded",
    phase: null,
    percent: 100,
    message: null,
    rootPath: "/home/u/a",
    startedAt: "2026-11-30T00:00:00.000Z",
    updatedAt: "2026-11-30T00:01:00.000Z",
    ...over,
  });
  const store = (o: { running?: boolean; project?: { id: string; createdAt: string } | null }) =>
    ({
      effects: (w: { effectId?: string; status?: readonly string[] }) =>
        o.running && w.effectId === "eff_1" && w.status?.includes("running") ? [{ effectId: "eff_1", status: "running" }] : [],
      find: (c: string, w: { machineId?: string; rootPath?: string }) =>
        c === "projects" && o.project && w.machineId === "mch_1" && w.rootPath === "/home/u/a" ? [{ id: o.project.id, createdAt: o.project.createdAt }] : [],
    }) as never;

  it("core 还没处理完结果：pending", () => {
    expect(cloneView(store({ running: true }), done())).toMatchObject({ registration: "pending", projectId: null });
  });
  it("处理完了、clone 回结果之后建的项目：registered，带项目编号", () => {
    expect(cloneView(store({ project: { id: "prj_1", createdAt: "2026-11-30T00:01:00.500Z" } }), done())).toMatchObject({ registration: "registered", projectId: "prj_1" });
  });
  it("目录早就登记过：existing，链到那个项目", () => {
    expect(cloneView(store({ project: { id: "prj_old", createdAt: "2026-01-01T00:00:00.000Z" } }), done())).toMatchObject({ registration: "existing", projectId: "prj_old" });
  });
  it("处理完了却没有项目（服务器删了、目录不合格）：not_registered", () => {
    expect(cloneView(store({ project: null }), done())).toMatchObject({ registration: "not_registered", projectId: null });
  });
  it("还在跑、失败的：两项都是 null", () => {
    expect(cloneView(store({ running: true }), done({ state: "running", rootPath: null }))).toMatchObject({ registration: null, projectId: null });
    expect(cloneView(store({}), done({ state: "failed", rootPath: null, message: "x" }))).toMatchObject({ registration: null, projectId: null });
  });
});

describe("GET /machines/:id/clones", () => {
  it("成功的带上登记情况", async () => {
    const tracker = new CloneTracker(new FakeClock());
    tracker.start({ effectId: "eff_9", commandId: "cmd_9", machineId: "mch_1", url: "https://h/a", targetPath: "/home/u/a" });
    tracker.finish("eff_9", { ok: true, rootPath: "/home/u/a" });
    const h = await makeHarness({ projectClones: (id) => tracker.list(id) });
    h.store.append({ type: "machine.updated", payload: fx.machine() });
    const r = await h.request("GET", "/api/v1/machines/mch_1/clones");
    // 动作记录不在（已经处理完）、也没有项目：没登记上
    expect(await r.json()).toEqual({ machineId: "mch_1", items: [expect.objectContaining({ effectId: "eff_9", state: "succeeded", registration: "not_registered", projectId: null })] });
  });
  it("给这台机器的进度；没有的机器 404；只认网页会话", async () => {
    const tracker = new CloneTracker(new FakeClock());
    tracker.start({ effectId: "eff_1", commandId: "cmd_1", machineId: "mch_1", url: "https://h/a", targetPath: "/home/u/a" });
    const h = await makeHarness({ projectClones: (id) => tracker.list(id) });
    h.store.append({ type: "machine.updated", payload: fx.machine() });
    const r = await h.request("GET", "/api/v1/machines/mch_1/clones");
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ machineId: "mch_1", items: [expect.objectContaining({ effectId: "eff_1", state: "running", targetPath: "/home/u/a" })] });
    expect((await h.request("GET", "/api/v1/machines/mch_nope/clones")).status).toBe(404);
    expect(routeAccess("GET", "/api/v1/machines/mch_1/clones")).toBe("web");
  });
});
