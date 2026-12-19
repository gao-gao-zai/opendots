// SPDX-License-Identifier: GPL-3.0-or-later
import { join, resolve } from "node:path";
import type { AgentRuntime, AntigravityAuth, OpenSessionInput } from "@opendots/contracts";
import { resolveAgyBinary } from "./binary.ts";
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

/** Build the isolated home, settings file, environment variables, and CLI args for one agent generation. */
export function planAntigravityLaunch(
  runtime: AgentRuntime,
  input: OpenSessionInput,
  opts: AntigravityLaunchOptions,
): AntigravityLaunchPlan {
  const baseEnv = opts.baseEnv ?? process.env;
  const agCfg = runtime.antigravity;
  const auth: AntigravityAuth = agCfg?.auth ?? "oauth";
  const command = resolveAgyBinary(agCfg?.executable ?? null, { env: baseEnv, exists: opts.exists });

  const stateRoot = input.stateDir ? resolve(input.stateDir) : join(opts.tmpRoot, `agy-agent-${input.agentId}-g${input.generation}`);
  const homeDir = join(stateRoot, "home");
  const appData = join(homeDir, "AppData", "Roaming");
  const localAppData = join(homeDir, "AppData", "Local");
  const geminiDir = agCfg?.configDir ? resolve(agCfg.configDir) : join(homeDir, ".gemini");
  const cliDir = join(geminiDir, "antigravity-cli");
  const settingsFile = join(cliDir, "settings.json");
  const logFile = join(stateRoot, "acp.log");
  const tmpDir = input.tmpDir ? resolve(input.tmpDir) : join(stateRoot, "tmp");

  const sandboxRequested = agCfg?.sandbox !== false && input.preset !== "full_access";
  const sandboxVerified =
    runtime.status.antigravitySandbox?.available === true && runtime.status.antigravitySandbox.mode === "os";
  const sandboxActive = sandboxRequested && sandboxVerified;

  const settings = buildAntigravitySettings({
    preset: input.preset,
    auth,
    useModelProxy: Boolean(input.modelApi),
    sandboxEnabled: sandboxActive,
    denyRead: input.denyRead,
  });

  const env: Record<string, string> = {};
  for (const key of INHERIT_PROBE_KEYS) {
    if (typeof baseEnv[key] === "string") env[key] = baseEnv[key]!;
  }
  for (const key of input.inheritEnv ?? []) {
    if (typeof baseEnv[key] === "string") env[key] = baseEnv[key]!;
  }
  for (const [k, v] of Object.entries(input.env)) env[k] = v;

  env.HOME = homeDir;
  env.USERPROFILE = homeDir;
  env.APPDATA = appData;
  env.LOCALAPPDATA = localAppData;
  env.XDG_CONFIG_HOME = join(homeDir, ".config");
  env.XDG_DATA_HOME = join(homeDir, ".local", "share");
  env.TMPDIR = tmpDir;
  env.TEMP = tmpDir;
  env.TMP = tmpDir;
  env.NO_PROXY = env.NO_PROXY ? `${env.NO_PROXY},127.0.0.1,localhost,::1` : "127.0.0.1,localhost,::1";
  env.no_proxy = env.NO_PROXY;

  if (input.modelApi) {
    env.GEMINI_API_KEY = input.modelApi.token;
    env.GOOGLE_GEMINI_BASE_URL = input.modelApi.baseUrl;
  }

  const args: string[] = [
    "acp",
    "--process-per-session",
    "--disable-telemetry",
    "--gemini-dir",
    geminiDir,
    "--log-file",
    logFile,
  ];
  if (sandboxActive) args.push("--sandbox");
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
    logFile,
    env,
    sandboxActive,
    auth,
  };
}
