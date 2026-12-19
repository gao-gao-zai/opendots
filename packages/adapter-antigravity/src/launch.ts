// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import type { AgentRuntime, AntigravityAuth, OpenSessionInput } from "@opendots/contracts";
import { resolveAgyBinary } from "./binary.ts";
import { AntigravityOpenError } from "./errors.ts";
import { buildAntigravitySettings } from "./settings.ts";

export interface AntigravityLaunchPlan {
  command: string;
  args: string[];
  cwd: string;
  homeDir: string;
  geminiDir: string;
  cliDir: string;
  settingsFile: string;
  settingsContent: string;
  stateRoot: string;
  customStateParent: string | null;
  logFile: string;
  env: Record<string, string>;
  sandboxActive: boolean;
  auth: AntigravityAuth;
}

export interface AntigravityLaunchOptions {
  baseEnv?: NodeJS.ProcessEnv;
  tmpRoot: string;
  exists?: (p: string) => boolean;
}

const INHERIT_PROBE_KEYS = ["PATH", "Path", "SystemRoot", "windir", "PATHEXT", "COMSPEC", "ComSpec", "LANG", "LC_ALL", "TERM"];
const ISOLATED_ENV = /^(?:HOME|USERPROFILE|APPDATA|LOCALAPPDATA|XDG_.*|TMPDIR|TEMP|TMP|NO_PROXY)$/i;

export function isAntigravityAuthEnv(key: string): boolean {
  return /^(?:GEMINI_|GOOGLE_API_KEY$|GOOGLE_GEMINI_|GOOGLE_GENAI_|GOOGLE_VERTEX_|GOOGLE_APPLICATION_CREDENTIALS$|GOOGLE_AUTH_|GOOGLE_CLOUD_|CLOUDSDK_|ANTIGRAVITY_|AGY_)/i.test(key);
}

/** Build the isolated home, settings file, environment variables, and CLI args for one agent generation. */
export function planAntigravityLaunch(
  runtime: AgentRuntime,
  input: OpenSessionInput,
  opts: AntigravityLaunchOptions,
): AntigravityLaunchPlan {
  const baseEnv = opts.baseEnv ?? process.env;
  const agCfg = runtime.antigravity;
  const auth: AntigravityAuth = agCfg?.auth ?? "oauth";
  if (auth === "api_key") {
    if (!runtime.modelApi?.useProxy || !input.modelApi?.token?.trim()) {
      throw new AntigravityOpenError("Antigravity API 密钥模式必须使用已配置的 OpenDots 模型代理");
    }
    let proxy: URL;
    try {
      proxy = new URL(input.modelApi.baseUrl);
    } catch {
      throw new AntigravityOpenError("OpenDots 模型代理地址无效");
    }
    if (!["http:", "https:"].includes(proxy.protocol) || !["127.0.0.1", "localhost", "[::1]"].includes(proxy.hostname) ||
      proxy.username || proxy.password || proxy.search || proxy.hash) {
      throw new AntigravityOpenError("Antigravity API 密钥模式需要本机 OpenDots 模型代理");
    }
  } else if (input.modelApi) {
    throw new AntigravityOpenError("Antigravity OAuth 模式需要使用 CLI 原生登录");
  }
  const command = resolveAgyBinary(agCfg?.executable ?? null, { env: baseEnv, exists: opts.exists });

  const agentKey = createHash("sha256").update(input.agentId).digest("hex");
  const customStateParent = agCfg?.configDir ? resolve(agCfg.configDir) : null;
  const stateRoot = customStateParent
    ? join(customStateParent, "opendots-agents", agentKey)
    : input.stateDir
      ? resolve(input.stateDir)
      : join(opts.tmpRoot, `agy-agent-${agentKey}`);
  const homeDir = join(stateRoot, "home");
  const appData = join(homeDir, "AppData", "Roaming");
  const localAppData = join(homeDir, "AppData", "Local");
  const geminiDir = join(homeDir, ".gemini");
  const cliDir = join(geminiDir, "antigravity-cli");
  const settingsFile = join(cliDir, "settings.json");
  const logFile = join(stateRoot, `acp-g${input.generation}.log`);
  const tmpDir = input.tmpDir ? resolve(input.tmpDir) : join(stateRoot, "tmp");

  // A terminal self-test does not establish isolation for the built-in file tools.
  const sandboxActive = false;

  const settings = buildAntigravitySettings({
    preset: input.preset,
    auth,
    sandboxEnabled: sandboxActive,
    denyRead: input.denyRead,
  });

  const env: Record<string, string> = {};
  for (const key of INHERIT_PROBE_KEYS) {
    if (typeof baseEnv[key] === "string") env[key] = baseEnv[key]!;
  }
  for (const key of input.inheritEnv ?? []) {
    if (!isAntigravityAuthEnv(key) && !ISOLATED_ENV.test(key) && typeof baseEnv[key] === "string") env[key] = baseEnv[key]!;
  }
  const noProxy = Object.entries(input.env).find(([k]) => /^no_proxy$/i.test(k))?.[1];
  for (const [k, v] of Object.entries(input.env)) {
    if (isAntigravityAuthEnv(k) || ISOLATED_ENV.test(k)) continue;
    env[k] = v;
  }

  env.HOME = homeDir;
  env.USERPROFILE = homeDir;
  env.APPDATA = appData;
  env.LOCALAPPDATA = localAppData;
  env.XDG_CONFIG_HOME = join(homeDir, ".config");
  env.XDG_DATA_HOME = join(homeDir, ".local", "share");
  env.TMPDIR = tmpDir;
  env.TEMP = tmpDir;
  env.TMP = tmpDir;
  env.NO_PROXY = noProxy ? `${noProxy},127.0.0.1,localhost,::1` : "127.0.0.1,localhost,::1";
  env.no_proxy = env.NO_PROXY;

  if (input.modelApi) {
    env.GEMINI_API_KEY = input.modelApi.token;
    env.GOOGLE_GEMINI_BASE_URL = input.modelApi.baseUrl;
  }

  const args: string[] = [
    "acp",
    "--process-per-session",
    "--disable-telemetry",
    "--include-default-customizations=false",
    "--log-file",
    logFile,
  ];
  if (input.modelApi) args.push("--cloud_code_endpoint", input.modelApi.baseUrl);
  if (input.preset === "full_access") args.push("--dangerously-skip-permissions");

  const resolvedCwd = resolve(input.cwd);
  for (const root of input.writeRoots ?? []) {
    const r = resolve(root);
    if (r !== resolvedCwd) args.push("--add-dir", r);
  }

  return {
    command,
    args,
    cwd: resolvedCwd,
    homeDir,
    geminiDir,
    cliDir,
    settingsFile,
    settingsContent: `${JSON.stringify(settings, null, 2)}\n`,
    stateRoot,
    customStateParent,
    logFile,
    env,
    sandboxActive,
    auth,
  };
}
