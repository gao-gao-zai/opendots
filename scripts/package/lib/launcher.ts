// SPDX-License-Identifier: GPL-3.0-or-later
// Linux 包顶层的启动脚本 opendots（m6-spec 2.3）：用附带的 Node 跑 app/server.mjs，参数原样交给服务。
//
// 经符号链接启动时（比如 ~/.local/bin/opendots 指向安装目录里的这个文件），$0 是链接的位置，按它找 node/ 会找不到、
// 退出码 127。所以先 readlink -f 解开链接（一层套一层的也解到底），再按这个文件真正所在的目录找。

/** 启动脚本的全文。 */
export function linuxLauncher(version: string): string {
  return [
    "#!/bin/sh",
    `# OpenDots ${version}：用附带的 Node 跑后台服务。参数原样交给服务。`,
    "# 经符号链接启动时 $0 是链接的位置：先 readlink -f 找到这个文件本身，按它所在的目录找 node/ 和 app/。",
    'd=$(dirname "$(readlink -f "$0")")',
    'exec "$d/node/bin/node" "$d/app/server.mjs" "$@"',
    "",
  ].join("\n");
}
