// SPDX-License-Identifier: GPL-3.0-or-later
// 场景测试的外壳（m1-spec 9.4）：真的 OpenDots（数据库、总线、执行器、git、进程管理器、MCP、DotRuntime 全是真代码），
// 只换掉最外层的两个边界：Codex 适配器（FakeCodex）和 Dot 的模型（FauxDotModel）。
// 等待一律用"等某个状态出现"或"等执行器、Dot、总线都停下来"，不 sleep、不轮询时间。
// 里程碑 2（m2-spec 9.1）：`dots` 选项建总 Dot 和几个专业 Dot（`chief` 是建总 Dot 的快捷方式）；tell、dotTool 可以指定 Dot；
// advanceBy 按看门狗的步长推进时间；`sc.info` 是信息搜集的假模型、假搜索来源、本机网页和假 MCP 服务（scenario-info.ts）。
// 里程碑 5：Codex 当 Dot 大脑那一块（dotBrains.codex）默认换成 noRealCodexBrain，后台的 dotToolCheck 不起真的 codex。
// 平台的环境（hostEnv）给一个干净的主目录 <临时根目录>/home：平台的 git、检查用的 codex sandbox、Codex 大脑找 CODEX_HOME
// 都按它算，不读写开发机真的 ~/.codex、~/.gitconfig、~/.config（test-home.ts；指到真主目录时 Scenario.create 直接报错）。
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Actor, CommandBodyInput, CommandOutcome, DotToolName, DriverFactories } from "@opendots/contracts";
import type { Collection, Entities } from "@opendots/core";
import { dotCommandIdFor } from "@opendots/core/testing";
import { createOpenDots, type OpenDots, type OpenDotsOptions } from "@opendots/server";
import { FakeCodex, noRealCodexBrain, type FakeCodexOptions, type TurnScript } from "./fake-codex.ts";
import { FauxDotModel, fauxAssistantMessage, fauxToolCall, lastToolResult } from "./faux-dot.ts";
import { ManualClock } from "./manual-clock.ts";
import { ScenarioInfo, type ScenarioInfoOptions } from "./scenario-info.ts";
import { reapScenarioProcesses, spawnedBy, trackScenarioProcesses, type ScenarioProcess } from "./scenario-processes.ts";
import { homeIsolationProblems, makeTestHome, processTestHome } from "./test-home.ts";
import { mockWindowsSandboxRuntime } from "./mock-windows-sandbox.ts";
import { mockSandboxOptions } from "./mock-sandbox.ts";

type Row<C extends Collection> = Entities[C];

type DotCreateInput = Extract<CommandBodyInput, { type: "dot.create" }>["payload"];

/** 场景开始时建的一个 Dot（m2-spec 9.1）。没写的字段照 dot.create 的默认值。 */
export type ScenarioDot = Omit<DotCreateInput, "model" | "projectIds" | "proposalRequestId"> & {
  /** 在 `Scenario.dots` 里的键；不写用 name。 */
  key?: string;
  /** 默认 faux 模型。 */
  model?: DotCreateInput["model"];
  /** 绑定的项目：专业 Dot 默认绑定场景的项目，总 Dot 默认不绑（m2-spec 12.1）。 */
  projectIds?: string[];
};

/** 不传 `dots` 时建的那一个专业 Dot（和 M1 一样）。 */
const DEFAULT_DOTS: ScenarioDot[] = [{ name: "小点", charter: "帮你管项目" }];
/** `chief: true` 时建的总 Dot。 */
const DEFAULT_CHIEF: ScenarioDot = { name: "总管", charter: "统筹各个专业 Dot", role: "chief" };
const FAUX_MODEL = { provider: "faux", modelId: "faux-1" } as const;

/** 要建的 Dot：`dots`（默认「小点」），给了 `chief` 时前面加一个总 Dot。 */
function dotSpecs(opts: ScenarioOptions): ScenarioDot[] {
  const dots = opts.dots ?? DEFAULT_DOTS;
  if (!opts.chief) return dots;
  const chief: ScenarioDot = opts.chief === true ? DEFAULT_CHIEF : { ...DEFAULT_CHIEF, ...opts.chief, role: "chief" };
  return [chief, ...dots];
}

/** 指定这次操作对哪个 Dot；不写用 `Scenario.dotId`。 */
export interface DotTarget {
  dotId?: string;
}

export interface ScenarioOptions {
  /** Windows 编排测试显式使用无隔离命令替身；不证明沙箱安全性。其他平台仍用真实 sandbox。重启后保留。 */
  mockWindowsCommands?: boolean;
  /** 每开一轮调用一次的 Codex 脚本。 */
  script?: TurnScript;
  fakeCodex?: Omit<FakeCodexOptions, "processManager" | "script">;
  /**
   * 里程碑 4（m4-spec 13.3）：Claude、通用 ACP 的假适配器，原样传给 createOpenDots 的 createDrivers。
   * Codex 照旧总是 FakeCodex（`Scenario.codex`），所以这里不收 codex。
   */
  createDrivers?: Omit<DriverFactories, "codex">;
  /** 复用已有的数据目录（重启测试）。 */
  dataDir?: string;
  /** 复用已有的项目目录。 */
  repo?: string;
  model?: FauxDotModel;
  /** 不建项目和 Dot。 */
  bare?: boolean;
  /**
   * 场景开始时建的 Dot，按顺序建（m2-spec 9.1）。不传时照旧建一个专业 Dot「小点」；传空数组只建项目、不建 Dot。
   * `Scenario.dotId` 是其中第一个专业 Dot（没有专业 Dot 时是第一个 Dot），`Scenario.dots` 按键查编号。
   * 和 `bare`、`dataDir` 不能一起给（那两种都不建 Dot）。
   */
  dots?: ScenarioDot[];
  /**
   * 建总 Dot 的快捷方式：在 `dots`（不传时是默认的专业 Dot「小点」）前面加一个总 Dot。
   * true 用默认的「总管」；也可以给名字、职责等（role 固定是 chief）。编号在 `Scenario.chiefDotId`。
   */
  chief?: boolean | Omit<ScenarioDot, "role">;
  /** 信息搜集的假模型、抓取放行回环（`sc.info`）；重启时传原来的 ScenarioInfo 接着用。 */
  info?: ScenarioInfoOptions | ScenarioInfo;
  /** 起 HTTP（端口 0 = 随便找一个）。 */
  http?: boolean;
  /** 项目目录里的初始文件。 */
  files?: Record<string, string>;
  /** 时钟：默认手动推进的时钟（ManualClock）；"real" 用真实时间。 */
  clock?: ManualClock | "real";
  /** 传给 createOpenDots 的其他选项。 */
  app?: Partial<OpenDotsOptions>;
}

const QUIET = { info: () => {}, warn: () => {}, error: () => {} };

/** OPENDOTS_TEST_LOG=<文件> 时把平台日志追加到这个文件（排查用）。 */
function testLogger() {
  const file = process.env.OPENDOTS_TEST_LOG;
  if (!file) return QUIET;
  const w = (level: string) => (msg: string, data?: Record<string, unknown>) => appendFileSync(file, `${level} ${msg} ${data ? JSON.stringify(data) : ""}\n`);
  return { info: w("info"), warn: w("warn"), error: w("error") };
}

/**
 * 平台自己的环境：只给最少的几个变量，测试不受开发机环境影响。主目录是给的临时目录（场景用 <临时根目录>/home）：
 * 平台的 git 读它下面的 .gitconfig，codex sandbox 用它下面的 .codex，都是空的。
 * 给了 tmp 时带上 TMPDIR（场景用 <临时根目录>/tmp）：codex 认的临时目录不包住主目录，才会像真用时一样在 CODEX_HOME 下建辅助程序（test-home.ts）。
 */
export function testHostEnv(home: string, tmp?: string): Record<string, string> {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, LANG: "C.UTF-8", ...(tmp ? { TMPDIR: tmp } : {}) };
  if (process.platform === "win32") {
    for (const k of ["SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP"]) {
      const v = process.env[k];
      if (v) env[k] = v;
    }
    env.USERPROFILE = home;
    env.APPDATA = join(home, "AppData", "Roaming");
    env.LOCALAPPDATA = join(home, "AppData", "Local");
    if (tmp) env.TEMP = env.TMP = tmp;
  }
  return env;
}

/** testkit 自己跑 git（建仓库、看提交）的环境：临时主目录，不读系统配置和全局配置，固定的提交身份。 */
export function testGitEnv(): Record<string, string> {
  return {
    ...testHostEnv(processTestHome()),
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@t",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@t",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  };
}

/** 跑一条 git，返回标准输出。标准错误不打到测试输出里：失败时在抛出的错误信息里（故意失败的对照不留一行 "gpg failed to sign"）。 */
export function git(cwd: string, ...args: string[]): string {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", env: testGitEnv(), stdio: ["pipe", "pipe", "pipe"] }).trim();
  } catch (error) {
    if (error instanceof Error) {
      // 并发运行时的启动/异常退出有时没有 stderr；保留原错误及退出信息，不能用重试掩盖。
      const result = error as Error & { status?: number | null; signal?: string | null; pid?: number };
      error.message += `\nGit fixture: cwd=${cwd}, pid=${result.pid ?? "unknown"}, status=${result.status ?? "unknown"}, signal=${result.signal ?? "none"}`;
    }
    throw error;
  }
}

/** 建一个带一次提交的 git 仓库。 */
export function makeRepo(dir: string, files: Record<string, string> = { "README.md": "# demo\n" }): string {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

/** 场景的主密钥文件：<临时根目录>/keys/master.key，和数据目录（<临时根目录>/data）分开。 */
export function scenarioMasterKeyFile(root: string): string {
  return join(root, "keys", "master.key");
}

export class ScenarioError extends Error {}

/** work_order_create 的工具结果。 */
export interface WorkOrderCreated {
  workOrderId: string;
  status: string;
  deduplicated?: boolean;
  note?: string;
  /** 被拒时工具结果不是 JSON，这里是 Dot 看到的拒绝说明（lastToolResult 的写法）。 */
  text?: string;
}

export class Scenario {
  readonly app: OpenDots;
  readonly codex: FakeCodex;
  readonly model: FauxDotModel;
  /** 信息搜集：假模型、假搜索来源、本机网页、假 MCP 服务（m2-spec 9.1）。 */
  readonly info: ScenarioInfo;
  /** 手动时钟；用真实时间时为 null。 */
  readonly clock: ManualClock | null;
  readonly dataDir: string;
  readonly repo: string;
  readonly root: string;
  projectId = "";
  /** tell、dotTool 不指定 Dot 时用的那个 Dot。 */
  dotId = "";
  /** 场景开始时建的 Dot：键（ScenarioDot.key，不写是名字）→ 编号。 */
  dots: Record<string, string> = {};
  /** 总 Dot 的编号；没有总 Dot 时为空串。 */
  chiefDotId = "";
  /** 平台自己的环境（createOpenDots 的 hostEnv）：默认 testHostEnv(<临时根目录>/home, <临时根目录>/tmp)，`app.hostEnv` 给了用给的。 */
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  /** 临时目录归这个场景管：close 时删掉。重启出来的新场景接着管。 */
  ownsRoot: boolean;
  private closed = false;
  /** 取消登记子进程的订阅（scenario-processes.ts）。 */
  private untrackProcesses: () => void = () => {};

  private readonly mockWindowsCommands: boolean;

  private constructor(
    app: OpenDots,
    codex: FakeCodex,
    model: FauxDotModel,
    info: ScenarioInfo,
    clock: ManualClock | null,
    root: string,
    dataDir: string,
    repo: string,
    ownsRoot: boolean,
    hostEnv: Readonly<Record<string, string | undefined>>,
    mockWindowsCommands: boolean,
  ) {
    this.hostEnv = hostEnv;
    this.mockWindowsCommands = mockWindowsCommands;
    this.app = app;
    this.codex = codex;
    this.model = model;
    this.info = info;
    this.clock = clock;
    this.root = root;
    this.dataDir = dataDir;
    this.repo = repo;
    this.ownsRoot = ownsRoot;
  }

  static async create(opts: ScenarioOptions = {}): Promise<Scenario> {
    if (opts.bare && (opts.dots || opts.chief)) throw new ScenarioError("bare 不建项目和 Dot，不能同时给 dots、chief");
    // 复用数据目录时不建项目和 Dot（库里有什么用什么），给了 dots 也不会建：不悄悄丢掉。
    if (opts.dataDir && (opts.dots || opts.chief)) throw new ScenarioError("复用数据目录（dataDir）时不建 Dot，不能同时给 dots、chief");
    const specs = dotSpecs(opts);
    const ownsRoot = !opts.dataDir;
    const root = opts.dataDir ? dirname(opts.dataDir) : realpathSync(mkdtempSync(join(tmpdir(), "opendots-scn-")));
    const dataDir = opts.dataDir ?? join(root, "data");
    const repo = opts.repo ?? makeRepo(join(root, "repo"), opts.files);
    const model = opts.model ?? new FauxDotModel();
    const clock = opts.clock === "real" ? null : (opts.clock ?? new ManualClock());
    const info = opts.info instanceof ScenarioInfo ? opts.info : new ScenarioInfo(opts.info);
    // options.info 按字段合并：opts.app.info 里给的（比如 mcpTools）盖过外壳的默认，没给的照样用假模型、假来源。
    // dotBrains.codex 也按字段合并：默认不起真的 codex（noRealCodexBrain，后台的 dotToolCheck 不跑），测 Codex 大脑的场景给自己的。
    const { info: appInfo, dotBrains: appBrains, hostEnv: appHostEnv, ...appRest } = opts.app ?? {};
    // 平台的主目录：<临时根目录>/home（重启时 root 不变，主目录也不变）。测试自己给的 hostEnv 也不许指到真的主目录。
    const hostEnv = appHostEnv ?? testHostEnv(makeTestHome(join(root, "home")), makeTestHome(join(root, "tmp")));
    const problems = homeIsolationProblems(hostEnv);
    if (problems.length > 0) {
      if (ownsRoot) rmSync(root, { recursive: true, force: true });
      throw new ScenarioError(`场景的环境碰到了真的主目录：${problems.join("；")}`);
    }
    let codex: FakeCodex | null = null;
    const app = createOpenDots({
      dataDir,
      // 主密钥放在数据目录外面的临时位置（D-78 第 2 点），绝不碰真的 ~/.config；重启时 root 不变，主密钥也不变。
      masterKeyFile: scenarioMasterKeyFile(root),
      port: opts.http ? 0 : null,
      hostEnv,
      logger: testLogger(),
      // FakeCodex 不执行智能体命令；Windows 的系统探测同样换成显式假边界。
      // 项目检查仍拒绝执行：这个夹具不证明任何真实沙箱隔离事实。
      ...(process.platform === "win32" ? { windowsSandboxRuntime: mockWindowsSandboxRuntime } : {}),
      ...(process.platform === "win32" && opts.mockWindowsCommands ? mockSandboxOptions(join(root, "mock-command-runner")) : {}),
      createDriver: (pm) => {
        codex = new FakeCodex({ processManager: pm, ...(opts.script ? { script: opts.script } : {}), ...opts.fakeCodex });
        return codex;
      },
      ...(opts.createDrivers ? { createDrivers: opts.createDrivers } : {}),
      dot: { resolveModel: model.resolveModel, streamSimple: model.streamSimple, retryDelaysMs: [0, 0, 0], ...(clock ? { timers: clock } : {}) },
      // 信息搜集用自己的假模型（FauxInfoModel），请求不会落进 FauxDotModel 的队列（m2-spec 9.1）。
      info: { ...info.appOptions(clock), ...appInfo },
      dotBrains: { ...appBrains, codex: { ...noRealCodexBrain(), ...appBrains?.codex } },
      executor: { backoff: () => 0, ...(clock ? { scheduler: clock } : {}) },
      ...(clock ? { clock, watchdog: { scheduler: clock } } : {}),
      ...appRest,
    });
    const s = new Scenario(app, codex!, model, info, clock, root, dataDir, repo, ownsRoot, hostEnv, opts.mockWindowsCommands ?? false);
    // 记下这个服务起的子进程（和库里崩溃前留下的），close 时收掉还活着的（模拟崩溃不结束子进程）。
    s.untrackProcesses = trackScenarioProcesses(app, s, () => s.closed || app.gateControl.phase() === "stopped");
    // 认 Dot 时先按库里每个 Dot 的 roleLine 原样比对（名字里带换行、伪造编号也认得对）；重启后换成新服务的库。
    model.useDots(() => app.store.find("dots", {}));
    // 序列化办法的摘要请求认不出"你的角色"那一行，按请求选项里的 sessionId（DotSession 编号）认（m3-spec 10.1）。
    model.useSessions((sid) => app.store.get("dotSessions", sid)?.dotId ?? null);
    info.attach(s);
    await app.start();
    try {
      if (!opts.bare && !opts.dataDir) await s.setupProjectAndDots(specs);
      else {
        s.projectId = app.store.find("projects", {})[0]?.id ?? "";
        const dots = app.store.find("dots", {});
        s.dotId = dots[0]?.id ?? "";
        s.chiefDotId = dots.find((d) => d.role === "chief")?.id ?? "";
      }
      await s.settle();
    } catch (err) {
      // 建项目或 Dot 被拒绝时，不留下在跑的服务和临时目录。
      await s.close().catch(() => {});
      throw err;
    }
    return s;
  }

  private async setupProjectAndDots(specs: ScenarioDot[]): Promise<void> {
    const prj = (await this.run("user", { type: "project.create", payload: { name: "demo", rootPath: this.repo, isGitRepo: true, defaultBranch: "main" } })) as { projectId: string };
    this.projectId = prj.projectId;
    let firstSpecialist = "";
    let first = "";
    for (const spec of specs) {
      const { key, model, projectIds, ...rest } = spec;
      const k = key ?? spec.name;
      if (Object.hasOwn(this.dots, k)) throw new ScenarioError(`dots 里有两个 Dot 都叫「${k}」，用 key 区分`);
      const chief = spec.role === "chief";
      const dot = (await this.run("user", {
        type: "dot.create",
        // 旧场景显式维持单模型行为；新工作流场景用 spec 开启策略。
        payload: { workflowPolicy: "off", ...rest, model: model ?? FAUX_MODEL, projectIds: projectIds ?? (chief ? [] : [this.projectId]) },
      })) as { dotId: string };
      this.dots[k] = dot.dotId;
      if (chief) this.chiefDotId = dot.dotId;
      else if (!firstSpecialist) firstSpecialist = dot.dotId;
      if (!first) first = dot.dotId;
    }
    this.dotId = firstSpecialist || first;
  }

  // ---------- 命令 ----------

  /** 提交命令；被拒绝就抛错。返回命令的结果。 */
  async run(actor: Actor, body: CommandBodyInput, commandId?: string): Promise<unknown> {
    const out = await this.try(actor, body, commandId);
    if (out.status === "rejected") throw new ScenarioError(`${body.type} 被拒绝：${out.code} ${out.message}`);
    return out.result;
  }

  /**
   * 以 actor=dot 提交、没给命令编号时，照 Dot 工具调用补一个 cmd:dot:<当前会话>:…（m2-spec 3.2：决策函数从命令编号认调用方）。
   * 中间那段用随机串：重启后的新场景接着用同一个数据目录，编号不能和之前的撞上（撞上会命中旧回执）。
   */
  try(actor: Actor, body: CommandBodyInput, commandId?: string): Promise<CommandOutcome> {
    const id = commandId ?? (actor === "dot" ? (dotCommandIdFor(this.app.store, body, randomUUID()) ?? undefined) : undefined);
    return this.app.run(actor, body, id);
  }

  /** 你给 Dot 发消息；不指定 Dot 时发给 `this.dotId`。 */
  async tell(text: string, to: DotTarget = {}): Promise<void> {
    await this.run("user", { type: "dot.message.send", payload: { dotId: to.dotId ?? this.dotId, text } });
  }

  /**
   * 让 Dot 调一次工具（先让系统停下来），返回工具结果。不指定 Dot 时用 `this.dotId`。
   * 两步脚本放进这个 Dot 自己的队列（`model.for(dotId)`），别的 Dot 同时被唤醒也拿不走。
   */
  async dotTool<T = Record<string, unknown>>(tool: string, args: Parameters<typeof fauxToolCall>[1], to: DotTarget = {}): Promise<T> {
    const dotId = to.dotId ?? this.dotId;
    await this.settle();
    let got: T | null = null;
    this.model.for(dotId).script(fauxAssistantMessage(fauxToolCall(tool, args)), (ctx) => {
      got = lastToolResult<T>(ctx, tool);
      return fauxAssistantMessage("好的。");
    });
    await this.tell(`请调用 ${tool}`, { dotId });
    await this.settle();
    if (got === null) throw new ScenarioError(`${tool} 没有返回结果`);
    return got;
  }

  /**
   * 让总 Dot 调一次工具（`dotTool` 指定 `chiefDotId`），返回工具结果。没有总 Dot 时抛错。
   */
  async chiefTool<T = Record<string, unknown>>(tool: DotToolName<"chief">, args: Parameters<typeof fauxToolCall>[1]): Promise<T> {
    if (!this.chiefDotId) throw new ScenarioError("这个场景没有总 Dot：Scenario.create 时给 chief 或 dots 里放一个 role=chief 的");
    return this.dotTool<T>(tool, args, { dotId: this.chiefDotId });
  }

  /**
   * 总 Dot 下一张任务单（调 work_order_create）。不写办理方时给 `this.dotId`，描述默认空、验收标准默认"做完"。
   * 返回工具结果（`workOrderId`、`status`，去重时带 `deduplicated`）；被拒时不抛错，结果里只有 `text`（拒绝的说明），调用方自己看。
   */
  async issueWorkOrder(input: { title: string; toDotId?: string; description?: string; acceptanceCriteria?: string } & Record<string, unknown>): Promise<WorkOrderCreated> {
    const args = { toDotId: this.dotId, description: "", acceptanceCriteria: "做完", ...input };
    return this.chiefTool<WorkOrderCreated>("work_order_create", args as Parameters<typeof fauxToolCall>[1]);
  }

  /** 存一个密钥（照 HTTP 的 PUT /secrets/:name：先加密，再提交 secret.put）。 */
  async putSecret(name: string, value: string): Promise<void> {
    const { ciphertext, nonce } = this.app.vault.encrypt(value);
    await this.run("user", { type: "secret.put", payload: { name, ciphertext, nonce } });
  }

  /** 你批准一条命令配置（检查、初始化）。 */
  async approveCommand(kind: "check" | "init", name: string, commandLine: string): Promise<void> {
    await this.run("user", { type: "command_config.propose", payload: { projectId: this.projectId, kind, name, commandLine } });
    const req = this.find("requests", { kind: "command_config_approval", status: "pending" }).at(-1);
    if (!req) throw new ScenarioError("没有待批准的命令配置");
    await this.run("user", { type: "request.respond", payload: { requestId: req.id, by: "user", optionId: "approve", text: null } });
  }

  // ---------- 读模型 ----------

  get<C extends Collection>(c: C, id: string): Row<C> {
    const r = this.app.store.get(c, id);
    if (!r) throw new ScenarioError(`${c} ${id} 不存在`);
    return r;
  }

  find<C extends Collection>(c: C, where: Record<string, unknown> = {}): Row<C>[] {
    return this.app.store.find(c, where as never) as Row<C>[];
  }

  one<C extends Collection>(c: C, where: Record<string, unknown> = {}): Row<C> {
    const rows = this.find(c, where);
    if (rows.length !== 1) throw new ScenarioError(`${c} 期望一条，实际 ${rows.length} 条：${JSON.stringify(where)}`);
    return rows[0]!;
  }

  events(type?: string): { type: string; payload: unknown; sequence: number }[] {
    return this.app.store
      .eventsAfter(0, 1_000_000)
      .map((e) => ({ type: e.body.type, payload: e.body.payload as unknown, sequence: e.sequence }))
      .filter((e) => !type || e.type === type);
  }

  /** 送到某个 Dot 的投递（按顺序）。 */
  deliveries(where: Record<string, unknown> = {}): Row<"deliveries">[] {
    return this.find("deliveries", { dotId: this.dotId, ...where }).sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
  }

  // ---------- 等待 ----------

  /**
   * 等整个系统停下来：总线空了、执行器没有能跑的动作、每个 Dot 都不在抽水、也没有新事件。
   * 连续两遍都没有新事件才算停下来（适配器的事件是异步转发的）。
   */
  async settle(maxRounds = 200): Promise<void> {
    let stable = 0;
    for (let i = 0; i < maxRounds; i++) {
      const before = this.app.store.lastSequence();
      this.clock?.runDue();
      await this.codex.idle();
      // 适配器事件按原生顺序排队提交（长输出先写文件），等排着的都提交完
      await this.app.supervisor.idle();
      await this.app.bus.idle();
      await this.app.executor.drain();
      for (const d of this.app.store.find("dots", {})) await this.app.dots.whenIdle(d.id);
      await this.app.bus.idle();
      await new Promise<void>((r) => setImmediate(r));
      if (this.app.store.lastSequence() === before && this.app.executor.runningEffectIds().length === 0) {
        stable += 1;
        if (stable >= 2) return;
      } else stable = 0;
    }
    throw new ScenarioError("系统一直没有停下来");
  }

  /**
   * 不 settle 地等某个状态出现：每提交一个事件检查一次（订阅总线，不轮询）。
   * 有动作故意一直在跑（比如检查正在沙箱里跑）时用它，settle 会等那个动作结束。
   */
  waitFor(what: string, cond: () => boolean, timeoutMs = 30_000): Promise<void> {
    if (cond()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new ScenarioError(`等不到：${what}\n最近的事件：\n${this.recentEvents(15)}`));
      }, timeoutMs);
      const off = this.app.bus.subscribe(() => {
        if (cond()) {
          clearTimeout(timer);
          off();
          resolve();
        }
      });
    });
  }

  /** 时间往前推（手动时钟），触发到点的定时器，再 settle。 */
  async advance(ms: number): Promise<void> {
    if (!this.clock) throw new ScenarioError("用的是真实时钟，不能推进时间");
    await this.settle();
    this.clock.advance(ms);
    await this.settle();
  }

  /**
   * 时间往前推 ms 毫秒，每次最多推 step 毫秒，每步之后都 settle（m2-spec 9.1）。
   * 看门狗检查完一次才排下一次，`advance()` 一次推很久只检查一次；巡检 15 分钟要按 30 秒一步推 30 步。
   */
  async advanceBy(ms: number, step = 30_000): Promise<void> {
    if (!this.clock) throw new ScenarioError("用的是真实时钟，不能推进时间");
    if (!(step > 0)) throw new ScenarioError(`advanceBy 的步长要大于 0，实际 ${step}`);
    // Infinity 会让下面的循环停不下来，NaN 会什么都不推就返回：都当写错了。
    if (!Number.isFinite(ms)) throw new ScenarioError(`advanceBy 的时长要是有限的数，实际 ${ms}`);
    await this.settle();
    for (let left = ms; left > 0; left -= step) {
      this.clock.advance(Math.min(step, left));
      await this.settle();
    }
  }

  /** 先 settle，再断言条件成立。条件不成立时把最近的事件带进错误信息，方便排查。 */
  async until(what: string, cond: () => boolean): Promise<void> {
    await this.settle();
    if (!cond()) {
      const errs = this.codex.errors.map((e) => String((e as Error).stack ?? e)).join("\n");
      throw new ScenarioError(`等不到：${what}\n脚本出错：${errs || "（没有）"}\n动作：\n${this.openEffects()}\n最近的事件：\n${this.recentEvents(25)}`);
    }
  }

  /** 还没结束的动作（排查用）。 */
  openEffects(): string {
    const rows = this.app.db.raw
      .prepare("SELECT effect_id, effect_type, status, attempt_count, available_at, last_error FROM effects WHERE status IN ('pending', 'running') ORDER BY created_at")
      .all() as Record<string, unknown>[];
    return rows.map((r) => `${String(r.effect_type)} ${String(r.status)} 第${String(r.attempt_count)}次 ${String(r.available_at)} ${String(r.last_error ?? "")}`).join("\n") || "（没有）";
  }

  recentEvents(n: number): string {
    return this.events()
      .slice(-n)
      .map((e) => `#${e.sequence} ${e.type} ${JSON.stringify(e.payload).slice(0, 300)}`)
      .join("\n");
  }

  // ---------- 重启 ----------

  /**
   * 关掉整个服务再对同一个数据目录重新启动。crash 为 true 时不走正常退出（5.8）。
   * beforeStart 在旧服务停下之后、新服务启动之前调用（比如把库换成旧版本的形状，m2-spec 9.2 场景 61）。
   */
  async restart(
    opts: {
      crash?: boolean;
      script?: TurnScript;
      model?: FauxDotModel;
      fakeCodex?: ScenarioOptions["fakeCodex"];
      app?: ScenarioOptions["app"];
      beforeStart?: (dataDir: string) => void | Promise<void>;
    } = {},
  ): Promise<Scenario> {
    await this.app.stop({ crash: opts.crash ?? false });
    this.closed = true;
    if (opts.beforeStart) await opts.beforeStart(this.dataDir);
    const next = await Scenario.create({
      mockWindowsCommands: this.mockWindowsCommands,
      dataDir: this.dataDir,
      repo: this.repo,
      model: opts.model ?? this.model,
      // 信息搜集的脚本、假来源、解析表、起的服务器都接着用。
      info: this.info,
      clock: this.clock ?? "real",
      ...(opts.script ? { script: opts.script } : {}),
      ...(opts.fakeCodex ? { fakeCodex: opts.fakeCodex } : {}),
      ...(opts.app ? { app: opts.app } : {}),
    });
    next.ownsRoot = this.ownsRoot;
    // 重启前选好的 Dot 接着用（多个 Dot 时，库里的第一个不一定是它）。
    if (this.dotId) next.dotId = this.dotId;
    next.dots = { ...this.dots };
    if (this.chiefDotId) next.chiefDotId = this.chiefDotId;
    return next;
  }

  /** 这个场景的服务登记过的子进程（pid、启动时间、容器），close 之后收掉的就不在了。 */
  spawnedProcesses(): ScenarioProcess[] {
    return spawnedBy(this);
  }

  async close(): Promise<void> {
    try {
      if (!this.closed) {
        this.closed = true;
        await this.settle().catch(() => {});
        await this.app.stop();
      }
      // 起的网页服务器、假 MCP 服务归最后接手的那个场景（重启后的新场景）关。
      if (this.info.owner === this) await this.info.closeResources();
    } finally {
      // 停了的场景（这一个，和之前模拟崩溃、没人接着收的）起的子进程，还活着的结束掉，等它们真的没了。
      this.untrackProcesses();
      await reapScenarioProcesses();
      // Windows 的进程退出后，Job 包装程序和文件系统仍可能短暂持有目录句柄。
      // 异步删除让退出回调继续收尾；只有限重试，仍占用的目录照样抛错。
      if (this.ownsRoot) await rm(this.root, { recursive: true, force: true, ...(process.platform === "win32" ? { maxRetries: 10, retryDelay: 50 } : {}) });
    }
  }
}
