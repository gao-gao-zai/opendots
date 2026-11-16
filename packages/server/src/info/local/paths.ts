// SPDX-License-Identifier: GPL-3.0-or-later
// 本地读取的纯字符串检查（m2-spec 4.3 第 3 条"路径检查"第 1 步）和按名字的拒绝读取。
// 这里一律不碰文件系统：Windows 上 realpath 遇到 UNC 路径会先发起 SMB 连接，把你的 NTLM 凭据发出去，
// 所以 UNC、设备名、备用数据流、`..` 先在字符串上挡掉，过了才交给 fsguard.ts 去 realpath。
import path from "node:path";

export type PathApi = typeof path.posix;

export function pathApi(platform: NodeJS.Platform): PathApi {
  return platform === "win32" ? path.win32 : path.posix;
}

/** Windows 的保留设备名（不区分大小写，带扩展名、末尾带点和空格也算）。上标数字 ¹²³ 也被当成 COM/LPT 的编号。 */
const WIN_DEVICE = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)$/i;

/** Windows 打开文件时会去掉每段末尾的点和空格（`.env.` 打开的就是 `.env`），比对名字前先照样去掉。 */
function winTrim(seg: string): string {
  return seg.replace(/[. ]+$/, "");
}

/**
 * 纯字符串检查，返回拒绝理由或 null。
 * 所有平台：NUL 字符、`..`、过长。Windows 另外：UNC（`\\主机\共享`）、`\\?\`、`\\.\`（含 `\\.\pipe\`）、`\??\`、
 * 不带盘符的根路径（`\foo` 落在当前盘）、`C:foo` 这种盘符相对路径、盘符以外的 `:`（备用数据流）、设备名。
 * allowDotDot：符号链接的目标可以带 `..`（之后由 resolve 消掉、再按根目录判断），其余照样查。
 */
export function pathStringProblem(input: string, platform: NodeJS.Platform, opts: { allowDotDot?: boolean } = {}): string | null {
  if (input.includes("\0")) return "路径里不能有 NUL 字符";
  if (input.length > 4096) return "路径太长";
  if (platform === "win32") {
    const s = input.replaceAll("/", "\\");
    if (s.startsWith("\\\\")) return "不能读 UNC 路径或设备路径（\\\\主机\\共享、\\\\?\\、\\\\.\\）";
    if (s.startsWith("\\??\\")) return "不能读 NT 设备路径";
    let rest = s;
    if (/^[A-Za-z]:/.test(s)) {
      if (s.length === 2 || s[2] !== "\\") return "不能用盘符相对路径（C:、C:foo），请写完整的路径";
      rest = s.slice(2);
    } else if (s.startsWith("\\")) return "Windows 上的绝对路径要带盘符";
    if (rest.includes(":")) return "路径里不能有 :（备用数据流或设备）";
    for (const seg of rest.split("\\")) {
      if (seg === "") continue;
      // 只由点和空格组成的段：Windows 会去掉末尾的点和空格，`.. `、`...` 都可能被当成上一级。
      if (seg !== "." && /^[. ]+$/.test(seg) && !(opts.allowDotDot && seg === "..")) return "路径里不能有 ..";
      const base = winTrim(seg).split(".")[0]!.trimEnd();
      if (WIN_DEVICE.test(base)) return `不能读设备名 ${seg}`;
    }
    return null;
  }
  if (!opts.allowDotDot) for (const seg of input.split("/")) if (seg === "..") return "路径里不能有 ..";
  return null;
}

/**
 * 按名字拒绝读取（4.3 第 3 条）：在根目录里也不读，请求的路径和 realpath 的每一段都查。不区分大小写
 * （Windows、macOS 的文件系统默认不区分；Linux 上多挡几个同名不同大小写的文件也无妨）。
 */
const DENIED_NAMES: readonly RegExp[] = [
  /^\.git$/, // 整个 .git/（config 里可能有带令牌的远程地址）；worktree 里的 .git 文件也算
  /^\.env$/,
  /^\.env\./,
  /^\.envrc$/,
  /\.(?:pem|key|p12|pfx|keystore|jks|kdbx)$/,
  /^id_(?:rsa|dsa|ecdsa|ed25519)/,
  /^\.(?:npmrc|pypirc|netrc|git-credentials|pgpass|htpasswd)$/,
  /^_netrc$/, // Windows 上 curl、git 用的 netrc 名字
  /^credentials/,
  /\.tfstate(?:\..*)?$/, // 含 .tfstate.backup
  /\.tfvars$/,
  /^\..*_history$/, // .bash_history、.zsh_history、.python_history、.node_repl_history……
];

/** 一段名字该不该按名字拒绝。 */
export function isDeniedName(segment: string, platform: NodeJS.Platform): boolean {
  const s = (platform === "win32" ? winTrim(segment) : segment).toLowerCase();
  if (s === "") return false;
  return DENIED_NAMES.some((re) => re.test(s));
}

/** 相对路径的各段里第一个按名字拒绝的，没有返回 null。 */
export function deniedSegment(rel: string, platform: NodeJS.Platform): string | null {
  for (const seg of rel.split(/[\\/]/)) if (isDeniedName(seg, platform)) return seg;
  return null;
}

/** parent 本身或在它下面（Windows 不区分大小写）。两个参数都应当已经是绝对路径。 */
export function isWithin(parent: string, child: string, platform: NodeJS.Platform): boolean {
  const api = pathApi(platform);
  let p = api.resolve(parent);
  let c = api.resolve(child);
  if (platform === "win32") {
    p = p.toLowerCase();
    c = c.toLowerCase();
  }
  if (p === c) return true;
  const rel = api.relative(p, c);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + api.sep) && !api.isAbsolute(rel);
}

/**
 * 包含 child 的根目录里最里面的那个，没有返回 -1。根目录可能套在一起：项目目录里放着数据目录时，专业 Dot 同时选了
 * 项目根目录和数据目录下的 worktree。取第一个的话，worktree 里的文件会算到外层的项目目录下，被当成数据目录拒掉
 * （m2-spec 4.3 第 3 条"本任务的 worktree 除外"）；paths 里写的绝对路径也会挂错根目录。
 */
export function innermostRoot(roots: readonly string[], child: string, platform: NodeJS.Platform): number {
  let best = -1;
  for (let i = 0; i < roots.length; i++) {
    if (!isWithin(roots[i]!, child, platform)) continue;
    if (best < 0 || isWithin(roots[best]!, roots[i]!, platform)) best = i;
  }
  return best;
}

/** child 相对 parent 的路径，统一用 / 分隔（调用方先确认 isWithin）。 */
export function relPosix(parent: string, child: string, platform: NodeJS.Platform): string {
  const api = pathApi(platform);
  const rel = api.relative(api.resolve(parent), api.resolve(child));
  return platform === "win32" ? rel.replaceAll("\\", "/") : rel;
}

/**
 * 在 Codex 那份拒绝读取列表（runtime/env.ts 的 denyReadPaths）之外，本地读取再拒绝的位置（4.3 第 3 条、第 12 节第 30 题）：
 * 常见浏览器的配置目录（Chrome、Chromium、Edge、Brave、Firefox）、VS Code 的配置、系统的凭据目录和钥匙串。
 * 三个平台的位置都列上（字符串比对，不存在的路径不碍事）。
 */
export function extraDenyPaths(input: { home: string; env?: Readonly<Record<string, string | undefined>>; platform: NodeJS.Platform }): string[] {
  const api = pathApi(input.platform);
  const h = input.home;
  const env = input.env ?? {};
  const j = (...p: string[]) => api.join(...p);
  const out = [
    // Linux
    j(h, ".config", "google-chrome"),
    j(h, ".config", "google-chrome-beta"),
    j(h, ".config", "chromium"),
    j(h, ".config", "microsoft-edge"),
    j(h, ".config", "BraveSoftware"),
    j(h, ".mozilla"),
    j(h, "snap", "firefox"),
    j(h, "snap", "chromium"),
    j(h, ".var", "app"), // Flatpak 装的浏览器各自的数据
    j(h, ".config", "Code"),
    j(h, ".local", "share", "keyrings"),
    // macOS
    j(h, "Library", "Application Support", "Google", "Chrome"),
    j(h, "Library", "Application Support", "Chromium"),
    j(h, "Library", "Application Support", "Microsoft Edge"),
    j(h, "Library", "Application Support", "BraveSoftware"),
    j(h, "Library", "Application Support", "Firefox"),
    j(h, "Library", "Application Support", "Code"),
    j(h, "Library", "Keychains"),
    j(h, "Library", "Cookies"),
  ];
  if (input.platform !== "win32") {
    // 内核和设备的伪文件系统：/proc/<pid>/environ 是普通文件、nlink 为 1，能读出平台进程的环境变量（模型供应商的密钥）；
    // /dev/shm 里是别的进程的共享内存。总 Dot 的 allowedDirs 指到这些地方时照样不读。
    out.push("/proc", "/sys", "/dev");
  }
  if (input.platform === "win32") {
    const appData = env.APPDATA || j(h, "AppData", "Roaming");
    const local = env.LOCALAPPDATA || j(h, "AppData", "Local");
    out.push(
      j(local, "Google", "Chrome"),
      j(local, "Chromium"),
      j(local, "Microsoft", "Edge"),
      j(local, "BraveSoftware"),
      j(appData, "Mozilla"),
      j(local, "Mozilla"),
      j(appData, "Code"),
      j(appData, "Microsoft", "Credentials"),
      j(local, "Microsoft", "Credentials"),
      j(appData, "Microsoft", "Protect"),
    );
  }
  return out;
}
