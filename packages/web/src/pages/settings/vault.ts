// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 密钥库（m5-spec 第 9 节、11.2）的纯逻辑和文字：模式的说明、四个按钮能不能点（不能点写原因）、口令的要求（9.4，和服务端
// 一样算）、口令错和要等的提示（9.10）、忘了口令的确认文字（9.11）、第 9.12 节的表。界面在 VaultSettings.tsx、gate/UnlockGate.tsx。
import type { VaultMode } from "@opendots/contracts";
import { ApiRequestError } from "../../api/client.ts";
import type { VaultInfo } from "../../api/vault.ts";
import { vaultRetryOf } from "../../api/vault.ts";

export const vaultText = {
  section: "密钥库",
  lead: "口令模式只保护密钥库里的密钥（模型接口密钥、搜索密钥这些）。事件、记忆、汇报、输出、工作区都不加密，两种模式一样。",
  passHint: "用四五个词组成的一句话最好记，也最难猜。至少 12 个字符。",
  forgetWarn: (n: number) => `我知道：忘了口令，已保存的 ${n} 个密钥就再也解不开`,
  offline:
    "错误次数只记在内存里，重启 OpenDots 就清零：等待只挡得住在线猜。拿到主密钥文件的人可以离线猜，这时只有口令够随机才挡得住。",
  lockedRunNote: "口令模式下，开机后不解锁，Dot、Agent 和定时任务都不会跑。",
  notReplacedTitle: "还没到服务商那里换的密钥",
  notReplacedDesc:
    "这些密钥在切到口令模式之前就有：旧的密文永远留在事件记录里，旧的主密钥文件（明文）在磁盘、备份、云同步里也可能有残留。建议到服务商那里换成新的密钥，再到“供应商和密钥”里更新；更新过的标“已换”。",
  replacedTag: "已换",
  honestTitle: "口令模式能做到什么、做不到什么",
} as const;

/** 第 9.12 节的表。 */
export const VAULT_HONEST: readonly (readonly [string, string])[] = [
  ["锁定时 Dot、Agent 都不跑，命令都不收", "平台强制"],
  ["猜错口令要等", "平台强制，只防在线猜，重启就清零"],
  ["离线猜口令", "只能拖慢。口令弱的照样猜得出"],
  ["主密钥清零", "尽力。口令和解开的密钥值是字符串，清不掉；内存可能被换出到交换文件、休眠文件"],
  ["切换后的旧主密钥", "清不干净。旧文件在 SSD、文件系统日志、备份、云同步里可能有残留，事件里的旧密文永久保留。要彻底，就到服务商那里换密钥"],
  ["解锁以后", "密钥值在内存里。口令模式不防正在运行的进程被读内存，也不防以你身份运行的恶意程序"],
  ["加密的范围", "只有密钥库里的密钥。事件、记忆、汇报、输出、工作区都不加密，两种模式一样"],
  ["外部智能体自己的登录", "不归 OpenDots 管：~/.codex/auth.json、Claude 订阅登录的配置目录"],
];

/**
 * 轮换对话框里旧密文那一句（审查 F-05）。默认模式下轮换完不会列清单（清单只列切到口令模式之前就有的密钥），所以不承诺；
 * 照实说新的主密钥照样明文存放，只在旧的主密钥文件可能泄露过的时候有用，要彻底就到服务商那里换密钥。
 */
export function rotateLeakText(v: Pick<VaultInfo, "mode" | "keyFile">): string {
  return v.mode === "passphrase"
    ? "旧的密文留在事件记录里，旧的主密钥文件在磁盘上也可能有残留（是用口令加密的）。切到口令模式之前就有、还没换的密钥照旧列在“还没到服务商那里换的密钥”里。"
    : `新的主密钥照样以明文存在 ${v.keyFile}，所以只在旧的主密钥文件可能泄露过的时候有用。旧的密文永远留在事件记录里，拿到旧主密钥文件的人照样解得开；要彻底，就到服务商那里换成新的密钥，再到“供应商和密钥”里更新。`;
}

/** 切到口令模式对话框里的提醒（9.7"旧密文不清"，审查 F-05）：切换以后会列出现有的密钥，建议到服务商那里换。没有密钥时为 null。 */
export function enableReplaceText(secretCount: number): string | null {
  if (secretCount <= 0) return null;
  return `切换以后，现有的 ${secretCount} 个密钥会列在“还没到服务商那里换的密钥”里：旧的密文留在事件记录里，旧的主密钥文件（明文）在磁盘上也可能有残留。建议到服务商那里换成新的密钥，再在这里更新。`;
}

export function modeText(mode: VaultMode): string {
  return mode === "passphrase" ? "口令模式" : "默认模式";
}

/** 模式下面的一句说明。 */
export function modeDesc(v: Pick<VaultInfo, "mode" | "keyFile">): string {
  return v.mode === "passphrase"
    ? `主密钥用你的口令加密后存在 ${v.keyFile}。每次启动 OpenDots 都要在网页上输入口令解锁，不解锁时 Dot、Agent 和定时任务都不会跑。`
    : `主密钥以明文存在 ${v.keyFile}：能读到这个文件的人就能解开已保存的密钥。`;
}

/** Argon2 参数（不含盐）："64 MiB 内存、3 遍、并行 4"。 */
export function kdfText(kdf: VaultInfo["kdf"]): string | null {
  if (!kdf) return null;
  const mem = kdf.memoryKiB % 1024 === 0 ? `${kdf.memoryKiB / 1024} MiB` : `${kdf.memoryKiB} KiB`;
  return `Argon2id，${mem} 内存、${kdf.passes} 遍、并行 ${kdf.parallelism}`;
}

/** 上次启动时的口令错误次数（9.10）。还没解锁过为 null。 */
export function lastAttemptsText(n: number | null): string | null {
  if (n === null) return null;
  return n === 0 ? "上次启动时口令一次就对了" : `上次启动时有 ${n} 次口令错误`;
}

/** "这个 Node 支不支持 Argon2"那一行。 */
export function argon2Text(ok: boolean | null): string {
  if (ok === null) return "还没试过";
  return ok ? "支持" : "不支持：这个 Node 编译时用的 OpenSSL 低于 3.2，口令模式用不了。换成 Node 官方的安装包就行";
}

// ---------- 四个按钮 ----------

export type VaultAction = "enable" | "change" | "disable" | "rotate";

export const VAULT_ACTIONS: readonly VaultAction[] = ["enable", "change", "disable", "rotate"];

export const actionText: Record<VaultAction, { label: string; desc: string }> = {
  enable: {
    label: "切到口令模式",
    desc: "设一个口令，换一把新的主密钥，用口令加密后存起来。以后每次启动都要在网页上输入口令。",
  },
  change: { label: "改口令", desc: "输入现在的口令，再设一个新的。主密钥不换，已保存的密钥不用重新加密。" },
  disable: { label: "切回默认模式", desc: "输入现在的口令，主密钥改回明文存放。主密钥不换。" },
  rotate: {
    label: "轮换主密钥",
    desc: "换一把新的主密钥，把已保存的密钥都用它重新加密。旧的密文留在事件记录里，要彻底就到服务商那里换密钥。",
  },
};

/** 主密钥文件上次没换成时，四个按钮置灰的原因。 */
export const RENAME_PENDING_REASON = "主密钥文件上次没换成：重启 OpenDots 以后才能再切换";

/** 主密钥文件没换成时的提示（9.7 第 5 步：改名重试几次都不成功，多半是文件被别的程序占着）。 */
export const RENAME_PENDING_NOTICE =
  "主密钥文件没换成：现在用的已经是新的主密钥，照常运行；下次启动时会再换一次文件。要再切换，先重启 OpenDots。" +
  "多半是主密钥文件被别的程序（比如杀毒软件）占着：重启前可以先把它关掉，或者把主密钥文件所在的目录加进它的白名单。";

/** 每个按钮能不能点；不能点时 reason 写原因和下一步。 */
export function vaultActionState(v: VaultInfo, action: VaultAction): { enabled: boolean; reason: string | null } {
  const no = (reason: string) => ({ enabled: false, reason });
  // 模式不对的先说（审查 F-10）：锁定时一定是口令模式，"切到口令模式"解锁以后也做不了，不写"先解锁"；
  // 默认模式下"改口令"就是没有口令，和 Argon2 无关
  if (action === "enable" && v.mode === "passphrase") return no("已经是口令模式");
  if ((action === "change" || action === "disable") && v.mode === "default") return no("现在是默认模式，没有口令");
  if (v.state === "locked") return no("已锁定：先输入口令解锁");
  if (v.state === "busy") return no("密钥库正在切换，稍后再试");
  // 主密钥文件上次没换成（9.7 第 5 步），服务端在重启之前拒绝一切切换（审查 F-07）
  if (v.renamePending) return no(RENAME_PENDING_REASON);
  const needsArgon = action !== "rotate" || v.mode === "passphrase";
  if (needsArgon && v.argon2Supported === false) return no("这个 Node 不支持 Argon2（编译时用的 OpenSSL 低于 3.2）：换成 Node 官方的安装包才能用口令模式");
  if ((action === "enable" || action === "rotate") && v.undecryptable.length > 0) {
    return no(`有 ${v.undecryptable.length} 个密钥用现在的主密钥解不开：先到“供应商和密钥”里删掉或重新录入`);
  }
  return { enabled: true, reason: null };
}

// ---------- 口令 ----------

/** 口令的要求（m5-spec 9.4，和服务端的 passphraseProblem 一样）：NFC 之后至少 12 个码点、最多 1024 字节、不能全是同一个字符。 */
export function passphraseProblem(p: string): string | null {
  const n = p.normalize("NFC");
  const chars = [...n];
  if (chars.length < 12) return `口令至少 12 个字符（现在 ${chars.length} 个）`;
  if (new TextEncoder().encode(n).length > 1024) return "口令太长了（最多 1024 字节）";
  if (chars.every((c) => c === chars[0])) return "口令不能全是同一个字符";
  return null;
}

/** 新口令输了两遍：先看要求，再看两遍一不一样。都还没输时为 null（不提前报错）。 */
export function newPassphraseProblem(first: string, second: string): string | null {
  if (first === "" && second === "") return null;
  const p = passphraseProblem(first);
  if (p) return p;
  if (second === "") return "再输一遍新口令";
  return first === second ? null : "两遍不一样";
}

/** 能提交了：两遍一样、合要求。 */
export function newPassphraseOk(first: string, second: string): boolean {
  return first !== "" && newPassphraseProblem(first, second) === null;
}

/** 等多久："8 秒"。 */
export function waitText(ms: number): string {
  return `${Math.max(1, Math.ceil(ms / 1000))} 秒`;
}

/** 解锁、验口令失败时的提示（9.10）：口令错写错了几次，还要等就按服务端给的时间写；别的错误照服务端的说法。 */
export function passphraseErrorText(error: unknown): string | null {
  if (!error) return null;
  const r = vaultRetryOf(error);
  if (r && error instanceof ApiRequestError) {
    if (error.code === "wrong_passphrase") {
      const head = r.failedAttempts ? `口令不对（已经错了 ${r.failedAttempts} 次）` : "口令不对";
      return r.retryAfterMs > 0 ? `${head}，${waitText(r.retryAfterMs)}后才能再试` : `${head}，再试一次`;
    }
    if (r.retryAfterMs > 0 && r.failedAttempts) return `口令错了 ${r.failedAttempts} 次，${waitText(r.retryAfterMs)}后再试`;
    return "正在核对口令，稍后再试";
  }
  return error instanceof Error ? error.message : String(error);
}

/** 还要等的毫秒数：服务端状态里的、最近一次错误里的，取大的。 */
export function retryAfterOf(v: Pick<VaultInfo, "retryAfterMs"> | undefined, error: unknown): number {
  return Math.max(v?.retryAfterMs ?? 0, vaultRetryOf(error)?.retryAfterMs ?? 0);
}

// ---------- 忘了口令（9.11） ----------

/** 确认文字：要原样输入（服务端去掉首尾空格后比）。 */
export function resetConfirmText(secretCount: number): string {
  return `放弃 ${secretCount} 个密钥`;
}

export function resetExplain(secretCount: number): string {
  return `OpenDots 没有存你的口令，也没有后门。忘了口令，已保存的 ${secretCount} 个密钥就再也解不开。别的数据（Dot、任务单、记忆、工作区）没有用口令加密，不受影响。`;
}
