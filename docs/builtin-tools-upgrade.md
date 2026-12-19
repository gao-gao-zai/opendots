# 内置 Agent 工具升级（2026-12-12）

> 2026-12-19 已在集成分支完成新一轮构建与 Windows 11 原生验收。下文中的开发分支、SSH 超时与待验证项属于当时记录。最新结果见[集成验证记录](./integration-20261219.md)。

本批在 `codex/windows-builtin-sandbox` 既有工作副本上继续开发，参考 Pi 的编辑体验和 OpenCode 的 patch、过滤与硬性策略分层。保留独立工具宿主、平台单次批准、MXC/Job、受控回写；外置 Codex 和 Claude Code 的原生行为未改。没有调用真实模型。

## 实现范围

- `edit` 保留旧的 `path/oldText/newText`，也接受 `path/edits`（1～100 项）。所有匹配基于原文，必须唯一且不重叠；CRLF 与 LF 仅在定位时等价，保留原 BOM 和未修改的行尾。未采用模糊替换。
- `write/edit/patch` 返回有界 diff，最多 32 KiB；平台文件变更条目展示 diff 和完整变更文件清单。文本变换是本仓实现，没有复制 Pi/OpenCode 源文件，也没有引入它们的 CLI。覆盖已有的大文件或非 UTF-8 文件仍可进行，旧内容不适合生成 diff 时明确省略，仍核对文件身份。
- `patch` 支持 Begin/End Patch、Add/Update/Delete 和 Update 的 Move to。最多 32 个文件，单文件 1 MiB，总处理量 4 MiB；按行严格匹配，累计比较最多 800 万次。目标全部预检，拒绝重复/别名/父子冲突；新增父目录逐层检查后创建。Delete/Move 不接受最终文件符号链接。逐文件原子提交，多文件不是整体事务，失败理由列出已经完成的文件。
- Windows 私有工作副本中的 Delete/Move 在写入前整批拒绝；成功 Add/Update 接入原有回写，执行失败停止本代并保留副本。已有 MXC 原生边界保持不变。
- `find/grep` 支持 include/exclude、hidden 和分层 `.gitignore`，默认隐藏项不参与且遵守忽略规则。Glob 支持 `*`、`**`、`?`、字符组，不支持花括号/扩展组；不含 `/` 的模式按各层文件名匹配。`grep` 另有 literal 与 0～5 行上下文。搜索不跟随链接或 junction，不能覆盖禁读范围，不启动外部搜索命令或联网。
- `.gitignore` 每文件 64 KiB、总计 256 KiB、最多 256 个；每条规则 512 字符、单文件最多 1024 条、共 4096 条。忽略规则编译和所有 glob/ignore 匹配均在可终止、32 MiB、每请求 2 秒截止的 Worker 中，取消和结束等待回收；正则搜索保留原有独立 Worker 及扫描/输出上限。
- 私有 `tool.check` 做只读预检；平台先预检硬性路径限制，再发起原有审批，执行时仍重查。预检不会签发批准。审批绑定完整批量编辑或 patch，自动审核证据校验同步扩展，策略版本升为 5；超大上下文仍明确拒绝，不截断后放行。
- 唯一新增运行依赖是锁中已有的 `ignore@5.3.2`。单文件产物审计只放行其指定入口，仍拒绝模型/平台密钥模块及非 Node 外部导入。Worker 通过同一文件 URL 自启动，打包后无额外 worker 文件或 node_modules 运行要求；此行为仍待构建验证。

## 验证状态

已经编写纯编辑、编辑集成、patch/预检/部分失败、搜索过滤/恶意规则/取消、平台接线/审核证据测试，扩展独立产物冒烟和原生 Windows 验收。独立只读复审发现的 `.gitignore` 主线程回溯风险已修复，再次静态复审没有新的确定问题。`git diff --check` 通过。这些静态结论不替代运行验证。

windows-build-host 标准包装器最近尝试：`wsb-pkg-20261212-224208-3970d1`，槽位 `<build-root>\wsb-pkg\src`，计划命令 `powershell -NoProfile -File .tmp/final-focused.ps1`。连接 `<build-host>:<ssh-port>` 超时，SSH 255、包装器退出 1；连接检查失败，依赖恢复、测试、类型检查、lint 和构建均未启动。此前批次的通过结果不能代表本批。

连接恢复后按原项目技能执行：

1. 标准包装器同步当前工作副本并按新锁恢复依赖，执行 `.tmp/final-focused.ps1`：工具宿主、内置会话、自动审核、进程/沙箱定向测试，整仓类型检查、lint，构建并审计新工具宿主、MXC broker、原生 helper 和验收 bundle。
2. 修复运行失败，再经 `.tmp/full-regression.ps1` 在 windows-build-host 执行整仓回归；只操作一次性远端验证 checkout 的索引。
3. 回传并核对新构建产物哈希，在获准的本机执行完整 Windows MXC 原生验收。脚本包含批量编辑的 BOM/CRLF、patch 回写、find/grep Worker、ask 审批和 Delete/Move 预检拒绝，也保留先前的隔离、命令、超时/取消/输出上限与清理验收。

没有在本机静默回退执行编译、依赖恢复、类型检查或测试。没有发布、安装、提交、推送或合并。
