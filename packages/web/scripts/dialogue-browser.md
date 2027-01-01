# 主控聊天离线验收

在项目批准的构建主机上，将本次文件应用到隔离源码后，从 `packages/web` 执行：

```sh
pnpm exec vitest run src/pages/dots/dialogue.test.tsx src/pages/dots/dialogueSend.test.ts src/pages/work-orders/goalPreviewBrain.test.tsx
node scripts/dialogue-browser.mjs
```

浏览器脚本在内存中打包真实 `GoalComposer`、React Query 与任务表单，启动仅监听 `127.0.0.1` 的临时静态服务和全新无个人资料的无头 Chrome。REST、问答、任务计划和模型能力均为内存 stub；脚本不会启动 OpenDots 服务、读取用户数据、连接模型或执行任务。`CHROME_BIN` 可指定构建主机上的 Chrome。

覆盖 API/Codex/Claude 普通发送、`plain:true` 与最新模型版本、历史/引用/资料/经验的逐轮确认、旧服务器确认、模型变化、不可用原因去重、延迟读取期间改草稿/断线/只读、上下文变化及 Codex 完整任务表单入口。输出只报告合成 UI 验收，不证明真实大脑隔离、模型可用性、任务执行或持久化。

依赖本次契约修改：`needsConversationContext` 识别“上个回答解释一下”；任务分类识别“帮我给项目加一个登录页”；服务端仅在 `confirmationRequired:false` 的普通直发使用 `plain:true` 并禁用隐式经验。旧服务器未显式返回 `false` 时继续原确认协议。
