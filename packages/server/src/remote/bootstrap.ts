// SPDX-License-Identifier: GPL-3.0-or-later
// 引导（m7-spec 3.5）：探测脚本、安装脚本、run.sh 的固定文字，主连接第一行（OPENDOTS-START/1），扫握手行。
// 远端命令是固定的（`sh -s`、`sh .opendots-remote/run.sh`），要用的值全经 stdin（D-344）。
// 脚本文字是固定的：值放在开头一段固定格式的 here-doc 里（分隔符带引号，sh 不展开），每个值单独 base64；
// 脚本用 base64 -d 读进变量，之后一律加双引号使用，不拼进脚本、不 eval。
// 服务器的 /bin/sh 可能是 dash（X1）：dash 的 sh -s 会预读 stdin，所以安装连接跑完就退，主连接跑文件 run.sh，
// 用 IFS= read -r 读第一行再 exec node（dash、bash 下都不多读）。
// 布局的根是 sshd 起命令时的工作目录（X1 实测是 home）下的 .opendots-remote/，和 run.sh 的远端命令一致。
import { createHash, randomBytes } from "node:crypto";
import { CLAUDE_TESTED_SDK_VERSION } from "@opendots/adapter-claude";
import { BannerScanner, isCanonicalPosixPath } from "@opendots/remote-helper/protocol";
import { z } from "zod";
import { FactError, validateProbeFields, type ProbeFacts } from "./facts.ts";
import { classifySshFailure, runShortSsh, sshArgs, type SshFailure, type SshSpawnOptions, type SshTarget } from "./ssh.ts";

/** 去掉 `$\{` 里的反斜杠：脚本写在 String.raw 里，shell 的 `${...}` 写成 `$\{...}`，免得被当成模板插值。 */
function sh(s: TemplateStringsArray): string {
  return String.raw(s).replaceAll("$\\{", "${");
}

const sha256 = (b: string | Buffer): string => createHash("sha256").update(b).digest("hex");

/** 服务器上的布局根（相对 sshd 的工作目录，3.4）。 */
export const REMOTE_ROOT = ".opendots-remote";

/** Node 的最低主版本（3.5、第 20 节第 6 题，X2 实测服务器上是 26）。 */
export const NODE_MIN_MAJOR = 22;

/** 找程序的常见目录（3.5），`~/` 由脚本换成这个 uid 的 home。 */
export const DEFAULT_SEARCH_DIRS: readonly string[] = Object.freeze(["~/.nvm/versions/node/*/bin", "~/.local/bin", "/usr/local/bin"]);

export const PROBE_PREFIX = "OPENDOTS-PROBE/1 ";
export const INSTALL_PREFIX = "OPENDOTS-INSTALL/1 ";
/** 探测、安装脚本自己报错的行：`OPENDOTS-ERROR/1 <错误码>`。 */
export const SCRIPT_ERROR_PREFIX = "OPENDOTS-ERROR/1 ";
/** run.sh 报错的行：`OPENDOTS-RUN-ERROR/1 <错误码>`（输出在 stdout，握手行之前）。 */
export const RUN_ERROR_PREFIX = "OPENDOTS-RUN-ERROR/1 ";
export const START_PREFIX = "OPENDOTS-START/1";

export function newNonce(): string {
  return randomBytes(16).toString("hex");
}

// ---------- 参数块 ----------

const PARAM_KEY_RE = /^[a-z][a-z_]{0,31}$/;

/**
 * 参数块：一个函数，函数体是一段分隔符带引号的 here-doc，每行 `<键> <值的 base64>`。键是脚本里写死的，
 * 值的 base64 只含 `A-Za-z0-9+/=`，碰不到分隔符，也不会被 sh 展开。
 */
export function paramsBlock(params: Readonly<Record<string, string | Buffer>>): string {
  const lines: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (!PARAM_KEY_RE.test(k)) throw new Error(`脚本参数名不合格：${k}`);
    lines.push(`${k} ${Buffer.from(v).toString("base64")}`);
  }
  return `od_params() {\ncat <<'OPENDOTS_PARAMS'\n${lines.join("\n")}\nOPENDOTS_PARAMS\n}\n`;
}

/**
 * 两个脚本共用的开头：od_get 读参数（`v=$(od_get 键); v=$\{v%x}`，末尾补一个 x 保住结尾的换行），
 * od_hex 核对十六进制和长度，od_b64 把输出的值编成一行 base64。
 */
export const SCRIPT_PRELUDE = sh`set -u
umask 077
od_fail() { printf 'OPENDOTS-ERROR/1 %s\n' "$1"; exit 3; }
for od_c in base64 sha256sum sed awk tr cut head tail grep; do
  command -v "$od_c" >/dev/null 2>&1 || od_fail "missing_$od_c"
done
od_get() { od_params | sed -n "s/^$1 //p" | base64 -d 2>/dev/null; printf x; }
od_hex() {
  case $1 in ''|*[!0-9a-f]*) return 1;; esac
  [ $\{#1} -ge "$2" ] && [ $\{#1} -le "$3" ]
}
od_b64() { printf '%s' "$1" | base64 | tr -d '\n\r'; }
od_sha() { od_s=$(sha256sum < "$1" 2>/dev/null) || return 1; printf '%s' "$\{od_s%% *}"; }
OD_TAB=$(printf '\t')
`;

/** 参数块加固定的脚本体。 */
export function scriptWithParams(params: Readonly<Record<string, string | Buffer>>, body: string): string {
  return `${paramsBlock(params)}${SCRIPT_PRELUDE}${body}`;
}

// ---------- 探测脚本 ----------

/**
 * od_mid：按参数的顺序找 machine-id 文件，输出第一个规范化后不空的内容的 sha256；都没有时返回 1。
 * 空文件（容器、精简镜像里常见）跳过，换下一个。规范化按字节删掉空格、制表符、回车、换行、NUL，
 * 和助手的 normalizeMachineId（remote-helper/src/facts.ts）一样，探测算的哈希和 HELLO 报的身份才对得上。
 */
export const MACHINE_ID_SH = sh`od_mid() {
  for od_mf in "$@"; do
    { [ -f "$od_mf" ] && [ -r "$od_mf" ]; } || continue
    od_m=$(tr -d ' \t\r\n\000' < "$od_mf" 2>/dev/null) || continue
    if [ -n "$od_m" ]; then printf '%s' "$od_m" | sha256sum | cut -d' ' -f1; return 0; fi
  done
  return 1
}
`;

const PROBE_BODY = sh`NONCE=$(od_get nonce); NONCE=$\{NONCE%x}
od_hex "$NONCE" 16 64 || od_fail bad_nonce
INST=$(od_get instance); INST=$\{INST%x}
od_hex "$INST" 16 64 || od_fail bad_instance
HV=$(od_get helper_version); HV=$\{HV%x}
od_hex "$HV" 64 64 || od_fail bad_helper_version
RH=$(od_get runner_hash); RH=$\{RH%x}
[ -z "$RH" ] || od_hex "$RH" 64 64 || od_fail bad_runner_hash
RSH=$(od_get runsh_hash); RSH=$\{RSH%x}
od_hex "$RSH" 64 64 || od_fail bad_runsh_hash
NODE_MIN=$(od_get node_min); NODE_MIN=$\{NODE_MIN%x}
case $NODE_MIN in ''|*[!0-9]*) od_fail bad_node_min;; esac
DIRS=$(od_get dirs); DIRS=$\{DIRS%x}
S_NODE=$(od_get node_setting); S_NODE=$\{S_NODE%x}
S_GIT=$(od_get git_setting); S_GIT=$\{S_GIT%x}
S_CODEX=$(od_get codex_setting); S_CODEX=$\{S_CODEX%x}
S_CLAUDE=$(od_get claude_setting); S_CLAUDE=$\{S_CLAUDE%x}
CXH=$(od_get codex_home); CXH=$\{CXH%x}
SDKV=$(od_get claude_sdk_version); SDKV=$\{SDKV%x}
case $SDKV in ''|*[!0-9.]*) od_fail bad_sdk_version;; esac

OD_J=""
f() { OD_J="$OD_J,\"$1\":\"$(od_b64 "$2")\""; }
od_realdir() { [ -n "$1" ] || return 0; (cd -P -- "$1" 2>/dev/null && pwd -P); }
od_real() {
  if command -v realpath >/dev/null 2>&1; then realpath -- "$1" 2>/dev/null
  else readlink -f -- "$1" 2>/dev/null; fi
}
OD_TO=""
command -v timeout >/dev/null 2>&1 && OD_TO=timeout
od_ver() {
  if [ -n "$OD_TO" ]; then timeout -k 2 10 "$1" --version </dev/null 2>&1 | head -n 1 | cut -c1-200
  else "$1" --version </dev/null 2>&1 | head -n 1 | cut -c1-200; fi
}

# ---- 系统、身份 ----
f kernel "$(uname -s 2>/dev/null)"
f arch "$(uname -m 2>/dev/null)"
OD_UID=$(id -u 2>/dev/null)
f uid "$OD_UID"
f user_name "$(id -un 2>/dev/null)"
OD_LIBC=unknown
if ldd --version 2>&1 | grep -qi musl; then OD_LIBC=musl
elif getconf GNU_LIBC_VERSION >/dev/null 2>&1; then OD_LIBC=glibc; fi
f libc "$OD_LIBC"
od_osr() {
  [ -r /etc/os-release ] || return 0
  sed -n "s/^$1=//p" /etc/os-release | head -n 1 | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/"
}
f os_id "$(od_osr ID)"
f os_id_like "$(od_osr ID_LIKE)"
f os_version_id "$(od_osr VERSION_ID)"
f os_pretty "$(od_osr PRETTY_NAME)"
PWHOME=""
if command -v getent >/dev/null 2>&1; then PWHOME=$(getent passwd "$OD_UID" 2>/dev/null | cut -d: -f6); fi
[ -n "$PWHOME" ] || PWHOME=$(awk -F: -v u="$OD_UID" '$3==u{print $6; exit}' /etc/passwd 2>/dev/null)
PWHOME_R=$(od_realdir "$PWHOME")
f passwd_home "$PWHOME_R"
f env_home "$(od_realdir "$\{HOME:-}")"
f cwd "$(pwd -P)"
f env_path "$\{PATH:-}"
f env_user "$\{USER:-}"
f env_shell "$\{SHELL:-}"
f env_lang "$\{LANG:-}"
# 服务器环境里的 CODEX_HOME（拒绝读取清单要按它算，8.4）：realpath 过；没设、指的目录不在为空
f codex_home "$(od_realdir "$\{CODEX_HOME:-}")"
f boot_id "$(cat /proc/sys/kernel/random/boot_id 2>/dev/null)"
if OD_MH=$(od_mid /etc/machine-id /var/lib/dbus/machine-id); then f machine_id_hash "$OD_MH"; fi

# ---- 环境变量：只收名字；代理只收打码后的主机，值不出服务器 ----
f env_names "$(awk 'BEGIN { n = 0; for (k in ENVIRON) if (k ~ /^[A-Za-z_][A-Za-z0-9_]*$/ && n < 512) { print k; n++ } }')"
f proxies "$(awk '
function mask(h,   n, p) {
  if (h == "") return ""
  if (h ~ /^\[/) return "[*]"
  if (h ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/) { split(h, p, "."); return p[1] ".*.*.*" }
  n = split(h, p, ".")
  if (n >= 3) return "*." p[n-1] "." p[n]
  if (n == 2) return "*." p[2]
  return substr(h, 1, 1) "***"
}
BEGIN {
  for (k in ENVIRON) {
    lk = tolower(k)
    if (lk != "http_proxy" && lk != "https_proxy" && lk != "all_proxy" && lk != "no_proxy") continue
    if (lk == "no_proxy") { print k "\t-"; continue }
    v = ENVIRON[k]
    sub(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, "", v)
    n = split(v, a, "@"); h = a[n]
    sub(/[\/?#].*$/, "", h)
    if (h ~ /^\[/) sub(/\].*$/, "]", h); else sub(/:.*$/, "", h)
    print k "\t" mask(h)
  }
}')"

# ---- 找程序：设置 → 非交互 sh 的 PATH → $SHELL -lc → $SHELL -ic（10 秒，stdin 接 /dev/null）→ 常见目录 ----
LOGIN_PATH=""
INTER_PATH=""
case $\{SHELL:-} in
  /*)
    if [ -n "$OD_TO" ] && [ -f "$SHELL" ] && [ -x "$SHELL" ]; then
      LOGIN_PATH=$(timeout -k 2 10 "$SHELL" -lc 'printf "\nOPENDOTS-PATH:%s\n" "$PATH"' </dev/null 2>/dev/null | sed -n 's/^OPENDOTS-PATH://p' | tail -n 1)
      INTER_PATH=$(timeout -k 2 10 "$SHELL" -ic 'printf "\nOPENDOTS-PATH:%s\n" "$PATH"' </dev/null 2>/dev/null | sed -n 's/^OPENDOTS-PATH://p' | tail -n 1)
    fi
    ;;
esac
od_inpath() {
  od_n=$1
  od_saved=$IFS
  IFS=:
  set -f
  for od_d in $2; do
    case $od_d in /*) ;; *) continue;; esac
    if [ -f "$od_d/$od_n" ] && [ -x "$od_d/$od_n" ]; then
      IFS=$od_saved; set +f
      printf '%s\n' "$od_d/$od_n"
      return 0
    fi
  done
  IFS=$od_saved; set +f
  return 1
}
od_cands() {
  if [ -n "$2" ]; then printf 'setting\t%s\n' "$2"; return 0; fi
  od_p=$(od_inpath "$1" "$\{PATH:-}") && printf 'path\t%s\n' "$od_p"
  od_p=$(od_inpath "$1" "$LOGIN_PATH") && printf 'login\t%s\n' "$od_p"
  od_p=$(od_inpath "$1" "$INTER_PATH") && printf 'interactive\t%s\n' "$od_p"
  od_saved=$IFS
  IFS='
'
  for od_g in $DIRS; do
    case $od_g in "~/"*) od_g="$PWHOME_R/$\{od_g#\~/}";; esac
    for od_d in $od_g; do
      if [ -f "$od_d/$1" ] && [ -x "$od_d/$1" ]; then printf 'dir\t%s\n' "$od_d/$1"; fi
    done
  done
  IFS=$od_saved
}
od_pick() {
  OD_SRC=""; OD_PATH=""; OD_VER=""; OD_RAWP=""
  od_list=$(od_cands "$1" "$2")
  od_saved2=$IFS
  IFS='
'
  set -f
  for od_line in $od_list; do
    od_s=$\{od_line%%"$OD_TAB"*}
    od_x=$\{od_line#*"$OD_TAB"}
    if [ ! -f "$od_x" ] || [ ! -x "$od_x" ]; then
      if [ "$od_s" = setting ]; then OD_SRC=setting_bad; break; fi
      continue
    fi
    od_r=$(od_real "$od_x")
    [ -n "$od_r" ] || od_r=$od_x
    od_v=$(od_ver "$od_x")
    if [ -z "$OD_PATH" ]; then OD_SRC=$od_s; OD_PATH=$od_r; OD_VER=$od_v; OD_RAWP=$od_x; fi
    [ -n "$3" ] || break
    od_m=$(printf '%s' "$od_v" | sed -n 's/^v\{0,1\}\([0-9][0-9]*\)\..*$/\1/p')
    if [ -n "$od_m" ] && [ "$od_m" -ge "$3" ]; then OD_SRC=$od_s; OD_PATH=$od_r; OD_VER=$od_v; OD_RAWP=$od_x; break; fi
  done
  IFS=$od_saved2
  set +f
}
od_report() { f "$1_src" "$OD_SRC"; f "$1_path" "$OD_PATH"; f "$1_ver" "$OD_VER"; }
od_pick node "$S_NODE" "$NODE_MIN"; od_report node
NODE_P=$OD_PATH
NODE_RAW=$OD_RAWP
od_pick git "$S_GIT" ""; od_report git
od_pick codex "$S_CODEX" ""; od_report codex
CODEX_RAW=$OD_RAWP
od_pick claude "$S_CLAUDE" ""; od_report claude
od_pick bwrap "" ""; od_report bwrap
S_NPM=""
if [ -n "$NODE_RAW" ] && [ -f "$\{NODE_RAW%/*}/npm" ] && [ -x "$\{NODE_RAW%/*}/npm" ]; then S_NPM="$\{NODE_RAW%/*}/npm"; fi
od_pick npm "$S_NPM" ""
if [ -n "$S_NPM" ] && [ "$OD_SRC" = setting ]; then OD_SRC=node_dir; fi
od_report npm

# ---- codex 的登录状态（2.3、9.2）：codex login status 只读 CODEX_HOME 下的凭据，不调模型、不改配置。
# 只报种类，不报输出（用 API 密钥登录时它会打出打了码的密钥）。CODEX_HOME 照 Codex 条目用的（为空时去掉，用 ~/.codex）。
# 没有 timeout 命令时不跑（卡住会拖住整个探测）。claude 没有可靠的只读检查命令，不跑，本机标"登录状态未知"。
OD_CXL=""
if [ -n "$CODEX_RAW" ]; then
  if [ -z "$OD_TO" ]; then OD_CXL=no_timeout
  else
    od_o=$(unset CODEX_HOME; if [ -n "$CXH" ]; then CODEX_HOME=$CXH; export CODEX_HOME; fi; timeout -k 2 10 "$CODEX_RAW" login status </dev/null 2>&1)
    od_rc=$?
    case $od_o in
      *"Not logged in"*) OD_CXL=not_logged_in;;
      *"Logged in"*)
        if [ "$od_rc" -ne 0 ]; then OD_CXL="error:$od_rc"
        else
          case $od_o in
            *ChatGPT*) OD_CXL=chatgpt;;
            *"API key"*) OD_CXL=api_key;;
            *) OD_CXL=logged_in;;
          esac
        fi;;
      *) if [ "$od_rc" -eq 124 ] || [ "$od_rc" -eq 137 ]; then OD_CXL=timeout; else OD_CXL="error:$od_rc"; fi;;
    esac
  fi
fi
f codex_login "$OD_CXL"

# ---- 进程隔离、磁盘 ----
OD_SU=no
if [ -n "$\{XDG_RUNTIME_DIR:-}" ] && [ -S "$XDG_RUNTIME_DIR/systemd/private" ]; then OD_SU=yes; fi
OD_SS=no
if [ -d /run/systemd/system ]; then OD_SS=yes; fi
OD_CG=no
if [ -f /sys/fs/cgroup/cgroup.controllers ]; then OD_CG=yes; fi
f systemd_user "$OD_SU"
f systemd_system "$OD_SS"
f cgroup2 "$OD_CG"
f disk_free_kib "$(df -Pk . 2>/dev/null | awk 'NR==2 { print $4 }')"

# ---- 装没装、node 链接（每次探测都按选中的 Node 重建）----
R=.opendots-remote
if [ -L "$R" ]; then od_fail root_is_symlink; fi
od_i=no
if [ -f "$R/bin/$HV/helper.mjs" ] && [ "$(od_sha "$R/bin/$HV/helper.mjs")" = "$HV" ]; then od_i=yes; fi
f helper_installed "$od_i"
od_i=no
if [ -f "$R/run.sh" ] && [ "$(od_sha "$R/run.sh")" = "$RSH" ]; then od_i=yes; fi
f runsh_installed "$od_i"
od_i=none
if [ -n "$RH" ]; then
  od_i=no
  if [ -f "$R/bin/$HV/claude-runner.mjs" ] && [ "$(od_sha "$R/bin/$HV/claude-runner.mjs")" = "$RH" ]; then od_i=yes; fi
fi
f runner_installed "$od_i"
# ---- 服务器自己 npm 装的 Claude Agent SDK（8.2）：照本机 findClaudeSdk，入口文件在、package.json 的版本和目录名一样；先认测过的版本 ----
OD_SDKD=""; OD_SDKV=""
od_sdk_try() {
  [ -d "$1" ] && [ ! -L "$1" ] || return 1
  od_e="$1/node_modules/@anthropic-ai/claude-agent-sdk"
  { [ -f "$od_e/sdk.mjs" ] && [ -f "$od_e/package.json" ]; } || return 1
  od_v=$(sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([0-9][0-9.]*\)".*$/\1/p' "$od_e/package.json" | head -n 1)
  # 目录名就是版本（<根>/claude-sdk/<版本>/），package.json 的版本要和它一样（照本机 findClaudeSdk）
  [ -n "$od_v" ] && [ "$od_v" = "$\{1##*/}" ] || return 1
  OD_SDKD=$(od_realdir "$1"); OD_SDKV=$od_v
}
# 版本号按数字比（照 findClaudeSdk 的 numeric 排序）：$1 比 $2 新为真
od_vgt() {
  awk -v a="$1" -v b="$2" 'BEGIN { n = split(a, x, "."); m = split(b, y, "."); if (m > n) n = m; for (i = 1; i <= n; i++) { if (x[i] + 0 > y[i] + 0) exit 0; if (x[i] + 0 < y[i] + 0) exit 1 } exit 1 }'
}
if [ -d "$R/claude-sdk" ] && [ ! -L "$R/claude-sdk" ]; then
  if ! od_sdk_try "$R/claude-sdk/$SDKV"; then
    # 测过的版本用不了：照 findClaudeSdk 取能用的里版本最高的（不按 glob 的字典序取第一个）
    od_bd=""; od_bv=""
    for od_d in "$R"/claude-sdk/[0-9]*; do
      if od_sdk_try "$od_d" && { [ -z "$od_bv" ] || od_vgt "$OD_SDKV" "$od_bv"; }; then od_bd=$OD_SDKD; od_bv=$OD_SDKV; fi
    done
    OD_SDKD=$od_bd; OD_SDKV=$od_bv
  fi
fi
f claude_sdk_dir "$OD_SDKD"
f claude_sdk_ver "$OD_SDKV"
OD_LINK=""
if [ -n "$NODE_P" ]; then
  if mkdir -p "$R/clients/$INST" && chmod 700 "$R" "$R/clients" "$R/clients/$INST" && ln -sfn "$NODE_P" "$R/clients/$INST/node"; then
    OD_LINK=$(readlink "$R/clients/$INST/node" 2>/dev/null)
  fi
fi
f node_link "$OD_LINK"

printf 'OPENDOTS-PROBE/1 %s {"v":1,"f":{%s}}\n' "$NONCE" "$\{OD_J#,}"
`;

export interface ProbeParams {
  nonce: string;
  instanceId: string;
  /** 助手版本（helper.mjs 内容的 sha256）。 */
  helperVersion: string;
  /** claude-runner.mjs 的 sha256；还不传 runner 时为 null（A2 接）。 */
  runnerHash: string | null;
  /** 机器设置里填的程序路径（服务器上的 posix 绝对路径）。 */
  settings?: { node?: string | null; git?: string | null; codex?: string | null; claude?: string | null };
  /** 检查 codex 登录状态时用的 CODEX_HOME（Codex 条目的 remote.configDir）；不给、为 null 时用服务器上默认的 ~/.codex。 */
  codexHome?: string | null;
  nodeMinMajor?: number;
  searchDirs?: readonly string[];
  /** 先认这个版本的服务器 SDK（8.2）；默认测过的 CLAUDE_TESTED_SDK_VERSION。 */
  claudeSdkVersion?: string;
}

function checkSdkVersion(v: string): string {
  if (!/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(v)) throw new Error(`SDK 的版本应是 x.y.z：${JSON.stringify(v)}`);
  return v;
}

const hexRe = (min: number, max: number) => new RegExp(`^[0-9a-f]{${min},${max}}$`);

function checkHex(name: string, v: string, min: number, max: number): string {
  if (!hexRe(min, max).test(v)) throw new Error(`${name} 应是 ${min === max ? min : `${min}～${max}`} 位小写十六进制`);
  return v;
}

function checkSettingPath(name: string, v: string | null | undefined): string {
  if (v === null || v === undefined || v === "") return "";
  if (!isCanonicalPosixPath(v)) throw new Error(`机器设置里的 ${name} 路径应是规范化的 posix 绝对路径：${JSON.stringify(v)}`);
  return v;
}

/** 探测脚本（stdin 给 `sh -s`）。 */
export function buildProbeScript(p: ProbeParams): string {
  const dirs = p.searchDirs ?? DEFAULT_SEARCH_DIRS;
  for (const d of dirs) if (/[\0\r\n]/.test(d)) throw new Error("找程序的目录里不能有换行");
  return scriptWithParams(
    {
      nonce: checkHex("随机数", p.nonce, 16, 64),
      instance: checkHex("实例编号", p.instanceId, 16, 64),
      helper_version: checkHex("助手版本", p.helperVersion, 64, 64),
      runner_hash: p.runnerHash === null ? "" : checkHex("runner 的哈希", p.runnerHash, 64, 64),
      runsh_hash: RUN_SH_SHA256,
      node_min: String(p.nodeMinMajor ?? NODE_MIN_MAJOR),
      dirs: dirs.join("\n"),
      node_setting: checkSettingPath("node", p.settings?.node),
      git_setting: checkSettingPath("git", p.settings?.git),
      codex_setting: checkSettingPath("codex", p.settings?.codex),
      claude_setting: checkSettingPath("claude", p.settings?.claude),
      codex_home: checkSettingPath("CODEX_HOME", p.codexHome),
      claude_sdk_version: checkSdkVersion(p.claudeSdkVersion ?? CLAUDE_TESTED_SDK_VERSION),
    },
    MACHINE_ID_SH + PROBE_BODY,
  );
}

// ---------- run.sh ----------

/**
 * 主连接的固定入口（3.5）。stdin 第一行 `OPENDOTS-START/1 <实例编号> <助手版本> <node 路径的 sha256> <随机数>`，
 * 四个字段都核对只含十六进制；`bin/<助手版本>/helper.mjs` 的 sha256 要等于助手版本，`clients/<实例编号>/node`
 * 链接指向的路径的 sha256 要等于第三个字段；都对才 exec 助手（命令行照 H1 的 helperArgv：实例编号、随机数）。
 * 对不上就输出一行 `OPENDOTS-RUN-ERROR/1 <错误码>` 退出。
 */
export const RUN_SH = sh`# OpenDots run.sh (m7-spec 3.5). Fixed text: reads one line from stdin, checks it, then execs the helper.
umask 077
od_err() { printf 'OPENDOTS-RUN-ERROR/1 %s\n' "$1"; exit 3; }
od_hex() {
  case $1 in ''|*[!0-9a-f]*) return 1;; esac
  [ $\{#1} -ge "$2" ] && [ $\{#1} -le "$3" ]
}
IFS= read -r od_line || od_err no_start_line
IFS=' '
set -f
set -- $od_line
[ $# -eq 5 ] || od_err bad_start_line
[ "$1" = OPENDOTS-START/1 ] || od_err bad_start_line
od_hex "$2" 16 64 || od_err bad_instance
od_hex "$3" 64 64 || od_err bad_helper_version
od_hex "$4" 64 64 || od_err bad_node_hash
od_hex "$5" 16 64 || od_err bad_nonce
D=$\{0%/*}
[ "$D" != "$0" ] || D=.
H="$D/bin/$3/helper.mjs"
N="$D/clients/$2/node"
[ -f "$H" ] || od_err helper_missing
od_s=$(sha256sum < "$H") || od_err helper_hash
[ "$\{od_s%% *}" = "$3" ] || od_err helper_hash
od_l=$(readlink "$N") || od_err node_link
od_s=$(printf '%s' "$od_l" | sha256sum) || od_err node_hash
[ "$\{od_s%% *}" = "$4" ] || od_err node_hash
exec "$N" "$H" "$2" "$5"
`;
export const RUN_SH_SHA256 = sha256(RUN_SH);

/** node 路径的 sha256（第一行的第三个字段；路径按 UTF-8 的字节算，和 run.sh 里 readlink 的输出一致）。 */
export function nodePathHash(nodePath: string): string {
  return sha256(Buffer.from(nodePath, "utf8"));
}

/** 主连接写进 stdin 的第一行（含换行）。 */
export function startLine(o: { instanceId: string; helperVersion: string; nodePath: string; nonce: string }): string {
  checkHex("实例编号", o.instanceId, 16, 64);
  checkHex("助手版本", o.helperVersion, 64, 64);
  checkHex("随机数", o.nonce, 16, 64);
  if (!isCanonicalPosixPath(o.nodePath)) throw new Error("node 路径不合格");
  return `${START_PREFIX} ${o.instanceId} ${o.helperVersion} ${nodePathHash(o.nodePath)} ${o.nonce}\n`;
}

/** 主连接 stdout 上的握手行扫描（只在前 64 KiB 里找，H1 的 BannerScanner）。 */
export function helperBannerScanner(nonce: string): BannerScanner {
  checkHex("随机数", nonce, 16, 64);
  return new BannerScanner(nonce);
}

/** 握手行之前丢掉的输出里找 run.sh 的报错（找不到握手行时用）。错误码只收 `[a-z_]`。 */
export function findRunError(discarded: Buffer | string): string | null {
  return findTagged(discarded, RUN_ERROR_PREFIX);
}

function findTagged(buf: Buffer | string, prefix: string): string | null {
  const text = typeof buf === "string" ? buf : buf.toString("utf8");
  for (const line of text.split("\n")) {
    if (!line.startsWith(prefix)) continue;
    const code = line.slice(prefix.length).trim();
    if (/^[a-z][a-z0-9_]{0,63}$/.test(code)) return code;
  }
  return null;
}

// ---------- 安装脚本 ----------

const INSTALL_BODY_HEAD = sh`NONCE=$(od_get nonce); NONCE=$\{NONCE%x}
od_hex "$NONCE" 16 64 || od_fail bad_nonce
HV=$(od_get helper_version); HV=$\{HV%x}
od_hex "$HV" 64 64 || od_fail bad_helper_version
RH=$(od_get runner_hash); RH=$\{RH%x}
[ -z "$RH" ] || od_hex "$RH" 64 64 || od_fail bad_runner_hash
RSH=$(od_get runsh_hash); RSH=$\{RSH%x}
od_hex "$RSH" 64 64 || od_fail bad_runsh_hash
R=.opendots-remote
if [ -L "$R" ]; then od_fail root_is_symlink; fi
mkdir -p "$R/bin" || od_fail mkdir
chmod 700 "$R" "$R/bin" || od_fail chmod
T="$R/bin/.install-$$"
od_clean() { rm -f "$T/helper.mjs" "$T/claude-runner.mjs" "$T/run.sh"; rmdir "$T" 2>/dev/null; }
od_clean
mkdir "$T" || od_fail mkdir_tmp
`;

const INSTALL_BODY_TAIL = sh`D="$R/bin/$HV"
{ mkdir -p "$D" && chmod 700 "$D"; } || { od_clean; od_fail mkdir_version; }
mv -f "$T/helper.mjs" "$D/helper.mjs" || { od_clean; od_fail move_helper; }
if [ -n "$RH" ]; then mv -f "$T/claude-runner.mjs" "$D/claude-runner.mjs" || { od_clean; od_fail move_runner; }; fi
mv -f "$T/run.sh" "$R/run.sh" || { od_clean; od_fail move_runsh; }
od_clean
# 留最近两版：当前这版，加上别的版本里最新的一个
set -f
od_keep=""
for od_n in $(ls -1t "$R/bin" 2>/dev/null); do
  od_hex "$od_n" 64 64 || continue
  [ "$od_n" = "$HV" ] && continue
  if [ -z "$od_keep" ]; then od_keep=$od_n; continue; fi
  rm -f "$R/bin/$od_n/helper.mjs" "$R/bin/$od_n/claude-runner.mjs"
  rmdir "$R/bin/$od_n" 2>/dev/null
done
set +f
printf 'OPENDOTS-INSTALL/1 %s ok\n' "$NONCE"
`;

function b64Lines(b: Buffer): string {
  const s = b.toString("base64");
  const out: string[] = [];
  for (let i = 0; i < s.length; i += 76) out.push(s.slice(i, i + 76));
  return out.join("\n");
}

/** 一段文件：base64 的 here-doc 写到临时目录，核对 sha256（`hashVar` 为空时不核对）。 */
function fileSection(name: string, delim: string, content: Buffer, hashVar: string | null, err: string): string {
  const check = hashVar === null ? "" : `if [ -n "$${hashVar}" ]; then [ "$(od_sha "$T/${name}")" = "$${hashVar}" ] || { od_clean; od_fail ${err}_hash; }; fi\n`;
  return `base64 -d > "$T/${name}" <<'${delim}' || { od_clean; od_fail decode_${err}; }\n${b64Lines(content)}\n${delim}\n${check}`;
}

export interface InstallPayload {
  helper: Buffer;
  /** claude-runner.mjs；还不传时为 null（A2 接）。 */
  runner: Buffer | null;
}

/** 助手版本：helper.mjs 内容的 sha256（3.5）。 */
export function helperVersionOf(helper: Buffer): string {
  return sha256(helper);
}

/**
 * 安装脚本（stdin 给 `sh -s`，3.5）：只在探测报 bin/<助手版本>/ 没装好、或 run.sh 不是这一版时跑。
 * base64 的 here-doc 带上 helper.mjs、claude-runner.mjs、run.sh，base64 -d 写临时目录，sha256sum 核对，mv 换位置；
 * 留最近两版。不用 rm -rf：临时目录和旧版本目录里只有已知的几个文件，逐个删再 rmdir。
 */
export function buildInstallScript(nonce: string, payload: InstallPayload): string {
  const hv = helperVersionOf(payload.helper);
  const rh = payload.runner === null ? "" : sha256(payload.runner);
  const sections = [
    fileSection("helper.mjs", "OPENDOTS_FILE_HELPER", payload.helper, "HV", "helper"),
    fileSection("claude-runner.mjs", "OPENDOTS_FILE_RUNNER", payload.runner ?? Buffer.alloc(0), "RH", "runner"),
    fileSection("run.sh", "OPENDOTS_FILE_RUNSH", Buffer.from(RUN_SH, "utf8"), "RSH", "runsh"),
  ];
  return scriptWithParams(
    { nonce: checkHex("随机数", nonce, 16, 64), helper_version: hv, runner_hash: rh, runsh_hash: RUN_SH_SHA256 },
    `${INSTALL_BODY_HEAD}${sections.join("")}${INSTALL_BODY_TAIL}`,
  );
}

// ---------- 解析输出 ----------

export type BootstrapErrorKind = "ssh" | "timeout" | "script" | "output" | "facts";

export class BootstrapError extends Error {
  readonly kind: BootstrapErrorKind;
  /** kind = ssh：按 stderr 判断的原因。 */
  readonly sshFailure: SshFailure | null;
  /** kind = script：脚本报的错误码；kind = facts：哪一项事实。 */
  readonly code: string | null;
  constructor(kind: BootstrapErrorKind, message: string, extra: { sshFailure?: SshFailure; code?: string } = {}) {
    super(message);
    this.name = "BootstrapError";
    this.kind = kind;
    this.sshFailure = extra.sshFailure ?? null;
    this.code = extra.code ?? null;
  }
}

/** 探测输出的一行最长多少（事实都 base64 过，PATH、环境变量名单是大头）。 */
export const PROBE_MAX_STDOUT = 1024 * 1024;

const probeJsonSchema = z
  .object({
    v: z.literal(1),
    f: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,31}$/), z.string().max(256 * 1024).regex(/^[A-Za-z0-9+/]*={0,2}$/)),
  })
  .strict();

/** 严格的 base64：解码再编码要和原文一样。 */
function strictB64(s: string): Buffer | null {
  const b = Buffer.from(s, "base64");
  return b.toString("base64") === s ? b : null;
}

/**
 * 从探测的 stdout 里找 `OPENDOTS-PROBE/1 <随机数> {json}` 这一行（前面可能有 shell 启动文件打印的东西），
 * 解出每一项事实的原始字节。脚本自己报错（OPENDOTS-ERROR/1）时抛 script。
 */
export function parseProbeOutput(stdout: Buffer, nonce: string): Map<string, Buffer> {
  const text = stdout.toString("utf8");
  const head = `${PROBE_PREFIX}${nonce} `;
  for (const line of text.split("\n")) {
    if (!line.startsWith(head)) continue;
    let json: unknown;
    try {
      json = JSON.parse(line.slice(head.length));
    } catch {
      throw new BootstrapError("output", "探测输出的 JSON 解析不了");
    }
    const r = probeJsonSchema.safeParse(json);
    if (!r.success) throw new BootstrapError("output", `探测输出的格式不对：${r.error.issues[0]?.message ?? ""}`);
    const out = new Map<string, Buffer>();
    for (const [k, v] of Object.entries(r.data.f)) {
      const b = strictB64(v);
      if (b === null) throw new BootstrapError("output", `探测输出里 ${k} 的 base64 不合格`);
      out.set(k, b);
    }
    return out;
  }
  const err = findTagged(text, SCRIPT_ERROR_PREFIX);
  if (err) throw new BootstrapError("script", `探测脚本报错：${err}`, { code: err });
  throw new BootstrapError("output", "探测没有输出结果行");
}

/** 安装的输出：成功返回，否则抛 script / output。 */
export function parseInstallOutput(stdout: Buffer, nonce: string): void {
  const text = stdout.toString("utf8");
  if (text.split("\n").some((l) => l === `${INSTALL_PREFIX}${nonce} ok`)) return;
  const err = findTagged(text, SCRIPT_ERROR_PREFIX);
  if (err) throw new BootstrapError("script", `安装脚本报错：${err}`, { code: err });
  throw new BootstrapError("output", "安装没有输出结果行");
}

// ---------- 跑 ----------

export interface BootstrapRunOptions extends SshSpawnOptions {
  timeoutMs?: number;
  redact?: (s: string) => string;
}

function sshProblem(r: { code: number | null; stderr: string; timedOut: boolean }, what: string): BootstrapError | null {
  if (r.timedOut) return new BootstrapError("timeout", `${what}超时`);
  if (r.code === 255) {
    const kind = classifySshFailure(r.code, r.stderr);
    const tail = r.stderr.trim().split("\n").slice(-3).join(" / ");
    return new BootstrapError("ssh", `${what}时 ssh 失败（${kind}）：${tail}`, { sshFailure: kind });
  }
  return null;
}

/** 探测一次（短命的 `sh -s` 连接），返回校验过的事实。事实不合格抛 facts（code 是哪一项）。 */
export async function runProbe(target: SshTarget, params: ProbeParams, opts: BootstrapRunOptions): Promise<ProbeFacts> {
  const script = buildProbeScript(params);
  const r = await runShortSsh(target.program, sshArgs(target, "script"), script, {
    ...opts,
    timeoutMs: opts.timeoutMs ?? 90_000,
    maxStdout: PROBE_MAX_STDOUT,
  });
  const bad = sshProblem(r, "探测");
  if (bad) throw bad;
  if (r.overflow) throw new BootstrapError("output", "探测输出超过 1 MiB");
  const fields = parseProbeOutput(r.stdout, params.nonce);
  try {
    return validateProbeFields(fields);
  } catch (e) {
    if (e instanceof FactError) throw new BootstrapError("facts", e.message, { code: e.fact });
    throw e;
  }
}

/** 探测的结果里要不要装（3.5：bin/<助手版本>/ 没装好、run.sh 不是这一版、要的 runner 不在）。 */
export function needsInstall(facts: ProbeFacts): boolean {
  return !facts.installed.helper || !facts.installed.runSh || facts.installed.runner === false;
}

/**
 * 安装（短命的 `sh -s` 连接）。链路不稳时一次 3 MB 的上传可能被重置（X11），ssh 本身失败、超时时重试，
 * 最多 `attempts` 次；脚本自己报的错（哈希对不上等）不重试。
 */
export async function runInstall(target: SshTarget, payload: InstallPayload, opts: BootstrapRunOptions & { attempts?: number }): Promise<void> {
  const attempts = Math.max(1, opts.attempts ?? 3);
  let last: BootstrapError | null = null;
  for (let i = 0; i < attempts; i++) {
    const nonce = newNonce();
    const r = await runShortSsh(target.program, sshArgs(target, "script"), buildInstallScript(nonce, payload), {
      ...opts,
      timeoutMs: opts.timeoutMs ?? 180_000,
      maxStdout: 64 * 1024,
    });
    const bad = sshProblem(r, "安装");
    if (bad) {
      last = bad;
      // 认证失败、主机密钥不对，重试没用
      if (bad.sshFailure === "auth_failed" || bad.sshFailure === "host_key_changed" || bad.sshFailure === "host_key_unknown") throw bad;
      continue;
    }
    parseInstallOutput(r.stdout, nonce);
    return;
  }
  throw last ?? new BootstrapError("ssh", "安装失败");
}
