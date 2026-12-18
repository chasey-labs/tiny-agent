// loop.test.ts - loop 多步驱动测试：脚本化假模型 + 假工具，不碰 SSE、不碰网络
import { describe, expect, it } from 'vitest'
import type { AgentEvent } from '@tiny-agent/shared'
import { runLoop, type LoopTool, type ToolResult } from './loop.js'
import { createMemoryLog, StorageError, type SessionLog } from '../session/memory.js'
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

// ── #25 门控验收：持久化先于进度 ────────────────────────────────
// 可控同步日志：allow(n) 之后第 n+1 次 sync 挂起——门控时序由此精确掌控

type SyncControl = {
  log: SessionLog
  syncCount: () => number
  /** 再放行 n 次 sync，之后挂起；挂起中的 sync 由 resume 放行 */
  allow: (n: number) => void
  resume: () => void
  failAt: (durableSeq: number) => void
}

function controllableLog(): SyncControl {
  const inner = createMemoryLog()
  let count = 0
  let passes = Infinity // 剩余放行次数：每次 sync 消耗 1，归零则挂起
  let failure: StorageError | null = null
  const waiters: (() => void)[] = []
  const wake = (): void => {
    for (const w of waiters.splice(0)) {w()}
  }
  const log: SessionLog = {
    append: (e) => inner.append(e),
    get lastSeq() {
      return inner.lastSeq
    },
    get durableSeq() {
      return inner.durableSeq
    },
    get events() {
      return inner.events
    },
    async sync() {
      count++
      for (;;) {
        if (failure) {throw failure}
        if (passes > 0) {
          passes--
          return
        }
        await new Promise<void>((resolve) => {
          waiters.push(resolve)
        })
      }
    },
  }
  return {
    log,
    syncCount: () => count,
    allow: (n) => {
      passes = n
      wake() // 唤醒已挂起的 sync 重估——「再放行 n 次」的语义
    },
    resume: () => {
      passes = Infinity
      wake()
    },
    failAt: (durableSeq) => {
      failure = new StorageError('磁盘满了', durableSeq)
      wake()
    },
  }
}

/** 等条件成立的有限轮询（0ms macrotask 冲洗，非 sleep 等待） */
async function until(cond: () => boolean, spins = 200): Promise<void> {
  for (let i = 0; i < spins && !cond(); i++) {
    await new Promise((r) => setTimeout(r, 0))
  }
  if (!cond()) {throw new Error('until 条件超时')}
}

const toolUseBlock = (id: string): ContentBlock => ({
  type: 'tool_use',
  id,
  name: 'web_fetch',
  input: { url: 'https://example.com' },
})

describe('runLoop 持久化门控（#25）', () => {
  it('step/start 未同步则不请求模型；放行后才发出', async () => {
    const ctl = controllableLog()
    ctl.allow(0) // 第一次 sync 即挂起
    const { callModel, requests } = modelScript([endTurn('答案')])
    const done = collect(runLoop({ request: REQUEST, callModel, tools: [], log: ctl.log }))

    await until(() => ctl.syncCount() >= 1) // sync 已被请求
    expect(requests.length).toBe(0) // 但未放行前模型请求 0 次

    ctl.resume()
    const events = await done
    expect(requests.length).toBe(1)
    expect(events.at(-1)).toMatchObject({ type: 'done' })
  })

  it('tool/start 未同步则不执行工具；tool/result 未同步则不发 tool_finished', async () => {
    const ctl = controllableLog()
    ctl.allow(1) // step/start 门放行 1 次，之后挂起（停在工具执行门）
    const { callModel } = modelScript([
      [finishWith('tool_use', [toolUseBlock('C1')])],
      endTurn('答案'),
    ])
    const tool = fakeTool()
    const seen: AgentEvent[] = []
    const eventsPromise = (async (): Promise<AgentEvent[]> => {
      for await (const e of runLoop({ request: REQUEST, callModel, tools: [tool], log: ctl.log })) {
        seen.push(e)
      }
      return seen
    })()

    await until(() => ctl.syncCount() >= 2) // 工具执行门 sync 已请求且挂起
    // 挂起期间冲洗若干轮——execute 始终没被调用（未同步则不碰真实世界）
    await new Promise((r) => setTimeout(r, 20))
    expect(tool.executeCalls.length).toBe(0)

    // 放行执行门：execute 跑完、result 落账，但结果门（第 3 次 sync）再次挂起
    ctl.allow(1)
    await until(() => ctl.syncCount() >= 3)
    await until(() => tool.executeCalls.length === 1) // execute 已真实执行
    // 结果未同步：tool_output/tool_finished 都没发——宣告不许先于落盘
    expect(seen.some((e) => e.type === 'tool_output')).toBe(false)
    expect(seen.some((e) => e.type === 'tool_finished')).toBe(false)
    expect(seen.some((e) => e.type === 'tool_started')).toBe(true) // started 在门前已发

    ctl.resume()
    const events = await eventsPromise
    // 全序列有序：started 在 output 前、done 收尾
    const types = events.map((e) => e.type)
    expect(types.indexOf('tool_started')).toBeLessThan(types.indexOf('tool_output'))
    expect(types.at(-1)).toBe('done')
  })

  it('turn/end 未同步则不发 done', async () => {
    const ctl = controllableLog()
    ctl.allow(1) // step/start 门放行，turn/end 门挂起
    const { callModel } = modelScript([endTurn('答案')])
    const seen: AgentEvent[] = []
    const done = (async () => {
      for await (const e of runLoop({ request: REQUEST, callModel, tools: [], log: ctl.log })) {
        seen.push(e)
      }
    })()

    await until(() => ctl.syncCount() >= 2) // turn/end 门 sync 已请求
    expect(seen.some((e) => e.type === 'done')).toBe(false)

    ctl.resume()
    await done
    expect(seen.at(-1)).toMatchObject({ type: 'done' })
  })

  it('sync 失败：报 storage_error 含最后确认 seq，不发 done，后续调用 0 次', async () => {
    const ctl = controllableLog()
    ctl.allow(1) // step/start 门成功后失败
    const { callModel, requests } = modelScript([
      [finishWith('tool_use', [toolUseBlock('C1')])],
      endTurn('答案'),
    ])
    const tool = fakeTool()
    const eventsPromise = collect(runLoop({ request: REQUEST, callModel, tools: [tool], log: ctl.log }))
    await until(() => ctl.syncCount() >= 1)
    ctl.failAt(1) // 已确认到第 1 条

    ctl.resume()
    const events = await eventsPromise
    const storageError = events.find((e) => e.type === 'error' && e.kind === 'storage_error')
    expect(storageError).toBeDefined()
    if (storageError?.type === 'error') {
      expect(storageError.message).toContain('第 1 条')
    }
    expect(events.some((e) => e.type === 'done')).toBe(false)
    expect(tool.executeCalls.length).toBe(0) // 停调用：工具 never 执行
    expect(requests.length).toBe(1) // 后续模型请求 0 次
    // 不补写虚假记录：turn/end 只有内存里真实发生的（completed 不存在——连终局都没写）
    expect(ctl.log.events.filter((e) => e.type === 'turn/end').length).toBe(0)
  })

  it('完成路径全放行时行为与内存日志一致（门控不改变正常语义）', async () => {
    const ctl = controllableLog() // 缺省全放行
    const { callModel } = modelScript([endTurn('答案')])
    const events = await collect(runLoop({ request: REQUEST, callModel, tools: [], log: ctl.log }))
    expect(events.at(-1)).toMatchObject({ type: 'done' })
    expect(ctl.log.events.filter((e) => e.type === 'turn/end')[0]).toMatchObject({ status: 'completed' })
  })
})
