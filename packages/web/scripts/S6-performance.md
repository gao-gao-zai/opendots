# S6 浏览器离线性能补充

在隔离构建主机先构建候选 Web，不对真实服务、账号、模型或平台运行。沿用 `dist-smoke.mjs` 的合成 API、回环监听、独立 Chrome profile 和外网域名隔离。原命令 `node scripts/dist-smoke.mjs` 的行为不变。

在 `packages/web` 下执行扩展模式：

```sh
OPENDOTS_S6_PERF=1 OPENDOTS_S6_SAMPLES=100 OPENDOTS_S6_OUTPUT=/absolute/result.json node scripts/dist-smoke.mjs
node scripts/s6-compare.mjs /absolute/baseline.json /absolute/candidate.json
```

使用同一份 `dist-smoke.mjs`、`s6-browser-perf.mjs` 和 `s6-browser-probe.js`，仅替换 `dist` 来比较基线与候选。两版构建的依赖、Chrome、机器、视口、开关和其他负载保持一致。脚本不依赖候选新增的 UI 诊断接口。按 ABBA/BAAB 或交替顺序跑，保留每轮原始 JSON、源码 SHA 与 dist 校验值。`OPENDOTS_S6_LABEL` 可写本轮 SHA/顺序。先用 `OPENDOTS_S6_SAMPLES=3` 做通路检查，其统计不报 P95，也不计正式验收。

默认每档 100 次。

- 冷、热 HTTP 资源缓存首屏：导航开始到可用输入框再到两次 animation frame。新页面的 QueryClient 均为空。冷档 no-store。热档预热后给 immutable assets 缓存。浏览器进程、操作系统缓存并不冷启动。
- 普通问题：列表正常、503、挂起 5 秒三档，从真实输入、发送、本人单次费用确认到合成本地接收后输入清空和绘制。逐档断言 `/work-orders` 读取增量为 0、合成收件恰好 100 次。不是实际模型回答或服务端收件 P95 的替代证据。
- 高级普通会话的 8k、64k、200k 字符 Markdown 快照每 40 ms 更新，同时输入 100 次，逐次核对草稿，断言帧数确有增加。记录输入到两帧的时间和浏览器 longtask（支持才有）。普通受限问答仍沿用完整回答展示的现有契约。
- 200 条合成历史、3 个历史会话：先预热 6 次，再重开 100 次。核对最后一条历史加载及切回当前页。逐次记录活跃 EventSource、MutationObserver、timeout、interval、fetch、DOM 节点与可用时的 Chrome heap。后 10 次资源峰值不超过前 10 次（timeout 容许 2 个瞬态计时器），全程保留一个页面级 EventSource，服务端最后也仅持有一个流。

另由 `dotOutputStore.test.ts` 确定性核对 100 个会话订阅、释放后零监听器、临时正文/会话持有上限、空重连快照完全释放。它与真实浏览器观测分别记证据，不能互相替代。heap 是采样值，不是峰值 RSS、强制 GC 后堆或泄漏证明。固定 3 个历史会话的稳态也不证明无界历史访问下 QueryClient 的 GC。

输出保留每次耗时、样本数、中位数、P95（仅 n≥100）、最大值及原始资源/内存观测。`s6-compare.mjs` 核对两版浏览器、视口、场景和样本量，标出中位数超过 20% 的复审项。需固定负载交替复测后判断。浏览器阶段没有套用服务端 250/300 ms 门槛。

未实测前的预算：每版约 3–10 分钟，重 Markdown 与慢机可能更长，脚本安全超时 30 分钟。两版四轮约 12–40 分钟，不含构建及统一回归。首先跑 3 次通路来校准本机预算。脚本失败不应把原 smoke 的 PASS 当作本扩展通过。

主控的小型流式回答继续显示 Markdown。高级会话超过 8,192 个 UTF-16 代码单元时，先按换行切出稳定的文本块，保留快照中的完整可见文字。生成结束后再显示 Markdown 和引用。对正文没有变化的消息，Markdown 词法分析结果由组件保留，引用仍按最新数据呈现。组件卸载后释放，未增加跨会话缓存。

每档切换到独立页面并校验对应的帧标识，避免把积压的上一档计入新档。计时从程序派发输入事件到两个动画帧，覆盖渲染响应，无法代表物理按键排队时间。200,000 是临时快照字符上限。完整消息落库与历史记录仍由原路径处理。
