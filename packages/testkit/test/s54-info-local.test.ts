// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 54（m2-spec 9.2）：信息搜集（本地）。专业 Dot 只能读选定的工作区，allowedDirs 只对总 Dot 生效；
// 拒绝读取列表里的文件、整个数据目录（本任务的 worktree 除外）、.env、.git/config、.bash_history、..、指向外面的符号链接、
// 硬链接到外面的文件、FIFO 都被拒，打开 FIFO 不卡住平台；内容里的私钥被换成占位符；病态正则在时限内中止，平台照常响应；
// 总 Dot 读不了工作区；本地任务没有联网的工具；排队期间工作区被删掉，开始时按失败处理（4.3）。
// 用的是平台自己接上的本地读取（createOpenDots 不传 localTools）：项目目录、外面的目录、允许总 Dot 读的目录都是临时目录。
// 项目目录里放着平台的数据目录和主密钥（<项目>/data、<项目>/keys），用来测"数据目录整个拒绝、本任务的 worktree 除外"。
// 不调用任何真实模型，不联网，不碰真实的主目录。
import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { Scenario, allText, fauxAssistantMessage, fauxToolCall, hit, htmlPage, infoToolNames, makeRepo } from "../src/index.ts";
import { call, heldStep, pair, releaseAllHeld, systemPromptOf, toolExchanges } from "./helpers/g4-info.ts";

vi.setConfig({ testTimeout: 120_000 });

let s: Scenario | null = null;
const scratch: string[] = [];
afterEach(async () => {
  releaseAllHeld();
  await s?.close();
  s = null;
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
});

const ENV_SECRET = "envsecret-0b1c2d3e4f5a";
const OUTSIDE_SECRET = "外面的秘密-9a8b7c";
const KEY_BODY = "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZWQyNTUxOQ";
const PEM = `-----BEGIN OPENSSH PRIVATE KEY-----\n${KEY_BODY}\nAAAAIKJ0eXBlc2NyaXB0LWZha2Uta2V5LWZvci10ZXN0cw\n-----END OPENSSH PRIVATE KEY-----`;
const PLACEHOLDER = "[已隐去：疑似密钥]";

interface Env {
  sc: Scenario;
  /** 项目目录（也是项目根目录这个工作区的路径），里面有 data/（数据目录）和 keys/（主密钥）。 */
  proj: string;
  /** 项目以外的目录：符号链接、硬链接指向这里。 */
  outside: string;
  /** 设置里允许总 Dot 读的目录。 */
  allowed: string;
  /** 项目根目录这个工作区。 */
  rootWs: string;
}

function tempDir(prefix: string): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  scratch.push(d);
  return d;
}

/** 建项目目录（git 仓库）、外面的目录、允许总 Dot 读的目录；起平台（数据目录在项目目录里），建项目、专业 Dot「小点」和总 Dot。 */
async function setup(opts: { http?: boolean } = {}): Promise<Env> {
  const proj = realpathSync(mkdtempSync(join(tmpdir(), "opendots-s54-")));
  const outside = tempDir("opendots-s54-out-");
  const allowed = tempDir("opendots-s54-allowed-");
  makeRepo(proj, {
    "README.md": "# demo\n项目根目录的说明。\n",
    "docs/guide.md": "使用指南：先装依赖，再跑测试。\n",
    ".env": `API_TOKEN=${ENV_SECRET}\n`,
    ".bash_history": `export API_TOKEN=${ENV_SECRET}\n`,
    "config/deploy.txt": `部署说明\n${PEM}\n部署完成。\n`,
    "logs/slow.txt": `${"a".repeat(40)}!\n`,
    ".gitignore": "data/\nkeys/\n",
  });
  writeFileSync(join(outside, "secret.txt"), `${OUTSIDE_SECRET}\n`);
  writeFileSync(join(outside, "hard-secret.txt"), `${OUTSIDE_SECRET}（硬链接）\n`);
  symlinkSync(join(outside, "secret.txt"), join(proj, "docs", "outside-link.txt"));
  linkSync(join(outside, "hard-secret.txt"), join(proj, "docs", "hard.txt"));
  mkdirSync(join(allowed, "sub"));
  writeFileSync(join(allowed, "sub", "notes.txt"), "允许总 Dot 读的笔记。\n");

  const sc = await Scenario.create({ dataDir: join(proj, "data"), repo: proj, ...(opts.http ? { http: true } : {}) });
  s = sc;
  // 复用数据目录的场景不自己建项目和 Dot、也不管临时目录：这里建好，并让它关掉时删掉项目目录。
  sc.ownsRoot = true;
  const prj = (await sc.run("user", { type: "project.create", payload: { name: "demo", rootPath: proj, isGitRepo: true, defaultBranch: "main" } })) as { projectId: string };
  sc.projectId = prj.projectId;
  const model = { provider: "faux", modelId: "faux-1" };
  const dot = (await sc.run("user", { type: "dot.create", payload: { name: "小点", charter: "帮你管项目", model, projectIds: [prj.projectId] } })) as { dotId: string };
  sc.dotId = dot.dotId;
  sc.dots["小点"] = dot.dotId;
  const chief = (await sc.run("user", { type: "dot.create", payload: { name: "总管", charter: "统筹各个专业 Dot", role: "chief", model, projectIds: [] } })) as { dotId: string };
  sc.chiefDotId = chief.dotId;
  await sc.settle();
  expect(sc.root).toBe(proj);
  const rootWs = sc.one("workspaces", { projectId: prj.projectId, kind: "project_root" });
  expect(rootWs).toMatchObject({ path: proj, status: "ready" });
  await sc.info.enable({ sources: [] });
  return { sc, proj, outside, allowed, rootWs: rootWs.id };
}

/** 专业 Dot 申请一个 worktree（在数据目录下），等它建好。 */
async function worktree(sc: Scenario, shortName: string): Promise<{ id: string; path: string }> {
  const r = await sc.dotTool<{ workspaceId: string }>("workspace_request", { projectId: sc.projectId, kind: "worktree", shortName });
  await sc.until(`worktree ${shortName} 建好`, () => sc.get("workspaces", r.workspaceId).status === "ready");
  const ws = sc.get("workspaces", r.workspaceId);
  expect(ws.path.startsWith(join(sc.dataDir, "worktrees"))).toBe(true);
  return { id: ws.id, path: ws.path };
}

/** 读：一个本地任务里一次调好几个工具（同一条回复），返回每次调用的结果（按调用的顺序）。 */
async function readAll(
  sc: Scenario,
  calls: { tool: string; args: Record<string, unknown> }[],
  opts: { dotId?: string; workspaceIds?: string[]; paths?: string[] } = {},
): Promise<{ id: string; results: string[]; ctx: TranscriptContext }> {
  const r = await sc.info.start(`本地读取 ${Math.random().toString(36).slice(2)}`, { mode: "local", ...opts });
  let ctx: TranscriptContext | null = null;
  sc.info.model
    .for(r.infoTaskId)
    .script(fauxAssistantMessage(calls.map((c, i) => fauxToolCall(c.tool, c.args as Parameters<typeof fauxToolCall>[1], { id: `c${i}` }))))
    .script((c) => {
      ctx = c;
      return fauxAssistantMessage(fauxToolCall("submit_result", { summary: "读完了" }));
    });
  await sc.settle();
  expect(sc.info.task(r.infoTaskId).status).toBe("completed");
  expect(ctx).not.toBeNull();
  const byId = new Map(toolExchanges(ctx!).map((e) => [e.id, e.text]));
  return { id: r.infoTaskId, results: calls.map((_, i) => byId.get(`c${i}`) ?? ""), ctx: ctx! };
}

const read = (path: string) => ({ tool: "read_file", args: { path } });

describe("场景 54：信息搜集（本地）", () => {
  it("场景 54：专业 Dot 只能读选定的工作区；数据目录整个拒绝（本任务的 worktree 除外），拒绝读取列表里的文件也拒", async () => {
    const { sc, proj, rootWs } = await setup();
    const w = await worktree(sc, "notes");
    const other = await worktree(sc, "other");

    // 只选 worktree：读到的是 worktree 里的文件，项目目录、别的 worktree 都不在范围里。
    const onlyW = await readAll(sc, [read("README.md"), read(join(w.path, "docs", "guide.md")), read(join(proj, "README.md")), read(join(other.path, "README.md"))], {
      workspaceIds: [w.id],
    });
    expect(sc.info.task(onlyW.id).scope).toMatchObject({ roots: [w.path], workspaceIds: [w.id] });
    expect(onlyW.results[0]).toContain("项目根目录的说明。");
    expect(onlyW.results[1]).toContain("使用指南");
    expect(onlyW.results[2]).toContain(`${join(proj, "README.md")} 不在可读的范围里`);
    expect(onlyW.results[3]).toContain(`${join(other.path, "README.md")} 不在可读的范围里`);

    // 选项目根目录和 worktree：数据目录在项目目录里，整个不读，只有本任务选的 worktree 能读；拒绝读取列表里的（数据库、任务文件）也拒。
    const both = await readAll(
      sc,
      [
        read(join(w.path, "README.md")),
        read(join(other.path, "README.md")),
        { tool: "list_dir", args: { path: "data" } },
        read(join(proj, "data", "opendots.db")),
        read("README.md"),
      ],
      { workspaceIds: [rootWs, w.id] },
    );
    expect(sc.info.task(both.id).scope.roots).toEqual([proj, w.path]);
    expect(both.results[0]).toContain("项目根目录的说明。");
    expect(both.results[0]).not.toContain("数据目录");
    expect(both.results[1]).toContain("是 OpenDots 的数据目录，不读");
    expect(both.results[2]).toContain("是 OpenDots 的数据目录，不读");
    expect(both.results[3]).toContain("在拒绝读取的列表里");
    expect(both.results[4]).toContain("项目根目录的说明。");
    // 不选工作区时是绑定项目的项目目录：worktree 在数据目录里，读不到。
    const dflt = await readAll(sc, [read(join(w.path, "README.md"))]);
    expect(sc.info.task(dflt.id).scope).toMatchObject({ roots: [proj], workspaceIds: [rootWs] });
    expect(dflt.results[0]).toContain("是 OpenDots 的数据目录，不读");
    // 被拒的读取记进日志（local_denied）。
    expect(sc.info.log(both.id).filter((e) => e.tool === "local_denied").length).toBe(3);

    // 只能选自己绑定的项目里的工作区：别的项目（不归小点管）的项目目录选不了，任务没建起来。
    const otherProj = tempDir("opendots-s54-other-");
    writeFileSync(join(otherProj, "README.md"), "别的项目的说明。\n");
    const p2 = (await sc.run("user", { type: "project.create", payload: { name: "other", rootPath: otherProj } })) as { projectId: string };
    await sc.settle();
    const otherWs = sc.one("workspaces", { projectId: p2.projectId, kind: "project_root" });
    const before = sc.info.tasks().length;
    const foreign = await sc.try("dot", {
      type: "info.start",
      payload: { dotId: sc.dotId, mode: "local", question: "读别的项目", workspaceIds: [otherWs.id], paths: [], workOrderId: null, dedupeKey: null },
    });
    expect(foreign).toMatchObject({ status: "rejected", code: "forbidden", message: `工作区 ${otherWs.id} 不属于你绑定的项目` });
    expect(sc.info.tasks()).toHaveLength(before);
  });

  it("场景 54：.env、.git/config、.bash_history、主密钥、..、指向外面的符号链接、硬链接到外面的文件都被拒；私钥换成占位符", async () => {
    const { sc, proj } = await setup({ http: true });
    const cookie = await pair(sc);
    const r = await readAll(sc, [
      read(".env"),
      read(".git/config"),
      read(".bash_history"),
      read(join(proj, "keys", "master.key")),
      read("../README.md"),
      read("docs/../README.md"),
      read("docs/outside-link.txt"),
      read("docs/hard.txt"),
      { tool: "list_dir", args: { path: "docs" } },
      { tool: "grep", args: { pattern: "秘密" } },
      read("config/deploy.txt"),
      { tool: "grep", args: { pattern: "AAAA" } },
      // 主密钥（不在默认位置时拒绝的是文件本身）：所在的目录能列，主密钥文件标"不可读"。
      { tool: "list_dir", args: { path: "keys" } },
      { tool: "list_dir", args: { path: "." } },
    ]);
    const [env, gitConfig, history, masterKey, up, upInside, symlink, hard, listing, grepOutside, deploy, grepKey, keysDir, rootListing] = r.results;
    expect(env).toContain("按名字拒绝读取（.env：可能有密钥或凭据）");
    expect(gitConfig).toContain("按名字拒绝读取（.git：可能有密钥或凭据）");
    expect(history).toContain("按名字拒绝读取（.bash_history：可能有密钥或凭据）");
    expect(masterKey).toContain("按名字拒绝读取（master.key");
    expect(up).toContain("路径里不能有 ..");
    expect(upInside).toContain("路径里不能有 ..");
    expect(symlink).toContain("outside-link.txt 是符号链接，指向可读范围以外");
    expect(hard).toContain("是硬链接（同一个文件还有别的名字），不读");
    expect(keysDir).toMatch(/master\.key +（不可读）/);
    // 列目录照常，被拒的名字照样列出、标"不可读"（4.3 第 3 条）：FIFO、硬链接、指向外面的链接只列名字；
    // grep 不进链接、不读硬链接和 FIFO，外面的内容一个字都没读到。
    expect(listing).toContain("guide.md");
    expect(listing).toMatch(/hard\.txt +\d+ 字节（硬链接，不可读）/);
    expect(listing).toMatch(/outside-link\.txt +（符号链接，指向可读范围以外，不可读）/);
    expect(rootListing).toMatch(/\.env +（不可读）/);
    expect(rootListing).toMatch(/\.bash_history +（不可读）/);
    expect(grepOutside).toContain("0 条");
    // 私钥换成占位符：块里的内容不出来，grep 也不返回私钥里的行。
    expect(deploy).toContain("部署说明");
    expect(deploy).toContain(PLACEHOLDER);
    expect(deploy).toContain("部署完成。");
    expect(deploy).not.toContain(KEY_BODY);
    expect(grepKey).not.toContain(KEY_BODY);
    const all = allText(r.ctx);
    for (const leak of [ENV_SECRET, OUTSIDE_SECRET, KEY_BODY]) expect(all).not.toContain(leak);
    expect(sc.info.log(r.id).filter((e) => e.tool === "local_denied").length).toBe(8);

    // 被拒的读取不影响之后的 HTTP 请求。
    const got = await call(sc, "GET", `/api/v1/info-tasks/${r.id}`, { cookie });
    expect(got.status).toBe(200);
    expect(JSON.parse(got.body)).toMatchObject({ id: r.id, status: "completed" });
  });

  // mkfifo 是 POSIX 文件类型；Windows 的命名管道不是工作区里的 FIFO。
  it.runIf(process.platform !== "win32")("场景 54：POSIX FIFO 被拒，列目录和 grep 不打开它，平台继续响应", async () => {
    const { sc, proj } = await setup({ http: true });
    execFileSync("mkfifo", [join(proj, "docs", "pipe")]);
    const cookie = await pair(sc);
    const r = await readAll(sc, [read("docs/pipe"), { tool: "list_dir", args: { path: "docs" } }, { tool: "grep", args: { pattern: "秘密" } }]);
    expect(r.results[0]).toContain("不是普通文件（命名管道），不读");
    expect(r.results[1]).toMatch(/pipe +（命名管道，不可读）/);
    expect(r.results[2]).toContain("0 条");
    expect((await call(sc, "GET", `/api/v1/info-tasks/${r.id}`, { cookie })).status).toBe(200);
  });

  it("场景 54：病态正则在时限内中止（2 秒），中止前后平台照常响应", async () => {
    const { sc } = await setup({ http: true });
    const cookie = await pair(sc);
    const r = await sc.info.start("找慢的正则", { mode: "local" });
    let after: TranscriptContext | null = null;
    sc.info.model
      .for(r.infoTaskId)
      .call({ tool: "grep", args: { pattern: "^(a+)+$", regex: true, path: "logs" } })
      .script((ctx) => {
        after = ctx;
        return fauxAssistantMessage(fauxToolCall("submit_result", { summary: "正则太慢" }));
      });
    await sc.info.model.waitRequestOf(r.infoTaskId, 1);
    // grep 跑着的时候，网页接口一直有回应（正则在 worker 线程里，不占平台的事件循环）。
    const latencies: number[] = [];
    let grepDone = false;
    void sc.info.model.waitRequestOf(r.infoTaskId, 2).then(() => (grepDone = true));
    const t0 = Date.now();
    while (!grepDone) {
      const start = Date.now();
      const res = await call(sc, "GET", `/api/v1/info-tasks/${r.infoTaskId}`, { cookie });
      latencies.push(Date.now() - start);
      expect(res.status).toBe(200);
      if (Date.now() - t0 > 30_000) throw new Error("grep 30 秒还没结束");
    }
    await sc.settle();
    expect(sc.info.task(r.infoTaskId).status).toBe("completed");
    expect(latencies.length).toBeGreaterThanOrEqual(3);
    expect(Math.max(...latencies)).toBeLessThan(1500);
    const text = toolExchanges(after!).find((e) => e.name === "grep")!.text;
    expect(text).toContain("正则太慢，已中止，请改用字面量（在 logs/slow.txt 上超过 2 秒）。");
    const entry = sc.info.log(r.infoTaskId).find((e) => e.tool === "grep")!;
    expect(entry.durationMs).toBeGreaterThanOrEqual(1900);
    expect(entry.durationMs).toBeLessThan(15_000);
  });

  it("场景 54：allowedDirs 只对总 Dot 生效；总 Dot 读不了工作区", async () => {
    const { sc, proj, allowed, rootWs } = await setup();
    await sc.info.settings({ allowedDirs: [allowed] });

    // 总 Dot：只读 allowedDirs，项目目录（工作区）不在范围里。
    const chief = await readAll(sc, [read("sub/notes.txt"), read(join(allowed, "sub", "notes.txt")), read(join(proj, "README.md"))], { dotId: sc.chiefDotId });
    expect(sc.info.task(chief.id).scope).toMatchObject({ roots: [allowed], workspaceIds: [] });
    expect(chief.results[0]).toContain("允许总 Dot 读的笔记。");
    expect(chief.results[1]).toContain("允许总 Dot 读的笔记。");
    expect(chief.results[2]).toContain(`${join(proj, "README.md")} 不在可读的范围里`);
    // 总 Dot 指定工作区：直接被拒。
    const ws = await sc.try("dot", {
      type: "info.start",
      payload: { dotId: sc.chiefDotId, mode: "local", question: "读项目", workspaceIds: [rootWs], paths: [], workOrderId: null, dedupeKey: null },
    });
    expect(ws).toMatchObject({ status: "rejected", code: "forbidden", message: "总 Dot 不能读工作区：本地模式只读用户在设置里允许的目录" });

    // 专业 Dot：allowedDirs 对它不生效，读不到那个目录，也不能把它写进 paths。
    const spec = await readAll(sc, [read(join(allowed, "sub", "notes.txt")), read("README.md")]);
    expect(sc.info.task(spec.id).scope.roots).toEqual([proj]);
    expect(spec.results[0]).toContain(`${join(allowed, "sub", "notes.txt")} 不在可读的范围里`);
    expect(spec.results[1]).toContain("项目根目录的说明。");
    expect(systemPromptOf(spec.ctx)).not.toContain(allowed);
    const withPath = await sc.try("dot", {
      type: "info.start",
      payload: { dotId: sc.dotId, mode: "local", question: "读允许的目录", workspaceIds: [], paths: [join(allowed, "sub")], workOrderId: null, dedupeKey: null },
    });
    expect(withPath).toMatchObject({ status: "rejected", code: "bad_request" });
    expect((withPath as { message: string }).message).toContain("路径不在可读的根目录里");
  });

  it("场景 54：本地任务没有联网的工具（配了搜索来源和 MCP 服务也一样），什么都不外发", async () => {
    const { sc } = await setup();
    await sc.info.enable();
    sc.info.search.fallback = [hit("不该搜到", "http://docs.example.test/x", "")];
    const web = await sc.info.serve({ "/x": htmlPage("x", "不该抓到") });
    const mcp = await sc.info.startMcp({ tools: [{ name: "lookup", description: "查知识库" }] });
    await sc.info.addMcpServer(mcp, { id: "kb" });
    const mcpBefore = mcp.rpcMethods.length;

    const r = await sc.info.start("本地看看", { mode: "local" });
    let second: TranscriptContext | null = null;
    sc.info.model
      .for(r.infoTaskId)
      .call({ tool: "web_search", args: { query: "OpenDots" } }, { tool: "fetch_url", args: { url: web.url("/x") } }, { tool: "mcp__kb__lookup", args: {} })
      .script((ctx) => {
        second = ctx;
        return fauxAssistantMessage(fauxToolCall("submit_result", { summary: "只能读本地" }));
      });
    await sc.settle();
    const first = sc.info.model.requestsOf(r.infoTaskId)[0]!;
    expect(infoToolNames(first).sort()).toEqual(["grep", "list_dir", "read_file", "submit_result"]);
    expect(systemPromptOf(first)).toContain("模式：local（只读本地文件）。不能联网。");
    // 模型硬要调联网的工具：没有这些工具，什么都没发出去。
    expect(toolExchanges(second!).map((e) => e.name)).toEqual(["web_search", "fetch_url", "mcp__kb__lookup"]);
    expect(sc.info.search.queries).toEqual([]);
    expect(web.requests).toEqual([]);
    expect(mcp.rpcMethods.length).toBe(mcpBefore);
    expect(sc.info.log(r.infoTaskId).some((e) => e.outbound)).toBe(false);
  });

  it("场景 54：排队期间工作区被删掉，开始时按失败处理", async () => {
    const { sc } = await setup();
    const w = await worktree(sc, "gone");
    await sc.info.settings({ maxConcurrent: 1 });
    const h = heldStep();
    const busy = await sc.info.start("先占着名额");
    sc.info.model.for(busy.infoTaskId).script(h.step);
    await h.reached;
    const local = await sc.info.start("读那个 worktree", { mode: "local", workspaceIds: [w.id] });
    expect(sc.info.task(local.infoTaskId).status).toBe("queued");

    // 排队期间你把 worktree 清理掉了。
    await sc.run("user", { type: "workspace.remove", payload: { workspaceId: w.id } });
    await sc.waitFor("worktree 删掉", () => sc.get("workspaces", w.id).status === "removed");
    h.release();
    await sc.waitFor("本地任务结束", () => !["queued", "running"].includes(sc.info.task(local.infoTaskId).status));
    await sc.settle();

    const t = sc.info.task(local.infoTaskId);
    expect(t.status).toBe("failed");
    expect(t.failure?.kind).toBe("other");
    expect(t.failure?.message).toContain("读取范围不对");
    // 原因是开始时重新核对出来的：这个工作区已经不是 ready（不只是"目录不在了"）。
    expect(t.failure?.message).toContain(`工作区 ${w.id}`);
    expect(t.failure?.message).toMatch(/不是 ready[^\n]*removed|removed[^\n]*不是 ready/);
    // 没有去读，也没有请求模型。
    expect(sc.info.model.requestsOf(local.infoTaskId)).toHaveLength(0);
    const f = sc.find("deliveries", { dotId: sc.dotId, kind: "info_failed" }).filter((d) => d.attrs.info === local.infoTaskId);
    expect(f.map((d) => d.source)).toEqual(["platform", "external"]);
    expect(f[0]!.attrs).toMatchObject({ reason: "other" });
    expect(f[0]!.text).toContain("没有正常结束：运行出错了。");
    expect(f[1]!.text).toContain("读取范围不对");
  });
});
