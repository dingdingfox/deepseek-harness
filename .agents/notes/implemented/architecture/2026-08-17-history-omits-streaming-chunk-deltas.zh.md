# Agent Note: 历史页省略流式分块增量

Status: implemented

[English](2026-08-17-history-omits-streaming-chunk-deltas.md) | 中文

## 问题

会话日志保存了流式轮次产生的每一条 `assistant/chunk` 增量——每个 token 片段、块开始/结束和 usage 帧各一条事件。history RPC 按消息数分页（`maxMessages`，默认 50），然后发送页内 seq 范围内的全部事件。在重负载会话上，50 条消息膨胀为约 2.6 万条事件、约 5.4 MB JSON（真实会话实测）：其中约 99% 是查看者永远不会渲染的分块增量。在手机的 Tailscale 路径上，这就是 10 秒以上的历史加载；桌面端随会话增长也会感受到。

分块运行只服务于流式：`assistant/message` 事件携带完整的 `message.content`，对话 reducer 直接从这些事件渲染历史（`toAssistantBlocks`），分块只用于实时轮的动画。把分块运行重放给历史查看者是纯粹的无效载荷。

## 决策

`historyPage`（`session.history` 以及 detached/subagent 历史读取背后的单一函数）在分页前过滤掉 `assistant/chunk`。基于消息的分页不变——页仍持有相同的消息窗口，只是去掉冗余增量。客户端的 `loadOlder` 连续性断言从精确相邻（`tail.seq + 1 === baseSeq`）放宽为「确实更旧」（`tail.seq < baseSeq`），因此页间被剥离的分块不会触发 fail-soft 守卫。实时 mux 事件流不受影响：流式动画仍收到每一条分块。

唯一的内容损失是被中断的轮次：其部分文本只存在于分块中、从未产出 `assistant/message`——历史显示中断，但不显示半截文本。这是罕见且瞬态的状态，为载荷收益接受该取舍。

## 曾考虑的替代方案

- **保留完整事件页并在 WebSocket 上压缩**：传输层没有 permessage-deflate；加入它是改动面大得多的传输层变更，且对存储日志的增长毫无作用。
- **客户端收到后再过滤**：字节仍然跨网络传输，手机加载依旧慢。
- **为分块省略增加配置开关**：增量对任何客户端都没有历史查看价值；开关会把一个无人需要做的选择固化为配置。

## 结果

- 历史页在分块重负载会话上缩小约 50 倍（实测页面 5.4 MB → 约 200 KB）；手机历史加载从 10 秒以上降到远低于 1 秒。
- 页边界基于消息且不变；`hasMore` 语义不变。
- `assistant/chunk` 事件仍保留在存储日志和实时 mux 帧中；流式与持久化均无变化。
- `loadOlder` 守卫仍然丢弃并非确实更旧的页（防御乱序服务器），只是不再把被剥离的分块误判为乱序。
