# tiny-agent v1 · Issue 清单

**先做 [#21](https://github.com/chasey-labs/tiny-agent/issues/21)，再做 [#22](https://github.com/chasey-labs/tiny-agent/issues/22)，最后用 [#18](https://github.com/chasey-labs/tiny-agent/issues/18) 验收。** 用户只问一句「帮我看看 example.com 讲了什么？」，模型请求两次，中间只抓一次网页。再做 B 组，验证任务能停、结果能恢复、工具不重跑。#4 和 #15 可以并行，不挡这条主线。

| 阶段 | GitHub issue | 通过条件 |
| --- | --- | --- |
| A · 首次调用工具 | #21、#22、#18 | 第二次模型请求确实携带网页内容 |
| B · 最小可靠核心 | #23、#24、#25、#26、#27 | 每轮独立取消，重发不重复，重启不重跑 |
| C · 浏览器 | #4、#15、#28、#29、#30、#9、#31、#10、#11 | 关页继续执行，重连看进度，点停止只取消指定轮次 |
| D · 命令行 | #32、#33、#12 | Web 和命令行使用同一核心、同一份会话 |
| E · 更多工具 | #19、#34、#20 | 搜索和本机命令沿用同一套执行、停止和恢复规则 |

共 23 张，进度见 [v1 最小 Agent](https://github.com/chasey-labs/tiny-agent/milestone/2)。A1 等代号用于标注依赖，标题中的编号直达 GitHub。#4、#15、#10、#11、#19 沿用原票，下面补充排期和验收建议。

- **起点：**[设计报告](./report.html)；代码按 [PR #17](https://github.com/chasey-labs/tiny-agent/pull/17) 合入后的 `main`（`8c15664`）估算。#8 已经能流式回答一次，不重复实现。
- **一个 issue 一个 PR：**用 `git diff --find-renames --shortstat <base>...HEAD` 统计，行数为新增 + 删除，含测试、锁文件、配置和生成物。A1、C6、E1 已到 10 文件预算；预计超过 10 文件或 5,000 行时先拆独立行为，测试跟随行为提交。
- **怎么验收：**运行受影响包的测试、`pnpm type` 和 `pnpm lint`。根目录没有 `test` 脚本，服务端用 `pnpm --filter server test`。自动测试用假上游、真实循环和临时目录，不调用真实模型。真机冒烟单列。

## A · 模型为什么会请求第二次？

### A1 · [#21](https://github.com/chasey-labs/tiny-agent/issues/21) 抽出 Agent 核心库，不启动 HTTP 也能流式回答

依赖：无。预算：10 文件 / 900 行。

- 范围：沿用 #8 和 PR #17 的行为，把模型适配器与直通循环移到 `@tiny-agent/agent-core`。Web 服务通过包导出调用核心，Hono、下游 SSE 编码和流泵留在 server。不加工具、不改请求体和断线策略。
- 文件：从 `apps/server/src` 原样移动 `providers/{types,sse,deepseek}.ts` 和 `agent/loop.ts` 到 `packages/agent-core/src`（4）。新增核心包的 `package.json`、`tsconfig.json`（2）。修改 `apps/server/package.json`、`apps/server/src/{chat,chat.test}.ts` 和 `pnpm-lock.yaml`（4）。
- [ ] GIVEN 同一段假模型流，WHEN 在测试中分别直接调用核心和经 `/api/chat` 消费，THEN 两边的 `AgentEvent` 内容、顺序一致，直调不监听端口、不需真实 Key。
- [ ] 暂停假上游的最后一帧，消费者在放行前已收到首段文字。正常结束只发一次 `done`，有用量时 `usage` 在它之前；提前断流返回 `interrupted`，不发 `done`。
- [ ] 核心不依赖 server、Hono 或浏览器。现有 `chat.test.ts` 的目录检查移到新位置，仍能检出循环中写死的模型厂商名。原路由取消和上游资源释放测试保持通过。
- TS 练习：工作区包导出、类型导入、异步生成器。

### A2 · [#22](https://github.com/chasey-labs/tiny-agent/issues/22) 还原流式工具参数，区分模型结束和任务完成

依赖：A1。预算：8 文件 / 1,000 行。

- 范围：适配器按内容块编号拼接 `input_json_delta`，块结束后解析为 `tool_use_request`。从 `message_delta` 取结束原因，收到 `message_stop` 才发 `finish`。保留可回传的完整助手消息和思考签名，签名不发给 UI。此票不接工具、不请求第二次模型。
- 文件：`packages/agent-core/src/providers/{types,deepseek,deepseek.test}.ts`、`src/agent/{loop,loop.test}.ts`，核心包 `package.json`、`pnpm-lock.yaml`，以及 `apps/server/src/chat.test.ts` 的上游样本。
- [ ] GIVEN 两个工具调用的 JSON 分片交错到达，WHEN 内容块分别结束，THEN 调用号、顺序、参数不串；循环不解析原始 SSE。
- [ ] 正常回答样本显式带 `stop_reason=end_turn`，只发一次 `done`。另测缺失、截断、拒答、矛盾的结束原因以及非法 JSON，都不报成功。
- [ ] 参数已齐但缺 `message_stop`，按中断结束。`finish(tool_use)` 只结束本步，没有启用工具时明确报错，不执行、不发 `done`。
- TS 练习：判别联合、按块维护解析状态、从 `unknown` 收窄输入。

### A3 · [#18](https://github.com/chasey-labs/tiny-agent/issues/18) 用 web_fetch 跑通一次提问、两次模型请求

依赖：A2。预算：9 文件 / 1,800 行。

- 范围：核心只声明 `web_fetch`，不接受前端替换工具定义。收到 `finish(tool_use)` 后，整批校验工具名、非空且不重复的调用号和 URL（HTTP(S)、有主机、无账号密码、1–8192 字符），再串行调用 `POST /v1/tools/fetch`。分片解析由前置票负责；不做 Web、持久化、搜索、Bash 或插件注册表。
- 文件：核心包 `src/agent/{loop,loop.test}.ts`、`src/providers/{types,deepseek}.ts`、`src/tools/{web-fetch,web-fetch.test}.ts`，`packages/shared/src/index.ts` 和 `apps/server/src/{chat,chat.test}.ts`。
- [ ] GIVEN 「帮我看看 example.com 讲了什么？」和调用 C1，WHEN 假抓取返回标题与 Markdown 正文，THEN 检查第二次请求体：原问题、完整助手回复（保留思考签名）、紧随其后的 `tool_result`，其 `tool_use_id` 为 C1。总计模型 2 次、抓取 1 次、`done` 1 次。
- [ ] 同批第二项参数无效时，整批执行 0 次。第一项执行失败时，第二项仍执行；两个结果按序合在一条消息回传，失败项标错。`tool_started`、`tool_output`、`tool_finished` 能按调用号配对。
- [ ] 每轮最多请求模型 10 次，含首次。第 10 次可正常回答，若仍要求工具则不执行该批，报 `step_limit`，不发 `done`。用量每步取最后累计值，再跨步相加；缺报标记不完整。
- [ ] 真机冒烟单独进行：用同一问题确认实际抓取后再回答，不把真实模型请求加入自动测试。
- TS 练习：异步循环、可注入的模型和工具、区分工具失败与整轮失败。

## B · 在任何一步停下来，还能相信哪些记录？

### B1 · [#23](https://github.com/chasey-labs/tiny-agent/issues/23) 用同一份会话记录还原模型输入和用户看到的历史

依赖：A3。预算：8 文件 / 1,600 行。

- 范围：核心先用内存记录 `turn/start`、`step/start`、完整的 `assistant/message`、`tool/start`、`tool/result`、`turn/end`。每步记历史截止序号、生效模型、系统提示、动态上下文、工具定义和选项，不记鉴权信息。最终答案和完成状态属于同一条记录。
- 文件：`packages/agent-core/src` 下的 `session/{events,memory,history,history.test}.ts`、`agent/{loop,loop.test}.ts` 和 `providers/{types,deepseek}.ts`。不接文件系统或浏览器存储。
- [ ] GIVEN 工具调用 C1 已返回网页，WHEN 清空缓存、修改设置并从记录还原，THEN 第 2 步的模型输入不变，界面可只显示摘要；未完成的流式文字不进历史。不要求重建网络字节。
- [ ] 同一份记录生成两种视图：模型收到完整、配对的调用和结果；页面收到工具进度和已保存的答案，不收到请求凭据或思考签名。

### B2 · [#24](https://github.com/chasey-labs/tiny-agent/issues/24) 让每次 Run 独立执行和取消

依赖：B1。预算：7 文件 / 1,200 行。

- 范围：一次 `runTurn()` 执行一轮，可跨多次模型请求。入口为本轮创建独立的 `AbortController`，核心把它的信号传给模型和工具。写完开始记录后、发请求前、两次调用间及提交答案前检查。收尾不使用已取消的信号。空闲会话不保留 Agent 实例。
- 文件：核心包的 `src/agent/{run-turn,run-turn.test,loop,loop.test}.ts`、模型适配器、`web-fetch.ts` 和包导出。这里只做核心取消，不接 HTTP 停止接口。
- [ ] GIVEN 模型生成中、工具运行中、两次工具之间、准备追问模型四个停点，WHEN 明确取消本轮，THEN 当前操作退出，保留已知结果，后续调用 0 次，只记一次 `interrupted`，不发 `done`，之后可接受新问题。
- [ ] 已记录的调用要配齐结果：没有开始记录补 `not_started`，已开始但结果不明补 `unknown`，均标错。取消发生在注册回调之前也不能漏掉。
- [ ] 两个会话同时执行，停止其中一个不影响另一个。入口不展示任何事件时，核心仍能跑完网页案例并保存答案。
- [ ] 结束记录开始写入前取消，中断胜出；开始写入后不改判。答案已保存而 `done` 未送达，查询仍是已完成。

### B3 · [#25](https://github.com/chasey-labs/tiny-agent/issues/25) 记录真的写入磁盘后，才能执行下一步

依赖：B1。预算：6 文件 / 1,200 行。

- 范围：为内存日志的同一写入接口提供 `sessions/<id>.jsonl` 实现。每行带版本、连续 `seq`、`turnId`，按需带 `stepId` 和 `callId`。完整写入并 `fsync` 才算成功。在临时目录独立验收，不在这张票里切换正式入口。
- 文件：核心的 `session/{jsonl,jsonl.test,events,memory}.ts`、`agent/{run-turn,run-turn.test}.ts`。
- [ ] GIVEN 可暂停的磁盘同步，WHEN `turn/start` 或 `step/start` 尚未同步，THEN 不请求模型。助手调用和 `tool/start` 都已同步才能执行工具，`tool/result` 已同步才能发 `tool_finished` 或追问，`turn/end` 已同步才能发 `done`。
- [ ] 写入或同步失败立即停写、停调用，报告保存失败；不补写虚假的成功或中断记录。索引能从日志重建。

### B4 · [#26](https://github.com/chasey-labs/tiny-agent/issues/26) 同一会话只有一个写入者，重复问题不执行第二次

依赖：B2、B3。预算：8 文件 / 1,100 行。

- 范围：核心按会话把查重、接收新轮和写入放在同一临界区，收尾后才释放。锁覆盖不同 Node 进程，恢复也走同一入口。按 `sessionId + turnId` 去重，不比较问题文字。
- 文件：核心的 `session/{lock,lock.test,session,session.test}.ts`、`agent/run-turn.ts` 和子进程测试入口。若需引入锁依赖，另计包清单和锁文件，仍不超过 8 文件。
- [ ] GIVEN 两个进程同时提交，WHEN 同一轮重发，THEN 只执行一次，重复者得到 `duplicate_turn`；同会话新轮得到 `busy`，不排队、不抢占。另一个会话能并行。
- [ ] 完成后重发原编号只查询原结果；用户主动再问同一句、换了编号，可以执行。持锁者尚在运行时，另一个进程不能把它标为崩溃。

### B5 · [#27](https://github.com/chasey-labs/tiny-agent/issues/27) 进程被强制结束后，只修复记录，不自动续跑

依赖：B4。预算：7 文件 / 1,600 行。

- 范围：持写锁打开会话，先校验、再补缺、最后结束未收尾的轮次。复用显式取消的缺项规则。恢复完成只等待新输入，不启动模型或工具。
- 文件：核心的 `session/{recover,recover.test,jsonl,history,session}.ts`、进程中断测试及其子进程入口。
- [ ] GIVEN 已保存助手调用，WHEN 分别在开始记录前、工具已生效但结果未保存、结果已保存后强杀子进程，THEN 分别得到 `not_started`、`unknown`、原结果。前两者向模型标错，不能当成功；界面要说明未自动重试。
- [ ] 用进程外计数器证明第二种情况执行总数仍为 1。不给被杀进程额外保存机会；恢复一半再退出、连续打开两次，仍只有一个结果和一条结束记录。已有 `turn/end` 不再追加。恢复期间模型和工具调用均为 0。
- [ ] 只隔离缺换行的尾片：先验证完整前缀，备份残片后截到最后一个换行并同步。完整坏行、跳号、配对冲突或未知版本保留原件、转只读，报行号和原因。

## C · 如何让浏览器随时离开，又能回来查看和停止任务？

### C1 · [#4](https://github.com/chasey-labs/tiny-agent/issues/4) 设置页能区分检查中、已连接和未连接

依赖：无。预算：5 文件 / 400 行。

- 范围：Rspack 开发代理把 `/api` 转给本机 server，设置页复用 `checkServerHealth`。只判断服务是否在线，Key 状态交 #10。
- 文件：Web 的 `rspack.config.ts`、`SettingsDialog.tsx`、中英文文案和健康状态测试。
- [ ] GIVEN Web 已打开，WHEN 启停 server 并重新检查，THEN 状态依次显示检查中、已连接或未连接，检查不发模型请求。

### C2 · [#15](https://github.com/chasey-labs/tiny-agent/issues/15) 没有 Key 也能启动，配置后下一次请求生效

依赖：无。预算：8 文件 / 1,100 行。

- 范围：在现有配置读取外组合用户配置、环境变量和未配置三种来源。默认 `~/.config/tiny-agent/config.json`，尊重 `XDG_CONFIG_HOME`，用户文件权限 `0600`。支持 `GET /api/settings` 和 `PUT /api/settings` 保存、清除。限定本机服务和写请求来源，供后续本机工具复用。
- 文件：`apps/server/src` 下的 `main.ts`、`app.ts`、配置合成、设置路由及对应测试。保留已有端口校验，缺 Key 不能阻止打开设置页。
- [ ] GIVEN 全新目录且没有 Key，WHEN 启动并保存设置，THEN 健康检查可用，聊天从未配置变成可用，无需重启；GET 只给状态和掩码。清除用户值后回退环境变量，坏文件提示并回退，不打印原值。

### C3 · [#28](https://github.com/chasey-labs/tiny-agent/issues/28) Web 能区分任务结束和页面失去连接

依赖：A3、B1。预算：8 文件 / 1,000 行。

- 范围：给 Web 加离线测试入口。复用 SSE 解码，校验 `AgentEvent`。用同一种界面数据表示实时事件和查询结果。订阅快照只用于替换本轮展示，不是新的模型消息。
- 文件：Web 的 `package.json`、根锁文件、共享类型、`services/api` 的事件解码、`services/chat` 的状态转换和两组测试。先用离线样本，不切换发送路径。
- [ ] GIVEN 同一组事件被任意切分，WHEN 解码含中文的正文、思考、工具和用量，THEN `done` 或已保存的 `completed` 表示成功，核心的 `error` 表示失败或中断。未收到终态就断开 SSE 只表示失联，不能判定任务已结束。
- [ ] 重新订阅时，已显示的半句被快照替换，再追加后续文字。重复打开同一轮不会重复显示文字或工具卡。

### C4 · [#29](https://github.com/chasey-labs/tiny-agent/issues/29) 旧对话仍可查看，新对话不拼接旧历史

依赖：C3。预算：9 文件 / 1,300 行。

- 范围：明确区分浏览器旧记录与核心会话。旧记录可查看、导出，不自动上传或改写；新会话仅开放已支持的操作。分支编辑、续写、附件和语音不能借旧路径直连上游，不做数据迁移。
- 文件：Web 的 `services/chat/{types,store,db}.ts`、`ChatInput.tsx`、`UserMessage.tsx`、`AssistantMessage.tsx`、中英文文案和旧会话测试。
- [ ] GIVEN 浏览器里有旧分支、附件及草稿，WHEN 打开旧记录并新建 Agent 会话，THEN 旧内容仍在，新问题不夹带旧记录。暂不支持的操作有明确提示，不静默丢弃用户输入。

### C5 · [#30](https://github.com/chasey-labs/tiny-agent/issues/30) Web 服务托管 Run，最后一个页面离开也能完成

依赖：B5、C2、C3。预算：8 文件 / 1,600 行。

- 范围：在 `apps/server` 实现活跃任务表、订阅和会话路由，在测试应用中验收，#9 再切换正式入口。只保存本服务正在执行的 Run，用 `sessionId + turnId` 定位。服务端主动消费核心事件，不能由 HTTP 响应的 `pull()` 驱动。结束后移除任务和订阅。
- 文件：server 的 Run 管理、会话路由、SSE 订阅、对应测试和 `packages/shared/src/index.ts`。不引入额外守护进程，不为每个会话启动进程。
- `POST /api/chat` 保存 `turn/start` 后接收任务，响应只是一份 SSE 订阅。`GET /api/sessions/:id` 查询记录和状态；`GET /api/chat/events` 和 `POST /api/chat/stop` 分别从查询参数和请求体读取两个编号。其他进程持锁时只读，不接管。
- [ ] GIVEN S1/T1 正在抓取，WHEN 最后一个页面断开或停止读流，THEN 只清理该订阅，模型请求 2 次、抓取 1 次、完成记录 1 条。另有读者时，慢订阅缓冲满就断开该订阅，不阻塞或无限缓存。
- [ ] 查询后再订阅，首帧快照和后续事件连续、不重复。若本轮恰好已结束，直接返回已保存的终态并关闭流，不重跑。
- [ ] 只有明确停止请求能触发本轮取消。重复停止或 T2 开始后才收到停止 T1 的请求，都不影响 T2 或其他会话。

### C6 · [#9](https://github.com/chasey-labs/tiny-agent/issues/9) 切换新会话，刷新看进度，点停止才取消

依赖：C1、C4、C5。预算：10 文件 / 2,600 行。

- 范围：启用服务端托管 Run 的路由，同步切换 Web store。移除旧聊天直连、`messages` 拼装和发送前的本地 Key 检查，不维护两套 POST 协议。替换 #17 中「客户端断开就取消模型」的预期，保留模型流异常时释放上游资源的测试。
- 不做：工具卡展示单独验收，不等 #19 或 #20。设置页交 #10。附件、语音、标题生成和旧历史迁移不在本票内。
- 文件预算：server 的 `app.ts`、`chat.ts` 和路由测试 3；Web 的 `store.ts`、`reply.ts`、`client.ts`、`parseEvent.ts`、`types.ts`、输入区与 store 测试 7。保留仍有其他消费者的通用类型和解码器。
- [ ] GIVEN 用户提交问题，WHEN 抓取中刷新或重新打开会话，THEN 提问只发 `sessionId`、`turnId`、`input`、`options`。重连只用 GET：先查状态，本服务仍在运行才重新订阅，已结束直接展示结果。
- [ ] 页面离开只关订阅。点停止单独发 `POST /api/chat/stop`，确认受理才显示「正在停止」，最终以结束记录为准。未收到回执先查状态，不把断开连接当成停止成功。
- [ ] 网络重试沿用原号，`409 duplicate_turn` 查询原轮；`409 busy` 保留草稿。主动新问才换号。清空本地消息缓存后仍能按会话号打开。
- [ ] 未在浏览器填写 Key、服务端已配置时，可以发问并看到思考、正文和用量；服务不可达或鉴权失败有明确提示，不能把半截文字标为完整回答。
- TS 练习：区分订阅状态和任务状态，处理异步请求的迟到响应。

### C7 · [#31](https://github.com/chasey-labs/tiny-agent/issues/31) 同一次抓取在执行中和刷新后都是同一张卡

依赖：C6。预算：8 文件 / 1,000 行。

- 范围：用轮次号、步骤号和调用号关联实时事件与历史。先做通用工具状态和网页摘要，搜索和命令的具体内容留给 #19 和 #20。
- 文件：Web 的 `services/chat/{types,view,view.test}.ts`、`ReplyArea.tsx`、配套样式和声明、中英文文案。
- [ ] GIVEN 同一步有两次抓取，WHEN 一次失败、一次成功并刷新，THEN 卡片不串、不重复，状态与正文一致。未开始与结果未知显示不同文字；结果未知提示先核对，不提供盲目重跑。

### C8 · [#10](https://github.com/chasey-labs/tiny-agent/issues/10) 设置页保存和清除本机 Key

依赖：C2、C6。预算：9 文件 / 1,100 行。

- 范围：改用本机设置接口，不再从浏览器存储读取或写入聊天 Key。输入框留空表示不修改，清除是单独操作。提交新值只走设置接口，不进聊天请求。
- 文件：`components/settings` 的表单、输入框与弹窗，`services/settings.ts`、设置 API、文案和测试。不改模型适配器。
- [ ] GIVEN 用户首次配置，WHEN 保存、刷新、清除或服务离线，THEN 分别热生效、只见掩码、显示实际回退状态、表单不可提交并解释原因。已有浏览器 Key 不自动上传。

### C9 · [#11](https://github.com/chasey-labs/tiny-agent/issues/11) 让用户知道该改配置、稍后再试还是检查会话

依赖：C6。预算：9 文件 / 1,200 行。

- 范围：统一流开始前的 HTTP 错误和流内 `error` 的原因码，Web 使用同一套提示。保持工具执行失败与整轮失败的区别。
- 文件：`packages/shared/src/index.ts`、server 的错误映射和路由、Web 的 `services/api/errors.ts`、中英文文案和两端测试。
- [ ] GIVEN 无效 Key、余额不足、限流、超时、模型断流、页面失联、写盘失败和日志损坏，WHEN 在相应阶段注入错误，THEN 提示可区分。模型断流不发 `done`，页面失联只提示重新确认状态。工具失败仍能让模型解释；会话不可信时禁止继续。

## D · 如何证明 CLI 和 Web 没有各写一个 Agent？

### D1 · [#32](https://github.com/chasey-labs/tiny-agent/issues/32) 命令行不启动 HTTP，也能提问、停止和打开同一会话

依赖：B5、C2。预算：6 文件 / 900 行。

- 范围：命令行入口直接消费核心事件，复用配置和会话目录。进度到 stderr，最终答案到 stdout；退出码区分成功、失败和中断。
- 文件：`apps/server` 的命令行入口、配置读取、启动脚本和子进程测试；按需调整核心包导出。不做安装包或常驻服务。
- [ ] GIVEN 没启动 Web 服务，WHEN 命令行运行网页案例并在另一次运行中按 Ctrl+C，THEN 前者的 stdout 只有最终答案，后者收尾后非零退出。再按会话号打开，可读回两轮状态。

### D2 · [#33](https://github.com/chasey-labs/tiny-agent/issues/33) 本地安装包能分别启动网页和单次命令

依赖：C6、C8、D1。预算：8 文件 / 1,200 行。

- 范围：一个 CLI 分发入口，按模式启动本机静态页面与 API，或只运行无界面命令。构建产物随包分发，不提交打包目录，不发布到包仓库。
- 文件：分发包清单、入口、静态资源路由、打包脚本、根锁文件、安装测试和 README。
- [ ] GIVEN 在仓库外的空目录安装本地打包产物，WHEN 分别启动两种模式，THEN 网页资源、刷新、API 均可用；命令模式不监听端口。两者都不依赖仓库里的 `.env`。

### D3 · [#12](https://github.com/chasey-labs/tiny-agent/issues/12) 一条离线冒烟命令对比核心、Web 和 CLI

依赖：C7、C9、D2。预算：5 文件 / 800 行。

- 范围：`pnpm smoke` 先检查服务健康，再用假上游和临时会话对比核心事件、HTTP 解码结果与 CLI 渲染前的事件。不读真实 Key，不依赖已取消的 #6、#7，也不等搜索或 Bash。
- 文件：根 `package.json`、冒烟脚本、假上游、测试和 README。
- [ ] GIVEN 网页案例，WHEN 三个入口分别运行，THEN 每次都是两次模型请求、一次抓取、一次 `done`，事件内容和顺序一致。模拟鉴权失败、服务不可达或中断，脚本指出失败环节且退出非零。
- [ ] CLI 完成后在 Web 打开同一会话，不重新抓取；两端同时提交时只有一个写入者。
- [ ] 对照两次抓取：关掉浏览器后结果仍可查询；明确停止后不再请求模型。两轮各只有一条结束记录。
- TS 练习：异步脚本、分阶段汇总结果、退出码。

## E · 最小核心通过后，怎样增加工具而不扩大循环？

### E1 · [#19](https://github.com/chasey-labs/tiny-agent/issues/19) 增加搜索，模型读摘要，用户看结果列表

依赖：C7。预算：10 文件 / 1,600 行。

- 范围：第二个工具出现时才抽出共用的声明、校验和执行注册表，拒绝重名。接入 `POST /v1/tools/search`，校验 query 长度 1–128、count 1–50。模型用 `summary`，界面用 `snippet`。
- 文件：核心的内置工具注册、`web-fetch.ts`、搜索实现和测试，Web 的结果列表、视图转换、文案和测试。复用工具事件，不增加第二套循环。
- [ ] GIVEN 正常、空结果和限流三种响应，WHEN 模型搜索，THEN 列表和模型输入各取所需，失败以工具结果回传，不改循环终止条件。真机验收「最近 DeepSeek 有什么新闻？」。

### E2 · [#34](https://github.com/chasey-labs/tiny-agent/issues/34) 停止本机命令时，连同它的进程组一起收尾

依赖：B5。预算：4 文件 / 1,000 行。

- 范围：先在临时目录直接测命令执行器，不向模型开放。默认超时 30 秒，可配置；持续排空输出，按字节限制，建议 50 KB 保留头尾。结果含 stdout、stderr、退出码、耗时和截断标记。
- 文件：核心 `src/tools` 下的命令执行器、输出处理、执行器测试及子进程样本。不注册工具、不接 Web。
- [ ] GIVEN 正常命令、非零退出、超长输出和带子进程的命令，WHEN 正常结束、超时、启动与取消同时发生，THEN 不阻塞、不漏掉同组子进程，等退出后再返回；取消不变成可继续的工具失败。

### E3 · [#20](https://github.com/chasey-labs/tiny-agent/issues/20) 在已授权的本机 Agent 中启用 Bash

依赖：C8、E1、E2。预算：9 文件 / 1,300 行。

- 范围：用已验证的命令执行器注册 Bash，串行执行。事件和终端样式卡显示工作目录、命令、结果与退出状态。README 和设置页写明本机权限、自动执行、不是沙箱。v1 不增加逐步审批。
- 文件：核心的工具注册、Bash 结果转换和集成测试，Web 的工具卡、设置页、中英文文案、展示测试和 README。进程控制由前置票负责。
- [ ] GIVEN 已授权本机使用并启用 Bash，WHEN 询问「当前目录有什么文件？」，THEN 命令在启动目录运行一次，输出交回模型。未授权的入口不开放执行。
- [ ] 超时、输出截断、stderr 和非零退出码都能传给模型。主动停止终止当前命令，不进入下一步。
- [ ] WHEN 命令已改文件、结果未保存就强杀进程，THEN 重启后明确提示「结果未知，先核对文件」，不重复执行。用临时文件计数验收，不操作用户项目。
- TS 练习：区分执行结果和取消信号、结构化事件与界面展示。

**本轮不建票：**第三方插件发现、覆盖与卸载，逐次审批，自动续跑，模型直接编辑会话日志，附件和语音恢复。等出现独立需求再决定，不给最小循环预留空接口。
