# Codex 中的 OpenDots 会话可见性

2026-11-22 调研；产品尚未启用隐藏或迁移。目标是减少 Codex 桌面普通会话列表中的 OpenDots 线程，同时保留 OpenDots 重启恢复能力。

## 当前行为

Dot 大脑和 Agent 的主线程需要持久化，使用同一 Codex 用户目录时会进入它的线程库。一次性摘要已经使用临时线程；普通探测只查模型列表，工具核对使用独立的临时目录。修改 clientInfo 的名字不能给线程加上通用的“隐藏”标志。

## 两条路线

| 路线 | 结果 | 实施条件 |
| --- | --- | --- |
| 独立 Codex 用户目录 | OpenDots 使用自己的持久线程库，桌面仍使用原库；支持重启恢复 | 现有设置支持 Codex 用户目录。用户需要在新目录登录；现有线程与恢复记录需先制定迁移方案，不能直接切换后继续按旧线程 ID 恢复 |
| 持久化隐藏分支 | 同一库中的子线程不进普通 thread/list，仍可按 ID 冷恢复 | 实验性 API；需要维护锚点、分叉、归档和旧线程迁移，适配器仍须核对每次打开/恢复后的实际权限、目录与工具 |

临时线程 `ephemeral:true` 不持久保存 rollout，冷恢复返回 `no rollout found`。普通线程直接归档后恢复会报 `is archived`，取消归档又回到普通列表，不能直接用作持久隐藏方案。

## 隐藏分支的原生结果

在 Linux 的精确 Codex `0.171.0-alpha.13` 和 `0.172.0-alpha.2` 上，使用临时 HOME/CODEX_HOME、合成凭据与本机假模型验证：

1. 建立本地持久化、paginated 的父线程。
2. `thread/fork { threadId: parentId, attachToSource: true, ephemeral: false }` 建立持久化附属线程；普通列表不返回它。
3. 关闭 app-server 后重新启动，按子线程 ID 恢复成功，普通列表仍不包含它。
4. 归档锚点父线程后再次冷启动，子线程仍能恢复，普通列表为空。

该方案针对普通列表可见性。明确查询附属线程或按 ID 读取仍可访问；它不是数据访问隔离。Windows 桌面及其他 Codex 版本仍需对应回归，不能直接作为发布能力启用。

后续实现至少覆盖：锚点创建的幂等性、父子生命周期、旧线程迁移与回滚、原生请求/汇报凭据换代、恢复权限自检、异常结果不重放任务，以及账户/用户目录变更。不要把新增分叉造成的线程 ID 变化误认为新任务，或丢失既有汇报与预算关联。

## 其他协议项

- `thread/start` 没有通用隐藏参数；实验性 `attachToSource` 属于 `thread/fork`。
- `thread/list.sourceKinds`、`excludedThreadIds` 是查询方过滤，OpenDots 无法代 Codex 桌面修改其查询。
- `originators` 的过滤在所测本地 app-server 上拒绝；`threadSource` 是分析标签。

依据：[精确版本线程协议](https://github.com/openai/codex/blob/rust-v0.171.0-alpha.13/codex-rs/app-server-protocol/src/protocol/v2/thread.rs#L639)、[归档与恢复实现](https://github.com/openai/codex/blob/rust-v0.171.0-alpha.13/codex-rs/app-server/src/request_processors/thread_processor.rs#L5239)。本轮未向真实模型发起测试请求。
