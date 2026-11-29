// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 7（m7-spec 第 10 节，D-354）：在服务器上 clone 的地址、分支、目标目录的校验。
// core（project.clone 的处理）和网页用这里；助手（packages/remote-helper/src/protocol/clone.ts）另有一份同样规则的，
// 两份由 server 的 remote/clone.test.ts 用同一张表核对（助手不能引用 contracts：只许打进它自己的代码、zod 和几个 server 文件）。

// eslint-disable-next-line no-control-regex
const CTL_OR_SPACE = /[\s\u0000-\u001f\u007f]/;

/** scp 写法（10.2）：`user@host:path`。用户名、主机都不能以 - 开头（会被 ssh 当成选项）；冒号前不能有 /。 */
const SCP_RE = /^([A-Za-z0-9._~][A-Za-z0-9._~-]*)@([A-Za-z0-9][A-Za-z0-9.-]*|\[[0-9A-Fa-f:.]+\]):(.+)$/;

/**
 * clone 地址的问题（m7-spec 10.2）：只收 `https://...`、`ssh://...`、scp 写法 `user@host:path`。
 * 不收 http://（提示改用 https）、file://、`ext::`、`fd::` 这类 `<协议>::`、本机路径、以 - 开头的、带空白或控制字符的；
 * 地址里带口令的也不收（会写进事件库和服务器上仓库的配置），用服务器自己的 git 凭据；https 地址连用户名也不收
 * （`https://ghp_xxx@github.com/...` 这样把令牌当用户名的写法一样会留下来）。ssh 的用户名照收（只是登录名）。合格返回 null。
 */
export function cloneUrlProblem(url: string): string | null {
  if (url.length === 0) return "仓库地址是空的";
  if (url.length > 2048) return "仓库地址超过 2048 个字符";
  if (CTL_OR_SPACE.test(url)) return "仓库地址里不能有空白或控制字符";
  if (url.startsWith("-")) return "仓库地址不能以 - 开头";
  if (/^[A-Za-z][A-Za-z0-9+.-]*::/.test(url)) return "不支持 <协议>:: 这种写法（git 的远程助手），只收 https、ssh 和 user@host:path";
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(url)?.[1]?.toLowerCase() ?? null;
  if (scheme !== null) {
    if (scheme === "http") return "不支持 http://，请改用 https://";
    if (scheme !== "https" && scheme !== "ssh") return `不支持 ${scheme}:// 的地址，只收 https、ssh 和 user@host:path`;
    const rest = url.slice(scheme.length + 3);
    const authority = /^[^/?#]*/.exec(rest)![0];
    const at = authority.lastIndexOf("@");
    const userinfo = at >= 0 ? authority.slice(0, at) : null;
    const hostPort = at >= 0 ? authority.slice(at + 1) : authority;
    if (userinfo !== null) {
      if (userinfo.includes(":")) return "仓库地址里不能带口令，请用服务器上的 git 凭据（credential helper、ssh 密钥）";
      if (scheme === "https") return "https 地址里不能带用户名（可能是令牌，会写进事件库和服务器上仓库的配置），请去掉 @ 前面的部分，用服务器上的 git 凭据（credential helper）";
      if (userinfo === "" || userinfo.startsWith("-")) return "仓库地址里的用户名不合格";
    }
    const host = hostPort.startsWith("[") ? hostPort.slice(0, hostPort.indexOf("]") + 1) : hostPort.replace(/:\d*$/, "");
    if (host === "" || host === "[]") return "仓库地址里没有主机";
    if (host.startsWith("-")) return "仓库地址里的主机不能以 - 开头";
    if (!/^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9][A-Za-z0-9.-]*)$/.test(host)) return "仓库地址里的主机不合格";
    const port = hostPort.slice(host.length);
    if (port !== "" && (!/^:\d{1,5}$/.test(port) || Number(port.slice(1)) < 1 || Number(port.slice(1)) > 65535)) return "仓库地址里的端口不合格";
    if (rest.length === authority.length || rest.slice(authority.length) === "/") return "仓库地址里没有仓库路径";
    return null;
  }
  if (url.includes("://")) return "仓库地址的协议写法不对，只收 https、ssh 和 user@host:path";
  const m = SCP_RE.exec(url);
  if (m === null) {
    if (url.startsWith("/") || url.startsWith(".") || url.startsWith("~")) return "不支持本机路径，只收 https、ssh 和 user@host:path";
    return "仓库地址只收 https://...、ssh://... 和 user@host:path 三种写法";
  }
  if (m[3]!.startsWith("-")) return "仓库路径不能以 - 开头";
  return null;
}

/**
 * clone 的分支（`git clone --branch`）的问题：照 git check-ref-format 的规则收窄，不能以 - 开头。合格返回 null。
 */
export function cloneBranchProblem(branch: string): string | null {
  if (branch.length === 0) return "分支名是空的";
  if (branch.length > 255) return "分支名超过 255 个字符";
  if (CTL_OR_SPACE.test(branch)) return "分支名里不能有空白或控制字符";
  if (branch.startsWith("-")) return "分支名不能以 - 开头";
  if (/[~^:?*[\\]/.test(branch)) return "分支名里不能有 ~ ^ : ? * [ \\";
  if (branch.includes("..") || branch.includes("@{") || branch === "@") return "分支名不合格";
  if (branch.startsWith("/") || branch.endsWith("/") || branch.includes("//")) return "分支名不能以 / 开头或结尾，也不能有连续的 /";
  if (branch.endsWith(".") || branch.endsWith(".lock")) return "分支名不能以 . 或 .lock 结尾";
  if (branch.split("/").some((seg) => seg.startsWith("."))) return "分支名的每一段都不能以 . 开头";
  return null;
}

/** 助手 clone 用的同级临时目录名里的标记（10.3）：`<目标>.opendots-clone-<16 位十六进制>`。 */
export const CLONE_TMP_MARK = ".opendots-clone-";

/** 地址、输出里 `scheme://user:pass@` 的用户信息打码（10.3"stderr 的末尾（打码后）"）。 */
export function redactUrlUserinfo(text: string): string {
  return text.replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/\s@]+@/g, "$1***@");
}

/** 没给项目名时：目标目录的最后一段，去掉 .git。 */
export function cloneDefaultName(targetPath: string): string {
  const base = targetPath.split("/").filter(Boolean).at(-1) ?? targetPath;
  const name = base.replace(/\.git$/, "");
  return (name || base).slice(0, 200);
}
