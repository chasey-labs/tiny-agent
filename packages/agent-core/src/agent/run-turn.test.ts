// run-turn.test.ts - #24 验收：每次 Run 独立执行和取消
// 时序确定性策略（不用 sleep 碰运气）：
//   · 门控（gate）：模型流/工具执行被 promise 卡住——loop 阻塞期间 cancel 无竞争
//   · 自杀式取消：工具 execute 返回前自己调 cancel()——精确落在「批后/步间」
//   · abort 感知的假模型/假工具：模拟真实适配层——信号中止则静默收场/拒绝
import { describe, expect, it } from 'vitest'
import type { AgentEvent } from '@tiny-agent/shared'
import type { ContentBlock, ModelEvent, ModelInput } from '@tiny-agent/provider/types'
import { runTurn, type TurnHandle } from './run-turn.js'
import { createControllableLog, until } from '../session/controllable.js'
import { createMemoryLog } from '../session/memory.js'
import { runLoop, type LoopTool, type ToolCall, type ToolResult } from './loop.js'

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
    // 时序真相（#26 修正版）：loop 的首个 await 是首次 sync 而非模型请求——
    // 闸后取消复查让「取消先于首次 sync 完成」收口为 0 次模型请求：
    // 等待同步结果、接收事实保留、按取消路径记 interrupted、不再调用模型。
    // （#24 时期的「第一步请求已同步发出」在 #25 引入门控后就已不是事实，
    //  只是当时闸后缺一道复查，行为残留为仍进一次 callModel——#26 实测确认的漏洞）
    expect(requests.length).toBe(0)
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

    expect(second.sessionId).toBe(first.sessionId)
    expect(second.turnId).not.toBe(first.turnId)
    expect(outcome2).toMatchObject({ status: 'completed', answer: '第二个答案' })
    // 第二轮的模型输入包含配平结果文本（配对闭合的证据：模型知道结局不明）
    const wire = JSON.stringify(answer2.requests[0])
    expect(wire).toContain('结局不明')
  })

  it('同一内存日志显式切换会话不串历史，混合后必须明确选择会话', async () => {
    const model = modelScript([
      instantStream([finishWith('end_turn', [{ type: 'text', text: '旧会话的回答' }])]),
      instantStream([finishWith('end_turn', [{ type: 'text', text: '另一个回答' }])]),
    ])
    const log = createMemoryLog()
    expect(log.sessionId).toBeUndefined()
    const deps = { request: REQUEST, callModel: model.callModel, tools: [], log }
    const first = runTurn(deps)
    expect((await first.outcome).status).toBe('completed')
    expect(log.sessionId).toBe(first.sessionId)
    const second = runTurn({
      ...deps,
      request: { ...REQUEST, messages: [{ role: 'user', content: '另一个问题' }] },
      sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', turnId: first.turnId,
    })
    expect((await second.outcome).status).toBe('completed')
    expect(model.requests[1]).toMatchObject({ messages: [{ role: 'user', content: '另一个问题' }] })
    expect(log.sessionId).toBeUndefined()

    const before = log.lastSeq
    expect(() => runTurn(deps)).toThrow(/sessionId/)
    const loop = runLoop(deps)
    expect(await loop.next()).toMatchObject({ value: { type: 'error', kind: 'invalid' } })
    expect((await loop.next()).done).toBe(true)
    expect(log.lastSeq).toBe(before)
    expect(model.requests).toHaveLength(2)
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
    const { callModel, requests, signals } = modelScript([
      (signal) => abortAwareStream([finishWith('end_turn', [{ type: 'text', text: 'x' }])], signal, { index: -1, gate: hold.promise }),
    ])
    const handle = runTurn({ request: REQUEST, callModel, tools: [] })
    // 取消落在模型在飞时（requests 变 1 是请求已发出的同步证据）——
    // 闸后复查之后取消才会落到在飞请求上，这正是本条要验的穿透路径
    await until(() => requests.length === 1)
    handle.cancel()
    hold.open()
    await handle.outcome

    expect(signals.length).toBe(1)
    expect(signals[0]?.aborted).toBe(true) // 模型收到的就是本轮信号
  })
})

// ── #26 验收：接收确证与终局投影 ────────────────────────────────
// accepted 是持久化事实（首次 sync 成功 ⟺ turn/start 落盘），不是注册表事实；
// outcome 只投影本轮且 seq ≤ durableSeq 的终态——两个已实测串味案例在此钉死


describe('runTurn 补缺配对正确性（#27 验收①：跨步同号/步数上限）', () => {
  it('max_tokens 带未执行的调用：先记 not_started 再失败收官，工具零调用', async () => {
    const tool = fakeTool(okExecute)
    const { callModel } = modelScript([instantStream([finishWith('max_tokens', [toolUse('C1')])])])
    const turn = runTurn({ request: REQUEST, callModel, tools: [tool] })
    expect(await turn.outcome).toMatchObject({ status: 'failed', kind: 'invalid' })
    expect(tool.calls).toHaveLength(0)
    expect(turn.log.events.slice(-2)).toMatchObject([
      {
        type: 'tool/result', stepId: 1, callId: 'C1', isError: true, state: 'not_started',
        content: expect.stringContaining('本轮失败终结'),
      },
      { type: 'turn/end', status: 'failed', error: { kind: 'invalid' } },
    ])
  })

  it('跨步骤复用同一 callId：步 2 的缺口不被步 1 的结果顶账（配平按四级配对）', async () => {
    // 步 1 的 C1 正常执行出结果；步 2 的 C1 已声明（assistant/message 落账）
    // 但工具执行前取消——若配平按整个轮次的 callId 匹配，步 1 的结果会替步 2 顶账，
    // 缺口留在日志里：下一轮 buildContext 配对腐败，会话永久拒绝请求
    const tool = fakeTool(okExecute)
    let handle!: TurnHandle
    const { callModel } = modelScript([
      // 步 1：调 C1——正常完成
      instantStream([finishWith('tool_use', [toolUse('C1')])]),
      // 步 2：又调 C1（跨步复用同号）。finish 产出前先取消——
      // 落点精确：assistant/message 落账后、「工具执行前」停点收口
      () =>
        (async function* (): AsyncGenerator<ModelEvent, void, void> {
          handle.cancel()
          yield finishWith('tool_use', [toolUse('C1')])
        })(),
    ])
    handle = runTurn({ request: REQUEST, callModel, tools: [tool] })
    const outcome = await handle.outcome

    expect(outcome.status).toBe('interrupted')
    expect(tool.calls.length).toBe(1) // 只有步 1 的 C1 执行过
    const results = toolResults(handle)
    const step2Fill = results.find((r) => r.type === 'tool/result' && r.stepId === 2 && r.callId === 'C1')
    expect(step2Fill).toBeDefined() // 步 2 的 C1 必须有补缺——不被步 1 顶账
    if (step2Fill?.type === 'tool/result') {
      expect(step2Fill.state).toBe('not_started') // 步 2 的 C1 从未执行
    }
    // 步 1 的真实结果不受影响、不重复补缺
    expect(results.filter((r) => r.type === 'tool/result' && r.stepId === 1).length).toBe(1)
    expect(endRecords(handle).length).toBe(1)
  })

  it('步数上限收官也配平：maxSteps 用尽时未执行的调用补 not_started，不留腐败', async () => {
    // 模型每次都要求调工具——两轮请求后触上限。第二批调用从未执行，
    // 不配平则缺口永存：这不是假设场景，step_limit 是正常收官路径
    const tool = fakeTool(okExecute)
    const { callModel } = modelScript([
      instantStream([finishWith('tool_use', [toolUse('C1')])]),
      instantStream([finishWith('tool_use', [toolUse('C2')])]),
    ])
    const handle = runTurn({ request: REQUEST, callModel, tools: [tool], maxSteps: 2 })
    const outcome = await handle.outcome

    expect(outcome).toMatchObject({ status: 'failed', kind: 'step_limit' })
    expect(tool.calls.length).toBe(1) // 只有第一批执行了
    const results = toolResults(handle)
    const c2fill = results.find((r) => r.type === 'tool/result' && r.callId === 'C2')
    expect(c2fill).toBeDefined() // C2 必须有补缺——否则下一轮永久拒绝
    if (c2fill?.type === 'tool/result') {
      expect(c2fill.state).toBe('not_started')
      expect(c2fill.isError).toBe(true)
    }
  })
})

describe('runTurn 接收确证（accepted）', () => {
  it('正常运行：accepted 在首次 sync 成功处解决，早于终局', async () => {
    const { callModel } = modelScript([instantStream([finishWith('end_turn', [{ type: 'text', text: 'x' }])])])
    const handle = runTurn({ request: REQUEST, callModel, tools: [] })
    await handle.accepted // 不拒即接收
    const outcome = await handle.outcome
    expect(outcome).toMatchObject({ status: 'completed' })
  })

  it('首次 sync 失败：accepted 拒绝、模型 0 调用、outcome 是 storage_error——未接收 ⟹ 零副作用', async () => {
    const ctl = createControllableLog()
    ctl.allow(0) // 首次 sync 即挂起
    const { callModel, requests } = modelScript([instantStream([finishWith('end_turn', [{ type: 'text', text: 'x' }])])])
    const handle = runTurn({ request: REQUEST, callModel, tools: [], log: ctl.log })

    await until(() => ctl.syncCount() >= 1) // sync 已在途
    ctl.failAt(0) // 首次同步失败

    await expect(handle.accepted).rejects.toThrow(/未被接收/)
    const outcome = await handle.outcome
    expect(outcome).toMatchObject({ status: 'storage_error', durableSeq: 0 })
    expect(requests.length).toBe(0) // 零副作用：模型从未被调用，同号重验安全
  })

  it('取消发生在首次 sync 在途时：等待同步结果，接收成立、记 interrupted、模型 0 调用', async () => {
    const ctl = createControllableLog()
    ctl.allow(0) // 首次 sync 挂起——取消将落在在途期间
    const { callModel, requests } = modelScript([instantStream([finishWith('end_turn', [{ type: 'text', text: 'x' }])])])
    const handle = runTurn({ request: REQUEST, callModel, tools: [], log: ctl.log })

    await until(() => ctl.syncCount() >= 1) // sync 在途
    handle.cancel() // 取消发生在首次 sync 完成前
    ctl.resume() // 同步放行：等待同步结果而不是强拆

    await handle.accepted // 接收事实保留（turn/start 已落盘）
    const outcome = await handle.outcome
    expect(outcome).toMatchObject({ status: 'interrupted', kind: 'cancelled' })
    expect(requests.length).toBe(0) // 闸后复查收口：不再调用模型
  })
})

describe('runTurn 终局投影纪律', () => {
  it('T2 首刷失败不串回 T1 的答案（issue #26 实测案例一）', async () => {
    const ctl = createControllableLog() // 默认全放行
    const t1Model = modelScript([instantStream([finishWith('end_turn', [{ type: 'text', text: 'T1 的答案' }])])])
    const t1 = runTurn({ request: REQUEST, callModel: t1Model.callModel, tools: [], log: ctl.log })
    await expect(t1.outcome).resolves.toMatchObject({ status: 'completed', answer: 'T1 的答案' })

    // T1 完成后存储坏掉：T2 首刷失败——旧实现会拿整份日志最后的 turn/end（T1 的）冒充 T2 终局
    ctl.failAt(ctl.log.lastSeq)
    const t2Model = modelScript([instantStream([finishWith('end_turn', [{ type: 'text', text: 'T2 的答案' }])])])
    const t2 = runTurn({ request: REQUEST, callModel: t2Model.callModel, tools: [], log: ctl.log })
    const outcome2 = await t2.outcome

    expect(outcome2.status).toBe('storage_error') // 独立终态：不回退上一轮、不伪装 interrupted
    expect(outcome2).not.toMatchObject({ answer: 'T1 的答案' })
    expect(t2Model.requests.length).toBe(0)
    // T1 的终局不受污染：按 turnId 过滤的投影各管各的
    await expect(t1.outcome).resolves.toMatchObject({ status: 'completed' })
  })

  it('turn/end 的 sync 失败则不能报 completed（issue #26 实测案例二）', async () => {
    const ctl = createControllableLog()
    ctl.allow(1) // 模型闸放行；turn/end 闸挂起
    const { callModel } = modelScript([instantStream([finishWith('end_turn', [{ type: 'text', text: '未保存的答案' }])])])
    const handle = runTurn({ request: REQUEST, callModel, tools: [], log: ctl.log })

    await until(() => ctl.syncCount() >= 2) // turn/end 的 sync 已在途
    ctl.failAt(ctl.log.durableSeq) // 终态同步失败：答案写了但没存上

    const outcome = await handle.outcome
    expect(outcome.status).toBe('storage_error') // 不能拿未确认保存的答案报 completed
    expect(outcome).not.toMatchObject({ status: 'completed' })
    if (outcome.status === 'storage_error') {
      // durableSeq 冻结在失败前：turn/start+step/start 已确认，turn/end 没有
      expect(outcome.durableSeq).toBe(2)
    }
  })


  it('跨会话同 turnId：S2 首刷失败不串回 S1 的终局（review-gate V8 回归）', async () => {
    const ctl = createControllableLog()
    const sharedTurnId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const s1Model = modelScript([instantStream([finishWith('end_turn', [{ type: 'text', text: 'S1 的答案' }])])])
    const s1 = runTurn({
      request: REQUEST, callModel: s1Model.callModel, tools: [], log: ctl.log,
      sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', turnId: sharedTurnId,
    })
    await expect(s1.outcome).resolves.toMatchObject({ status: 'completed', answer: 'S1 的答案' })

    // 另一会话复用同一日志、恰好同 turnId：S2 首刷失败——
    // 投影少了 sessionId 过滤就会把 S1 的 completed 当 S2 的终局报出去
    ctl.failAt(ctl.log.lastSeq)
    const s2Model = modelScript([instantStream([finishWith('end_turn', [{ type: 'text', text: 'S2 的答案' }])])])
    const s2 = runTurn({
      request: REQUEST, callModel: s2Model.callModel, tools: [], log: ctl.log,
      sessionId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', turnId: sharedTurnId,
    })
    const outcome2 = await s2.outcome

    expect(outcome2.status).toBe('storage_error')
    expect(outcome2).not.toMatchObject({ answer: 'S1 的答案' })
    expect(s2Model.requests.length).toBe(0)
  })

  it('同轮重验不依赖 outcome：durableSeq 让调用方能判断哪些记录肯定还在', async () => {
    const ctl = createControllableLog()
    const { callModel } = modelScript([instantStream([finishWith('end_turn', [{ type: 'text', text: 'x' }])])])
    const handle = runTurn({ request: REQUEST, callModel, tools: [], log: ctl.log })
    await handle.outcome
    // 正常完成后 durableSeq 追平：全部记录确认持久
    expect(handle.log.durableSeq).toBe(handle.log.lastSeq)
  })
})
