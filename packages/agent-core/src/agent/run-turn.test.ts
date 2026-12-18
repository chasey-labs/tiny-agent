// run-turn.test.ts - #24 验收：每次 Run 独立执行和取消
// 时序确定性策略（不用 sleep 碰运气）：
//   · 门控（gate）：模型流/工具执行被 promise 卡住——loop 阻塞期间 cancel 无竞争
//   · 自杀式取消：工具 execute 返回前自己调 cancel()——精确落在「批后/步间」
//   · abort 感知的假模型/假工具：模拟真实适配层——信号中止则静默收场/拒绝
import { describe, expect, it } from 'vitest'
import type { AgentEvent } from '@tiny-agent/shared'
import type { ContentBlock, ModelEvent, ModelInput } from '@tiny-agent/provider/types'
import { runTurn, type TurnHandle } from './run-turn.js'
import type { LoopTool, ToolCall, ToolResult } from './loop.js'

const finishWith = (stopReason: string, content: ContentBlock[]): ModelEvent => ({
  type: 'finish',
  stopReason,
  message: { role: 'assistant', content },
})
const toolUse = (id: string, name = 'web_fetch'): ContentBlock => ({
  type: 'tool_use',
  id,
  name,
  input: { url: 'https://example.com' },
})
const REQUEST = {
  model: 'test-model',
  messages: [{ role: 'user', content: '帮我看看 example.com' }],
}

/** 门：测试手动放行的 promise */
function gate() {
  let open!: () => void
  const promise = new Promise<void>((resolve) => {
    open = resolve
  })
  return { promise, open }
}

/** abort 感知的模型流：逐事件 microtask 流出；信号中止则静默收场（真实适配层形态）；可选卡在某事件后 */
function abortAwareStream(events: ModelEvent[], signal?: AbortSignal, holdAfter?: { index: number; gate: Promise<void> }) {
  return (async function* (): AsyncGenerator<ModelEvent, void, void> {
    for (const [i, event] of events.entries()) {
      if (signal?.aborted) {return}
      yield event
      if (holdAfter && i === holdAfter.index) {
        await holdAfter.gate
        if (signal?.aborted) {return}
      }
    }
  })()
}

/** 脚本化模型：记录请求，支持 per-step 定制流 */
function modelScript(steps: ((signal?: AbortSignal) => AsyncGenerator<ModelEvent, void, void>)[]) {
  const requests: unknown[] = []
  const signals: (AbortSignal | undefined)[] = []
  const callModel = (input: ModelInput, signal?: AbortSignal): AsyncGenerator<ModelEvent, void, void> => {
    requests.push(input)
    signals.push(signal)
    const step = steps[requests.length - 1]
    if (!step) {throw new Error(`模型被请求第 ${requests.length} 次，超出脚本`)}
    return step(signal)
  }
  return { callModel, requests, signals }
}

const instantStream = (events: ModelEvent[]) => (signal?: AbortSignal) => abortAwareStream(events, signal)

/** 假工具：execute 可定制，记录调用与收到的 signal */
function fakeTool(execute: (call: ToolCall, signal?: AbortSignal) => Promise<ToolResult>): LoopTool & { calls: ToolCall[] } {
  const calls: ToolCall[] = []
  return {
    name: 'web_fetch',
    schema: { name: 'web_fetch', input_schema: {} },
    validate: () => null,
    calls,
    execute: async (call, signal) => {
      calls.push(call)
      return execute(call, signal)
    },
  }
}
const okExecute = async (): Promise<ToolResult> => ({ content: '网页正文' })

async function collectEvents(handle: TurnHandle): Promise<AgentEvent[]> {
  const out: AgentEvent[] = []
  for await (const e of handle.events) {out.push(e)}
  return out
}

const endRecords = (handle: TurnHandle) => handle.log.events.filter((e) => e.type === 'turn/end')
const toolResults = (handle: TurnHandle) => handle.log.events.filter((e) => e.type === 'tool/result')

describe('runTurn 四个停点', () => {
  it('停点【模型生成中】：流中止退出，后续调用 0 次，只记一次 interrupted，不发 done', async () => {
    const hold = gate()
    const { callModel, requests } = modelScript([
      (signal) =>
        abortAwareStream(
          [{ type: 'text_delta', text: '半' }, finishWith('end_turn', [{ type: 'text', text: '完整答案' }])],
          signal,
          { index: 0, gate: hold.promise } // 流出半个字后卡住——流中途
        ),
    ])
    const handle = runTurn({ request: REQUEST, callModel, tools: [] })
    const seen: AgentEvent[] = []
    const consuming = (async () => {
      for await (const e of handle.events) {
        seen.push(e)
        if (e.type === 'text') {
          handle.cancel() // 模型生成中取消
          hold.open()
        }
      }
    })()
    const outcome = await handle.outcome
    await consuming

    expect(outcome).toMatchObject({ status: 'interrupted', kind: 'cancelled' })
    expect(requests.length).toBe(1) // 后续调用 0 次
    expect(seen.some((e) => e.type === 'done')).toBe(false)
    expect(seen.filter((e) => e.type === 'error' && e.kind === 'cancelled').length).toBe(1)
    // 恰好一次 interrupted 落账；完整答案已在流里但中断胜出——不记 completed
    expect(endRecords(handle).length).toBe(1)
    expect(endRecords(handle)[0]).toMatchObject({ status: 'interrupted', error: { kind: 'cancelled' } })
  })

  it('停点【工具运行中】：在飞执行被取消退出，缺口配平 unknown，不盲目重跑', async () => {
    const hold = gate()
    const { callModel } = modelScript([
      instantStream([finishWith('tool_use', [toolUse('C1')])]),
      instantStream([finishWith('end_turn', [{ type: 'text', text: '不该出现' }])]),
    ])
    // execute 卡在门上；abort 则拒绝（真实工具的取消感知形态）
    const tool = fakeTool(
      (_call, signal) =>
        new Promise<ToolResult>((_resolve, reject) => {
          void hold.promise.then(() => reject(new Error('unreachable: 门不该被开')))
          signal?.addEventListener('abort', () => reject(new Error('aborted')))
        })
    )
    const handle = runTurn({ request: REQUEST, callModel, tools: [tool] })
    const consuming = (async () => {
      for await (const e of handle.events) {
        if (e.type === 'tool_started') {handle.cancel()} // 工具运行中取消
      }
    })()
    const outcome = await handle.outcome
    await consuming

    expect(outcome).toMatchObject({ status: 'interrupted', kind: 'cancelled' })
    // 配平：有 start 无 result 的在飞调用 → unknown，标错，禁止盲目重跑的自描述文本
    const results = toolResults(handle)
    expect(results.length).toBe(1)
    expect(results[0]).toMatchObject({ type: 'tool/result', callId: 'C1', isError: true, state: 'unknown' })
    if (results[0]?.type === 'tool/result') {
      expect(results[0].content).toContain('结局不明')
    }
    expect(endRecords(handle).length).toBe(1)
  })

  it('停点【两次工具之间】：第二项永不启动，配平 not_started；已完成项如实保留', async () => {
    const { callModel } = modelScript([
      instantStream([finishWith('tool_use', [toolUse('C1'), toolUse('C2')])]),
    ])
    let handle!: TurnHandle
    const first = fakeTool(async () => {
      const result = { content: '第一项正文' }
      handle.cancel() // 第一项完成后、返回前取消——精确落在批中两项之间
      return result
    })
    const second = fakeTool(okExecute)
    const tools = [first, second]
    handle = runTurn({ request: REQUEST, callModel, tools })
    await handle.outcome

    expect(first.calls.length).toBe(1)
    expect(second.calls.length).toBe(0) // 第二项永不启动：后续副作用 0 次
    const results = toolResults(handle)
    expect(results.length).toBe(2)
    // 第一项：取消前真实完成——如实保留正常结果（取消不抹掉已经发生的事实）
    expect(results.find((r) => r.type === 'tool/result' && r.callId === 'C1')).toMatchObject({
      isError: false,
      content: '第一项正文',
    })
    // 第二项：连 start 都没有 → not_started
    expect(results.find((r) => r.type === 'tool/result' && r.callId === 'C2')).toMatchObject({
      isError: true,
      state: 'not_started',
    })
  })

  it('停点【准备追问模型】：步间取消则第二请求 0 次；工具结果如实保留', async () => {
    const { callModel, requests } = modelScript([
      instantStream([finishWith('tool_use', [toolUse('C1')])]),
      instantStream([finishWith('end_turn', [{ type: 'text', text: '不该出现' }])]),
    ])
    let handle!: TurnHandle
    // 唯一工具完成工作后自杀式取消——批后、第二步前的精确窗口
    const tool = fakeTool(async () => {
      const result = { content: '网页正文' }
      handle.cancel()
      return result
    })
    handle = runTurn({ request: REQUEST, callModel, tools: [tool] })
    await handle.outcome

    expect(requests.length).toBe(1) // 第二步从未请求模型
    const results = toolResults(handle)
    expect(results.length).toBe(1)
    expect(results[0]).toMatchObject({ isError: false, content: '网页正文' }) // 完成的事实不抹掉
  })
})

describe('runTurn 取消的边界与配平规则', () => {
  it('取消发生在任何消费之前也不漏：先 cancel 再订阅，记录完整收官', async () => {
    const hold = gate()
    const { callModel, requests } = modelScript([
      (signal) => abortAwareStream([finishWith('end_turn', [{ type: 'text', text: 'x' }])], signal, { index: -1, gate: hold.promise }),
    ])
    const handle = runTurn({ request: REQUEST, callModel, tools: [] })
    handle.cancel() // 注册任何回调/订阅之前
    const events = await collectEvents(handle) // 事后订阅：缓冲回放不丢
    hold.open()

    expect(events.some((e) => e.type === 'error' && e.kind === 'cancelled')).toBe(true)
    expect(endRecords(handle).length).toBe(1)
    expect(endRecords(handle)[0]).toMatchObject({ status: 'interrupted' })
    // 时序真相（探针实证）：async generator 首次推进是同步的——runTurn() 返回前
    // 第一步请求已发出，「取消先于启动」结构上不存在（句柄还没有，轮已启动）。
    // 真正的保证是取消不被漏接：第一步在飞但收尾正确，后续调用 0 次
    expect(requests.length).toBe(1)
  })

  it('取消后同一会话可接受新问题：配平让下一轮上下文组装不死于腐败', async () => {
    const hold = gate()
    const { callModel } = modelScript([
      instantStream([finishWith('tool_use', [toolUse('C1')])]),
    ])
    // 在飞取消：execute 卡住 + abort 拒绝——日志留下 unknown 配平缺口
    const blockingTool = fakeTool(
      (_call, signal) =>
        new Promise<ToolResult>((_resolve, reject) => {
          void hold.promise.then(() => reject(new Error('unreachable')))
          signal?.addEventListener('abort', () => reject(new Error('aborted')))
        })
    )
    const first = runTurn({ request: REQUEST, callModel, tools: [blockingTool] })
    const consuming = (async () => {
      for await (const e of first.events) {
        if (e.type === 'tool_started') {first.cancel()}
      }
    })()
    await first.outcome
    await consuming
    // 前提确认：第一轮确实留下了 unknown 配平结果
    expect(toolResults(first)[0]).toMatchObject({ state: 'unknown' })

    // 第二轮：同一日志——配平结果让组装器配对闭合，不死于腐败
    const answer2 = modelScript([instantStream([finishWith('end_turn', [{ type: 'text', text: '第二个答案' }])])])
    const second = runTurn({
      request: { ...REQUEST, messages: [...REQUEST.messages, { role: 'user', content: '换个问题' }] },
      callModel: answer2.callModel,
      tools: [blockingTool],
      log: first.log,
    })
    const outcome2 = await second.outcome

    expect(outcome2).toMatchObject({ status: 'completed', answer: '第二个答案' })
    // 第二轮的模型输入包含配平结果文本（配对闭合的证据：模型知道结局不明）
    const wire = JSON.stringify(answer2.requests[0])
    expect(wire).toContain('结局不明')
  })

  it('构造时已中止的外部信号：步顶停点在首次推进即收口，模型请求真的 0 次', async () => {
    const { callModel, requests } = modelScript([
      instantStream([finishWith('end_turn', [{ type: 'text', text: '不该请求' }])]),
    ])
    const external = new AbortController()
    external.abort() // 构造前就中止（如客户端已断连的迟到请求）
    const handle = runTurn({ request: REQUEST, callModel, tools: [], signal: external.signal })
    const outcome = await handle.outcome

    expect(requests.length).toBe(0) // 0 请求的唯一可达路径
    expect(outcome).toMatchObject({ status: 'interrupted', kind: 'cancelled' })
  })

  it('两个会话同时执行：停止其中一个不影响另一个', async () => {
    const holdA = gate()
    const scriptA = modelScript([
      (signal) => abortAwareStream([finishWith('end_turn', [{ type: 'text', text: 'A 答案' }])], signal, { index: -1, gate: holdA.promise }),
    ])
    const scriptB = modelScript([instantStream([finishWith('end_turn', [{ type: 'text', text: 'B 答案' }])])])
    const a = runTurn({ request: REQUEST, callModel: scriptA.callModel, tools: [] })
    const b = runTurn({ request: REQUEST, callModel: scriptB.callModel, tools: [] })

    a.cancel()
    holdA.open()
    const [outcomeA, outcomeB] = await Promise.all([a.outcome, b.outcome])

    expect(outcomeA).toMatchObject({ status: 'interrupted' })
    expect(outcomeB).toMatchObject({ status: 'completed', answer: 'B 答案' })
  })

  it('入口不展示任何事件：无人消费也跑完网页案例并保存答案（eager）', async () => {
    const { callModel } = modelScript([instantStream([finishWith('end_turn', [{ type: 'text', text: '存下的答案' }])])])
    const handle = runTurn({ request: REQUEST, callModel, tools: [] })
    // 不迭代 events、不注册任何回调——只等 outcome
    const outcome = await handle.outcome

    expect(outcome).toMatchObject({ status: 'completed', answer: '存下的答案' })
    expect(endRecords(handle)[0]).toMatchObject({ status: 'completed', answer: '存下的答案' })
  })
})

describe('runTurn 内存快照与竞速规则', () => {
  it('快照：等工具退出期间定位原步骤和调用号；stopRequestedAt 首记不覆盖', async () => {
    const hold = gate()
    const { callModel } = modelScript([instantStream([finishWith('tool_use', [toolUse('C1')])])])
    const tool = fakeTool(async (_call, signal) => {
      await hold.promise
      if (signal?.aborted) {throw new Error('aborted')}
      return { content: 'x' }
    })
    const handle = runTurn({ request: REQUEST, callModel, tools: [tool] })
    // 等快照进入 executing_tool（事件驱动，不 sleep）
    for await (const e of handle.events) {
      if (e.type !== 'tool_started') {continue}
      const snap = handle.snapshot()
      expect(snap.phase).toBe('executing_tool')
      expect(snap.stepId).toBe(1)
      expect(snap.callId).toBe('C1')
      expect(snap.stopRequestedAt).toBeUndefined()

      handle.cancel()
      const firstStop = handle.snapshot().stopRequestedAt
      expect(typeof firstStop).toBe('string')
      handle.cancel() // 重复停止不重置计时
      expect(handle.snapshot().stopRequestedAt).toBe(firstStop)
      hold.open()
      break
    }
    await handle.outcome
    expect(handle.snapshot().phase).toBe('settled')
  })

  it('竞速：取消后模型流仍跑完 end_turn——中断胜出，不记 completed', async () => {
    // 假流【不】感知 abort（模拟取消与完成的竞速：上游结果晚于取消到达）
    const hold = gate()
    const stubborn = modelScript([
      () =>
        (async function* (): AsyncGenerator<ModelEvent, void, void> {
          yield { type: 'text_delta', text: '半' }
          await hold.promise
          yield finishWith('end_turn', [{ type: 'text', text: '迟到的完整答案' }])
        })(),
    ])
    const handle = runTurn({ request: REQUEST, callModel: stubborn.callModel, tools: [] })
    for await (const e of handle.events) {
      if (e.type === 'text') {
        handle.cancel() // 取消在先
        hold.open() // 完整答案后到
      }
    }
    const outcome = await handle.outcome

    expect(outcome.status).toBe('interrupted') // 中断胜出
    expect(endRecords(handle)[0]).toMatchObject({ status: 'interrupted' })
  })

  it('竞速反向：done 落定后再取消——裁决不改，仍是 completed', async () => {
    const { callModel } = modelScript([instantStream([finishWith('end_turn', [{ type: 'text', text: '已定局的答案' }])])])
    const handle = runTurn({ request: REQUEST, callModel, tools: [] })
    const outcome = await handle.outcome // 等终局落定
    handle.cancel() // 事后取消

    expect(outcome).toMatchObject({ status: 'completed' })
    expect(endRecords(handle)[0]).toMatchObject({ status: 'completed' })
  })

  it('信号确实穿到模型与工具：取消通道不是闭包巧合', async () => {
    const hold = gate()
    const { callModel, signals } = modelScript([
      (signal) => abortAwareStream([finishWith('end_turn', [{ type: 'text', text: 'x' }])], signal, { index: -1, gate: hold.promise }),
    ])
    const handle = runTurn({ request: REQUEST, callModel, tools: [] })
    handle.cancel()
    hold.open()
    await handle.outcome

    expect(signals.length).toBe(1)
    expect(signals[0]?.aborted).toBe(true) // 模型收到的就是本轮信号
  })
})
