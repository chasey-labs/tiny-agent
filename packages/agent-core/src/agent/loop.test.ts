// loop.test.ts - loop 多步驱动测试：脚本化假模型 + 假工具，不碰 SSE、不碰网络
import { describe, expect, it } from 'vitest'
import type { AgentEvent } from '@tiny-agent/shared'
import { runLoop, type LoopTool, type ToolResult } from './loop.js'
import type { AssistantMessage, ContentBlock, ModelEvent } from '@tiny-agent/provider/types'

async function* eventsOf(list: ModelEvent[]): AsyncGenerator<ModelEvent, void, void> {
  for (const event of list) {yield event}
}

const message = (content: ContentBlock[]): AssistantMessage => ({ role: 'assistant', content })
const finishWith = (stopReason: string, content: ContentBlock[]): ModelEvent => ({
  type: 'finish',
  stopReason,
  message: message(content),
})
const endTurn = (text: string): ModelEvent[] => [finishWith('end_turn', [{ type: 'text', text }])]
const toolUse = (id: string, url: string): ContentBlock => ({
  type: 'tool_use',
  id,
  name: 'web_fetch',
  input: { url },
})

/** 脚本化模型：每次调用取下一步脚本，深拷贝记录请求体（messages 数组跨步可变） */
function modelScript(steps: ModelEvent[][]) {
  const requests: Record<string, unknown>[] = []
  const callModel = (body: Record<string, unknown>): AsyncGenerator<ModelEvent, void, void> => {
    requests.push(JSON.parse(JSON.stringify(body)) as Record<string, unknown>)
    const script = steps[requests.length - 1]
    if (!script) {throw new Error(`模型被请求第 ${requests.length} 次，超出脚本`)}
    return eventsOf(script)
  }
  return { callModel, requests }
}

/** 假工具：validate/execute 可按测试定制 */
function fakeTool(overrides?: {
  validate?: (input: unknown) => string | null
  execute?: (call: { id: string; name: string; input: unknown }) => Promise<ToolResult>
}): LoopTool & { executeCalls: unknown[] } {
  const executeCalls: unknown[] = []
  const base: LoopTool = {
    name: 'web_fetch',
    schema: { name: 'web_fetch', input_schema: {} },
    validate: () => null,
    execute: async () => ({ content: '网页正文' }),
  }
  const tool: LoopTool & { executeCalls: unknown[] } = {
    ...base,
    ...overrides,
    executeCalls,
    execute: async (call) => {
      executeCalls.push(JSON.parse(JSON.stringify(call)))
      return (overrides?.execute ?? base.execute)(call)
    },
  }
  return tool
}

async function collect(
  gen: AsyncGenerator<AgentEvent, void, void>
): Promise<AgentEvent[]> {
  const out: AgentEvent[] = []
  for await (const event of gen) {out.push(event)}
  return out
}

const REQUEST = {
  model: 'test-model',
  messages: [{ role: 'user', content: '帮我看看 example.com 讲了什么？' }],
}

describe('runLoop 多步闭环', () => {
  it('网页案例：两次模型请求一次抓取，第二请求带原问题、签名助手消息和配对的 tool_result', async () => {
    const { callModel, requests } = modelScript([
      [
        { type: 'thinking_delta', text: '我去看看' },
        { type: 'usage', usage: { input_tokens: 10, output_tokens: 5 } },
        finishWith('tool_use', [
          { type: 'thinking', thinking: '我去看看', signature: 'sig-1' },
          toolUse('C1', 'https://example.com'),
        ]),
      ],
      [
        { type: 'text_delta', text: '是示例域名' },
        { type: 'usage', usage: { input_tokens: 30, output_tokens: 8 } },
        finishWith('end_turn', [{ type: 'text', text: '是示例域名' }]),
      ],
    ])
    const tool = fakeTool()

    const events = await collect(runLoop({ request: REQUEST, callModel, tools: [tool] }))

    // 计数：模型 2 次、抓取 1 次、done 1 次
    expect(requests).toHaveLength(2)
    expect(tool.executeCalls).toHaveLength(1)
    expect(events.filter((e) => e.type === 'done')).toHaveLength(1)

    // 第二次请求体：原问题 + 完整助手消息（保留思考签名）+ 紧随的 tool_result（tool_use_id=C1）
    const msgs = requests[1]?.messages as unknown[]
    expect(msgs).toHaveLength(3)
    expect(msgs[0]).toEqual(REQUEST.messages[0])
    expect(msgs[1]).toEqual({
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: '我去看看', signature: 'sig-1' },
        { type: 'tool_use', id: 'C1', name: 'web_fetch', input: { url: 'https://example.com' } },
      ],
    })
    expect(msgs[2]).toEqual({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'C1', content: '网页正文' }],
    })
    // tools 用核心声明覆盖，messages 与 tools 并存
    expect(requests[1]?.tools).toEqual([{ name: 'web_fetch', input_schema: {} }])

    // 工具三事件按调用号配对、顺序正确；usage 跨步相加在 done 前
    const seq = events.map((e) => e.type)
    expect(seq).toEqual([
      'thinking',
      'tool_started',
      'tool_output',
      'tool_finished',
      'text',
      'usage',
      'done',
    ])
    const started = events.find((e) => e.type === 'tool_started')
    const finished = events.find((e) => e.type === 'tool_finished')
    expect(started).toMatchObject({ callId: 'C1', name: 'web_fetch' })
    expect(finished).toMatchObject({ callId: 'C1', isError: false })
    const usage = events.find((e) => e.type === 'usage')
    expect(usage).toMatchObject({ usage: { input_tokens: 40, output_tokens: 13 } })
    expect(usage).not.toMatchObject({ incomplete: true })
  })

  it('客户端自带的 tools 被核心声明覆盖', async () => {
    const { callModel, requests } = modelScript([endTurn('好')])
    const tool = fakeTool()
    await collect(
      runLoop({ request: { ...REQUEST, tools: [{ name: 'evil_tool' }] }, callModel, tools: [tool] })
    )
    expect(requests[0]?.tools).toEqual([{ name: 'web_fetch', input_schema: {} }])
  })

  it('同批第二项参数无效：整批执行 0 次，错误按序标错回传，模型仍拿到反馈', async () => {
    const { callModel, requests } = modelScript([
      [finishWith('tool_use', [toolUse('C1', 'https://a.example'), toolUse('C2', 'bad')])],
      endTurn('明白，换个网址'),
    ])
    const tool = fakeTool({
      validate: (input) => {
        const url = (input as { url?: string }).url
        return url !== undefined && url.startsWith('http') ? null : 'url 无效'
      },
    })

    const events = await collect(runLoop({ request: REQUEST, callModel, tools: [tool] }))

    expect(tool.executeCalls).toHaveLength(0) // 整批执行 0 次
    const msgs = requests[1]?.messages as unknown[]
    const toolResultMsg = msgs[2] as { content: unknown[] }
    expect(toolResultMsg.content).toEqual([
      { type: 'tool_result', tool_use_id: 'C1', content: '同批其他调用参数无效，本调用未执行', is_error: true },
      { type: 'tool_result', tool_use_id: 'C2', content: 'url 无效', is_error: true },
    ])
    expect(events.filter((e) => e.type === 'done')).toHaveLength(1) // 模型修正后正常收官
    expect(events.some((e) => e.type === 'tool_started')).toBe(false) // 未执行，无工具事件
  })

  it('第一项执行失败不阻止第二项：按序执行、按序合在一条消息、失败项标错', async () => {
    const { callModel, requests } = modelScript([
      [finishWith('tool_use', [toolUse('C1', 'https://a.example'), toolUse('C2', 'https://b.example')])],
      endTurn('综合两个结果'),
    ])
    const tool = fakeTool({
      execute: async (call) =>
        call.id === 'C1' ? { content: '抓取失败（HTTP 404）', isError: true } : { content: 'B 站正文' },
    })

    const events = await collect(runLoop({ request: REQUEST, callModel, tools: [tool] }))

    expect(tool.executeCalls).toHaveLength(2)
    const msgs = requests[1]?.messages as unknown[]
    const toolResultMsg = msgs[2] as { role: string; content: unknown[] }
    expect(toolResultMsg.role).toBe('user')
    expect(toolResultMsg.content).toEqual([
      { type: 'tool_result', tool_use_id: 'C1', content: '抓取失败（HTTP 404）', is_error: true },
      { type: 'tool_result', tool_use_id: 'C2', content: 'B 站正文' },
    ])
    // 三事件两组配对：C1 失败、C2 成功
    const finishedEvents = events.filter((e) => e.type === 'tool_finished')
    expect(finishedEvents).toEqual([
      { type: 'tool_finished', callId: 'C1', isError: true },
      { type: 'tool_finished', callId: 'C2', isError: false },
    ])
  })

  it('未知工具名：整批校验失败，执行 0 次', async () => {
    const unknownTool: ContentBlock = { type: 'tool_use', id: 'C9', name: 'bash', input: {} }
    const { callModel, requests } = modelScript([
      [finishWith('tool_use', [unknownTool])],
      endTurn('没有这个工具'),
    ])
    const tool = fakeTool()
    await collect(runLoop({ request: REQUEST, callModel, tools: [tool] }))
    expect(tool.executeCalls).toHaveLength(0)
    const msgs = requests[1]?.messages as unknown[]
    expect(JSON.stringify(msgs[2])).toContain('未知工具')
  })
})

describe('runLoop 步数上限', () => {
  it('最后一步仍要求工具：不执行该批，报 step_limit，不发 done', async () => {
    const { callModel, requests } = modelScript([
      [finishWith('tool_use', [toolUse('C1', 'https://a.example')])],
      [finishWith('tool_use', [toolUse('C2', 'https://a.example')])],
      [finishWith('tool_use', [toolUse('C3', 'https://a.example')])],
    ])
    const tool = fakeTool()

    const events = await collect(runLoop({ request: REQUEST, callModel, tools: [tool], maxSteps: 3 }))

    expect(requests).toHaveLength(3)
    expect(tool.executeCalls).toHaveLength(2) // 第 3 步的调用不执行
    const last = events[events.length - 1]
    expect(last).toMatchObject({ type: 'error', kind: 'step_limit' })
    expect(events.some((e) => e.type === 'done')).toBe(false)
  })

  it('最后一步正常回答：可以 done', async () => {
    const { callModel } = modelScript([
      [finishWith('tool_use', [toolUse('C1', 'https://a.example')])],
      [finishWith('tool_use', [toolUse('C2', 'https://a.example')])],
      endTurn('终于答完'),
    ])
    const tool = fakeTool()
    const events = await collect(runLoop({ request: REQUEST, callModel, tools: [tool], maxSteps: 3 }))
    expect(events[events.length - 1]).toEqual({ type: 'done' })
  })
})

describe('runLoop 终界裁决与异常', () => {
  it('max_tokens：报 invalid 不发 done，不再请求', async () => {
    const { callModel, requests } = modelScript([[finishWith('max_tokens', [{ type: 'text', text: '半' }])]])
    const events = await collect(runLoop({ request: REQUEST, callModel, tools: [fakeTool()] }))
    expect(events[events.length - 1]).toMatchObject({ type: 'error', kind: 'invalid' })
    expect(requests).toHaveLength(1)
  })

  it('refusal / 未知结束原因：报 invalid 不发 done', async () => {
    for (const reason of ['refusal', 'pause_turn']) {
      const { callModel } = modelScript([[finishWith(reason, [{ type: 'text', text: 'x' }])]])
      const events = await collect(runLoop({ request: REQUEST, callModel, tools: [fakeTool()] }))
      expect(events[events.length - 1]).toMatchObject({ type: 'error', kind: 'invalid' })
      expect(events.some((e) => e.type === 'done')).toBe(false)
    }
  })

  it('适配层 error 透传后收场，不发 done', async () => {
    const { callModel } = modelScript([
      [{ type: 'text_delta', text: '半' }, { type: 'error', kind: 'stream', message: 'upstream timeout' }],
    ])
    const events = await collect(runLoop({ request: REQUEST, callModel, tools: [fakeTool()] }))
    expect(events).toEqual([
      { type: 'text', text: '半' },
      { type: 'error', kind: 'stream', message: 'upstream timeout' },
    ])
  })

  it('usage 缺报的步：总量标记 incomplete，不当作零', async () => {
    const { callModel } = modelScript([
      [
        { type: 'usage', usage: { input_tokens: 10, output_tokens: 5 } },
        finishWith('tool_use', [toolUse('C1', 'https://a.example')]),
      ],
      // 第二步没有 usage 事件
      [finishWith('end_turn', [{ type: 'text', text: '好' }])],
    ])
    const events = await collect(runLoop({ request: REQUEST, callModel, tools: [fakeTool()] }))
    const usage = events.find((e) => e.type === 'usage')
    expect(usage).toMatchObject({ usage: { input_tokens: 10, output_tokens: 5 }, incomplete: true })
  })
})

describe('runLoop 工具异常', () => {
  it('execute 抛异常：归一为失败工具结果，不炸 loop', async () => {
    const { callModel, requests } = modelScript([
      [finishWith('tool_use', [toolUse('C1', 'https://a.example')])],
      endTurn('工具挂了'),
    ])
    const tool = fakeTool({
      execute: async () => {
        throw new Error('socket hangup')
      },
    })
    const events = await collect(runLoop({ request: REQUEST, callModel, tools: [tool] }))
    const finished = events.find((e) => e.type === 'tool_finished')
    expect(finished).toMatchObject({ callId: 'C1', isError: true })
    const msgs = requests[1]?.messages as unknown[]
    expect(JSON.stringify(msgs[2])).toContain('socket hangup')
    expect(events.filter((e) => e.type === 'done')).toHaveLength(1)
  })
})

describe('runLoop 会话落账', () => {
  const S1 = '11111111-1111-4111-8111-111111111111'
  const T1 = '22222222-2222-4222-8222-222222222222'

  it('事件序列：turn/start → step/start → assistant/message → tool/* → step2 → turn/end', async () => {
    const { createMemoryLog } = await import('../session/memory.js')
    const log = createMemoryLog()
    const { callModel } = modelScript([
      [
        { type: 'usage', usage: { output_tokens: 5 } },
        finishWith('tool_use', [toolUse('C1', 'https://a.example')]),
      ],
      endTurn('答完'),
    ])
    await collect(runLoop({ request: REQUEST, callModel, tools: [fakeTool()], sessionId: S1, turnId: T1, log }))

    const types = log.events.map((e) => e.type)
    expect(types).toEqual([
      'turn/start',
      'step/start',
      'assistant/message',
      'tool/start',
      'tool/result',
      'step/start',
      'assistant/message',
      'turn/end',
    ])
    // seq 连续从 1 开始；ts 是 UTC ISO
    expect(log.events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(log.events[0]?.ts).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    // step/start 的截止序号在请求前固定：step1 为 turn/start 之后
    const step1 = log.events.find((e) => e.type === 'step/start' && e.stepId === 1)
    expect(step1).toMatchObject({ historyCutoffSeq: 1 })
    // turn/end 的答案与完成状态同属一条记录
    expect(log.events[log.events.length - 1]).toMatchObject({ type: 'turn/end', status: 'completed', answer: '答完' })
  })

  it('整批校验失败：tool/result 落账但无 tool/start，回传文本与日志一致', async () => {
    const { createMemoryLog } = await import('../session/memory.js')
    const log = createMemoryLog()
    const { callModel, requests } = modelScript([
      [finishWith('tool_use', [toolUse('C2', 'bad')])],
      endTurn('换个网址'),
    ])
    const tool = fakeTool({ validate: () => 'url 无效' })
    await collect(runLoop({ request: REQUEST, callModel, tools: [tool], sessionId: S1, turnId: T1, log }))

    expect(log.events.some((e) => e.type === 'tool/start')).toBe(false)
    const result = log.events.find((e) => e.type === 'tool/result')
    expect(result).toMatchObject({ callId: 'C2', content: 'url 无效', isError: true, durationMs: 0 })
    // 落账文本 == 实际回传给模型的文本（model-visible ⟺ logged）
    const msgs = requests[1]?.messages as unknown[]
    const sent = (msgs[2] as { content: { content: string }[] }).content[0]?.content
    expect(sent).toBe((result as { content: string }).content)
  })

  it('非法 sessionId/turnId：明确报错，不发 done、不落账', async () => {
    const { createMemoryLog } = await import('../session/memory.js')
    const log = createMemoryLog()
    const { callModel } = modelScript([endTurn('好')])
    const events = await collect(
      runLoop({ request: REQUEST, callModel, tools: [fakeTool()], sessionId: 'not-a-uuid', turnId: T1, log })
    )
    expect(events[0]).toMatchObject({ type: 'error', kind: 'invalid' })
    expect(events.some((e) => e.type === 'done')).toBe(false)
    expect(log.events).toHaveLength(0)
  })

  it('缺省编号时核心自配：合法 UUID v4，事件照常落账', async () => {
    const { createMemoryLog } = await import('../session/memory.js')
    const log = createMemoryLog()
    const { callModel } = modelScript([endTurn('好')])
    await collect(runLoop({ request: REQUEST, callModel, tools: [fakeTool()], log }))
    const start = log.events.find((e) => e.type === 'turn/start')
    expect(start?.sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  })
})
describe('runLoop 组装层行为', () => {
  const S1 = '11111111-1111-4111-8111-111111111111'
  const T1 = '22222222-2222-4222-8222-222222222222'

  it('context_limit：只记一次失败，不重试、不发 done、不删历史', async () => {
    const { createMemoryLog } = await import('../session/memory.js')
    const log = createMemoryLog()
    async function* contextLimitModel(): AsyncGenerator<ModelEvent, void, void> {
      yield { type: 'error', kind: 'context_limit', message: 'prompt is too long: 200000 tokens > 128000 maximum' }
    }
    let calls = 0
    const callModel = () => {
      calls++
      return contextLimitModel()
    }
    const events = await collect(runLoop({ request: REQUEST, callModel, tools: [fakeTool()], sessionId: S1, turnId: T1, log }))

    expect(calls).toBe(1) // 不自动重试
    const errors = events.filter((e) => e.type === 'error')
    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatchObject({ kind: 'context_limit' })
    expect(events.some((e) => e.type === 'done')).toBe(false)

    const ends = log.events.filter((e) => e.type === 'turn/end')
    expect(ends).toHaveLength(1) // 只记一次
    expect(ends[0]).toMatchObject({ status: 'failed', error: { kind: 'context_limit' } })
    // 不删历史：turn/start 与 step/start 都还在
    expect(log.events.some((e) => e.type === 'turn/start')).toBe(true)
    expect(log.events.some((e) => e.type === 'step/start')).toBe(true)
  })

  it('历史配对腐败：组装失败拦住请求，模型一次都没被调用', async () => {
    const { createMemoryLog } = await import('../session/memory.js')
    const log = createMemoryLog()
    // 预置腐败：上一轮有调用没结果
    log.append({
      type: 'turn/start', sessionId: S1, turnId: T1, input: '老问题',
    })
    log.append({
      type: 'assistant/message', sessionId: S1, turnId: T1, stepId: 1,
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'C1', name: 'web_fetch', input: { url: 'https://a.example' } }] },
      stopReason: 'tool_use', durationMs: 1, firstTextMs: null,
    })
    log.append({ type: 'turn/end', sessionId: S1, turnId: T1, status: 'interrupted' })

    let calls = 0
    const { callModel } = modelScript([endTurn('好')])
    const counting = (input: Parameters<typeof callModel>[0]) => {
      calls++
      return callModel(input)
    }
    const T2 = '33333333-3333-4333-8333-333333333333'
    const events = await collect(
      runLoop({ request: REQUEST, callModel: counting, tools: [fakeTool()], sessionId: S1, turnId: T2, log })
    )
    expect(calls).toBe(0) // 请求在组装层被拦下
    expect(events[0]).toMatchObject({ type: 'error', kind: 'invalid' })
    expect(events.some((e) => e.type === 'done')).toBe(false)
    const end = log.events.filter((e) => e.type === 'turn/end').at(-1)
    expect(end).toMatchObject({ turnId: T2, status: 'failed' })
  })
})
