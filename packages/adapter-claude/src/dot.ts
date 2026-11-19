// SPDX-License-Identifier: GPL-3.0-or-later
// Claude 当 Dot 的大脑（m5-spec 第 4 节）：DotBrainDriver 的 Claude 实现。每个 Dot 一个 runner（协议 v2 的 Dot 模式），
// 归属 {kind: "dot", id: dotId}；第二层兜底的一次性摘要另起一个短命 runner（oneshot.run），归属也