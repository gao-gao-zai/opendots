// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 7 L1 块（m7-spec 第 10 节，D-354）：project.clone 的校验、排动作；clone 的结果回来时登记成项目，失败发通知。
import { describe, expect, it } from "vitest";
import { GIT_OK_FACTS } from "./m7-git-facts.ts";
import { cloneBranchProblem, cloneUrlProblem, effectQueueKey, isProcessBound, type CommandBodyInput, type Machine } from "@opendots/contracts";
import { USER_ONLY_COMMANDS } from "../src/decide.ts";
import { CoreSim } from "../src/testing.ts";
import { setup } from "./regress/helpers.ts";

const KEY_A = `SHA256:${"A".repeat(43)}`;

function createMachine(s: CoreSim, name = "gpu1") {
  const r = s.run("user", { type: "machine.create", payload: { name, sshAlias: name, singleUserAck: true } } as CommandBodyInput);
  return (r.result as { machineId: string }).machineId;
}

function markReady(s: CoreSim, machineId: string, over: Partial<Machine> = {}) {
  const m = s.get("machines", machineId);
  const facts = (m.facts ?? GIT_OK_FACTS) as Machine["facts"];
  s.state.applyEvent({ type: "machine.updated", payload: { ...m, hostKeys: [KEY_A], link: { state: "ready", reason: null, since: s.now }, facts, ...over } });
}

function readyMachine(s = new CoreSim()) {
  const machineId = createMachine(s);
  markReady(s, machineId);
  return { s, machineId };
}

const clone = (machineId: string, over: Record<string, unknown> = {}) =>
  ({ type: "project.clone", payload: { machineId, url: "https://github.com/acme/repo.git", targetPath: "/home/u/repo", ...over } }) as CommandBodyInput;

describe("project.clone：只有你能发（m7-spec 10.1、12.2，D-352、D-354）", () => {
  it("在 USER_ONLY_COMMANDS 里；Dot、平台、外部程序发都是 forbidden，不排动作", () => {
    expect(USER_ONLY_COMMANDS.has("project.clone")).toBe(true);
    const { s } = setup();
    const machineId = createMachine(s);
    markReady(s, machineId);
    for (const actor of ["dot", "runtime", "watchdog", "client", "executor"] as const) {
      const r = s.try(actor, clone(machineId), actor === "client" ? "cmd:client:tok_x:1" : undefined);
      expect(r, actor).toMatchObject({ ok: false });
      expect(["forbidden", "invalid_token"]).toContain((r as { code: string }).code);
    }
    expect(s.pending("project.clone")).toHaveLength(0);
  });

  it("动作排在 machine:<编号> 队列里，重启后取消（不自动重试，10.3 第 4 步）", () => {
    const { s, machineId } = readyMachine();
    const r = s.run("user", clone(machineId, { branch: "dev", name: "仓库" }));
    const e = s.one("project.clone");
    expect(e.queueKey).toBe(`machine:${machineId}`);
    expect(effectQueueKey(e.body, e.effectId)).toBe(`machine:${machineId}`);
    expect(e.body.payload).toEqual({ machineId, url: "https://github.com/acme/repo.git", targetPath: "/home/u/repo", branch: "dev", name: "仓库" });
    expect(r.result).toEqual({ machineId, targetPath: "/home/u/repo", effectId: e.effectId });
    expect(isProcessBound("project.clone")).toBe(true);
  });

  it("没给名字时用目标目录的最后一段（去掉 .git）；没给分支为 null", () => {
    const { s, machineId } = readyMachine();
    s.run("user", clone(machineId, { targetPath: "/srv/code/tool.git" }));
    expect(s.one("project.clone").body.payload).toMatchObject({ name: "tool", branch: null });
  });
});

describe("project.clone：拒绝的情况（10.1、10.2）", () => {
  it("机器不在、停用了、没连上都拒绝", () => {
    const s = new CoreSim();
    expect(s.try("user", clone("mch_nope"))).toMatchObject({ ok: false, code: "not_found" });
    const machineId = createMachine(s);
    expect(s.try("user", clone(machineId))).toMatchObject({ ok: false, code: "invalid_state", message: expect.stringContaining("没连上") });
    for (const state of ["offline", "connecting", "identity_changed", "host_key_changed", "auth_failed", "unsupported"] as const) {
      markReady(s, machineId, { link: { state, reason: null, since: s.now } });
      expect(s.try("user", clone(machineId)), state).toMatchObject({ ok: false, code: "invalid_state" });
    }
    markReady(s, machineId, { enabled: false });
    expect(s.try("user", clone(machineId))).toMatchObject({ ok: false, code: "invalid_state", message: expect.stringContaining("停用") });
    expect(s.pending("project.clone")).toHaveLength(0);
  });

  it("地址照 10.2 的表：https、ssh、scp 写法收；http、file、<协议>::、以 - 开头、空白、控制字符、带口令的拒绝", () => {
    const { s, machineId } = readyMachine();
    const ok = ["https://github.com/acme/repo.git", "ssh://git@github.com/acme/repo.git", "git@github.com:acme/repo.git", "ssh://git@[::1]:2222/r", "https://h.example:8443/a/b"];
    const bad: [string, string][] = [
      ["http://github.com/acme/repo.git", "https"],
      ["file:///srv/repo.git", "file"],
      ["ext::sh -c touch% /tmp/x", "空白"],
      ["ext::sh", "<协议>::"],
      ["fd::3", "<协议>::"],
      ["-uhttps://x/y", "- 开头"],
      ["https://github.com/acme/repo.git --upload-pack=x", "空白"],
      ["https://github.com/a\nb", "控制字符"],
      ["https://user:token@github.com/a/b.git", "口令"],
      ["https://ghp_0123456789abcdef@github.com/a/b.git", "用户名"],
      ["/srv/repo.git", "本机路径"],
      ["git@-oProxyCommand=x:a/b", "三种写法"],
      ["https://-host/a", "- 开头"],
    ];
    for (const [i, url] of ok.entries()) {
      expect(cloneUrlProblem(url), url).toBeNull();
      expect(s.try("user", clone(machineId, { url, targetPath: `/home/u/r${i}` })), url).toMatchObject({ ok: true });
    }
    for (const [url, word] of bad) {
      expect(cloneUrlProblem(url), url).toContain(word);
      expect(s.try("user", clone(machineId, { url, targetPath: "/home/u/x" })), url).toMatchObject({ ok: false, code: "bad_request" });
    }
  });

  it("分支不能以 - 开头、不能有 .. 和空白；目标不能是 /、不能是相对路径、名字里不能带临时目录的标记", () => {
    const { s, machineId } = readyMachine();
    for (const branch of ["-x", "a..b", "a b", "a~1", "x.lock", "/a", "a/"]) {
      expect(cloneBranchProblem(branch), branch).not.toBeNull();
      expect(s.try("user", clone(machineId, { branch })), branch).toMatchObject({ ok: false, code: "bad_request" });
    }
    expect(cloneBranchProblem("feature/x-1.2")).toBeNull();
    expect(s.try("user", clone(machineId, { targetPath: "/" }))).toMatchObject({ ok: false, code: "bad_request" });
    // 不是规范化的 posix 绝对路径的，命令结构（posixAbsPath()）就不收
    expect(() => s.try("user", clone(machineId, { targetPath: "repo" }))).toThrow();
    expect(() => s.try("user", clone(machineId, { targetPath: "/home/u/../etc" }))).toThrow();
    expect(s.try("user", clone(machineId, { targetPath: "/home/u/r.opendots-clone-0123456789abcdef" }))).toMatchObject({ ok: false, code: "bad_request" });
    expect(s.pending("project.clone")).toHaveLength(0);
  });

  it("目标目录已经登记成项目、或者正在往同一个目录 clone：conflict", () => {
    const { s, machineId } = readyMachine();
    s.run("user", { type: "project.create", payload: { name: "已有", rootPath: "/home/u/old", isGitRepo: true, machineId } });
    expect(s.try("user", clone(machineId, { targetPath: "/home/u/old" }))).toMatchObject({ ok: false, code: "conflict" });
    s.run("user", clone(machineId));
    expect(s.try("user", clone(machineId))).toMatchObject({ ok: false, code: "conflict", message: expect.stringContaining("正在") });
    // 别的目录、别的机器不挡
    expect(s.try("user", clone(machineId, { targetPath: "/home/u/repo2" }))).toMatchObject({ ok: true });
    const other = createMachine(s, "gpu2");
    markReady(s, other);
    expect(s.try("user", clone(other))).toMatchObject({ ok: true });
  });
});

describe("project.clone 的结果（10.3）", () => {
  it("成功：照 project.create 登记成这台机器上的项目（路径用服务器 realpath 过的），根工作区 ready，不发通知", () => {
    const { s, machineId } = readyMachine();
    s.run("user", clone(machineId, { name: "仓库" }));
    const e = s.one("project.clone");
    s.succeed<"project.clone">(e, { rootPath: "/data/u/repo", defaultBranch: "trunk" });
    const [prj] = s.state.find("projects", { machineId });
    expect(prj).toMatchObject({ name: "仓库", rootPath: "/data/u/repo", defaultBranch: "trunk", isGitRepo: true, machineId, copyIgnoredFiles: [] });
    const [ws] = s.state.find("workspaces", { projectId: prj!.id });
    expect(ws).toMatchObject({ kind: "project_root", status: "ready", path: "/data/u/repo", machineId });
    expect(s.state.find("notifications", { kind: "project_clone" })).toHaveLength(0);
  });

  it("成功但 HEAD 不指分支：默认分支用你给的分支，没给用 main；结果回来时机器断了也照样登记", () => {
    const { s, machineId } = readyMachine();
    s.run("user", clone(machineId, { branch: "v1", targetPath: "/home/u/a" }));
    s.run("user", clone(machineId, { targetPath: "/home/u/b" }));
    const [a, b] = s.pending("project.clone");
    markReady(s, machineId, { link: { state: "offline", reason: "断了", since: s.now } });
    s.succeed<"project.clone">(a!, { rootPath: "/home/u/a", defaultBranch: null });
    s.succeed<"project.clone">(b!, { rootPath: "/home/u/b", defaultBranch: null });
    expect(s.state.find("projects", { machineId, rootPath: "/home/u/a" })[0]?.defaultBranch).toBe("v1");
    expect(s.state.find("projects", { machineId, rootPath: "/home/u/b" })[0]?.defaultBranch).toBe("main");
  });

  it("失败：不登记，发一条 project_clone 通知，带原因、写明目标目录没动、不自动重试；地址里的用户信息打码", () => {
    const { s, machineId } = readyMachine();
    s.run("user", clone(machineId, { url: "ssh://bot@github.com/acme/repo.git" }));
    s.fail(s.one("project.clone"), "clone 失败：fatal: repository not found", { failureKind: "other", message: "clone 失败：fatal: repository not found" });
    expect(s.state.find("projects", {})).toHaveLength(0);
    const [n] = s.state.find("notifications", { kind: "project_clone" });
    expect(n?.title).toBe("在服务器 gpu1 上 clone ssh://***@github.com/acme/repo.git 没成");
    expect(n?.body).toContain("repository not found");
    expect(n?.body).toContain("目标目录 /home/u/repo 没动");
    expect(n?.body).toContain("不会自动重试");
  });

  it("成功但目录已经登记过、或者服务器报的路径不合格：不重复登记，发通知", () => {
    const { s, machineId } = readyMachine();
    s.run("user", clone(machineId, { targetPath: "/home/u/a" }));
    s.run("user", clone(machineId, { targetPath: "/home/u/b" }));
    const [a, b] = s.pending("project.clone");
    // clone 期间有人把同一个 realpath 登记了
    s.run("user", { type: "project.create", payload: { name: "抢先", rootPath: "/real/a", isGitRepo: true, machineId } });
    s.succeed<"project.clone">(a!, { rootPath: "/real/a", defaultBranch: "main" });
    s.succeed<"project.clone">(b!, { rootPath: "/home/u/../etc", defaultBranch: "main" });
    expect(s.state.find("projects", { machineId }).map((p) => p.name)).toEqual(["抢先"]);
    const titles = s.state.find("notifications", { kind: "project_clone" }).map((n) => n.title);
    expect(titles).toEqual(expect.arrayContaining([expect.stringContaining("已经登记过"), expect.stringContaining("目录不合格")]));
  });

  it("机器删了：排着的 clone 跟着取消，结果到得晚也不登记", () => {
    const { s, machineId } = readyMachine();
    s.run("user", clone(machineId));
    const e = s.one("project.clone");
    s.run("user", { type: "machine.delete", payload: { machineId } });
    expect(s.pending("project.clone")).toHaveLength(0);
    expect(s.state.effectRows.get(e.effectId)?.status).toBe("cancelled");
  });
});
