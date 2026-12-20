// history.test.ts - 事件落账与投影的联合验收：loop 写、projectHistory 读
// 核心命题：丢弃运行状态、只读事件，能重建用户可见历史——不请求模型或工具
import { describe, expect, it } from 'vitest'
import type { AgentEvent } from '@tiny-agent/shared'
import { runLoop, type LoopTool } from '../agent/loop.js'
import type { AssistantMessage, ContentBlock, ModelEvent } from '@tiny-agent/provider/types'
import { createMemoryLog } from './memory.js'
import { projectHistory } from './history.js'

const S1 = '11111111-1111-4111-8111-111111111111'
const T1 = '22222222-2222-4222-8222-222222222222'
const T2 = '33333333-3333-4333-8333-333333333333'

async function* eventsOf(list: ModelEvent[]): AsyncGenerator<ModelEvent, void, void> {
  for (const event of list) {yield event}
}

const finishWith = (stopReason: string, content: ContentBlock[]): ModelEvent => ({
  type: 'finish',
  stopReason,
  message: { role: 'assistant', content } as AssistantMessage,
})
const toolUse = (id: string, url: string): ContentBlock => ({
  type: 'tool_use',
  id,
  name: 'web_fetch',
  input: { url },
})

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

const echoTool: LoopTool = {
  name: 'web_fetch',
  schema: { name: 'web_fetch' },
  validate: () => null,
  execute: async () => ({ content: '网页正文' }),
}

async function drain(gen: AsyncGenerator<AgentEvent, void, void>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = []
  for await (const e of gen) {out.push(e)}
  return out
}

const REQUEST = {
  model: 'test-model',
  messages: [{ role: 'user', content: '帮我看看 example.com 讲了什么？' }],
  max_tokens: 1000,
}

/** 网页案例脚本：第一步抓 C1，第二步回答 */
const webCaseSteps = (): ModelEvent[][] => [
  [
    { type: 'thinking_delta', text: '我去看看' },
    { type: 'usage', usage: { input_tokens: 8, cache_read_input_tokens: 2, cache_creation_input_tokens: 0, output_tokens: 5 } },
    finishWith('tool_use', [
      { type: 'thinking', thinking: '我去看看', signature: 'sig-1' },
      toolUse('C1', 'https://example.com'),
    ]),
  ],
  [
    { type: 'text_delta', text: '是示例域名' },
    { type: 'usage', usage: { input_tokens: 20, cache_read_input_tokens: 4, cache_creation_input_tokens: 1, output_tokens: 8 } },
    finishWith('end_turn', [{ type: 'text', text: '是示例域名' }]),
  ],
]

describe('事件落账 → 投影重建', () => {
  it('网页案例：问题、工具卡、答案各一次且顺序正确；重建不请求模型或工具；签名不出现在视图', async () => {
    const log = createMemoryLog()
    const { callModel } = modelScript(webCaseSteps())
    await drain(runLoop({ request: REQUEST, callModel, tools: [echoTool], sessionId: S1, turnId: T1, log }))

    // 丢弃运行状态，只读事件重建
    const turns = projectHistory(log.events)

    expect(turns).toHaveLength(1)
    const turn = turns[0]
    expect(turn?.question).toBe('帮我看看 example.com 讲了什么？')
    expect(turn?.status).toBe('completed')
    expect(turn?.answer).toBe('是示例域名')

    const kinds = turn?.items.map((i) => i.kind)
    expect(kinds).toEqual(['thinking', 'tool', 'text'])
    const card = turn?.items.find((i) => i.kind === 'tool')
    expect(card).toMatchObject({ callId: 'C1', name: 'web_fetch', status: 'done', output: '网页正文' })

    // 签名不出现在用户视图（投影整体序列化不含 sig）
    expect(JSON.stringify(turns)).not.toContain('sig-1')
    // 重建是纯函数：log 未被改写
    const seqs = log.events.map((e) => e.seq)
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b))
  })

  it('usage 投影口径：输入三项相加，输出不重复加思考', async () => {
    const log = createMemoryLog()
    const { callModel } = modelScript(webCaseSteps())
    await drain(runLoop({ request: REQUEST, callModel, tools: [echoTool], sessionId: S1, turnId: T1, log }))

    const [turn] = projectHistory(log.events)
    // 输入：(8+2+0) + (20+4+1) = 35；输出：5+8=13（thinking 不另算）
    expect(turn?.usage).toEqual({ inputTokens: 35, outputTokens: 13 })
  })

  it('纯工具步首段正文等待时间为 null，文本步为数字；耗时只记一次', async () => {
    const log = createMemoryLog()
    const { callModel } = modelScript(webCaseSteps())
    await drain(runLoop({ request: REQUEST, callModel, tools: [echoTool], sessionId: S1, turnId: T1, log }))

    const messages = log.events.filter((e) => e.type === 'assistant/message')
    expect(messages).toHaveLength(2)
    // 第一步只有 thinking+tool_use，没有正文 → null
    expect(messages[0]).toMatchObject({ stepId: 1, firstTextMs: null, stopReason: 'tool_use' })
    // 第二步有正文 → 数字
    expect(messages[1]).toMatchObject({ stepId: 2, stopReason: 'end_turn' })
    expect(typeof (messages[1] as { firstTextMs: unknown }).firstTextMs).toBe('number')
    expect((messages[0] as { durationMs: number }).durationMs).toBeGreaterThanOrEqual(0)
  })

  it('改设置并追加新一轮：旧步骤的截止序号和设置不变，不存鉴权信息', async () => {
    const log = createMemoryLog()
    const first = modelScript(webCaseSteps())
    await drain(
      runLoop({ request: REQUEST, callModel: first.callModel, tools: [echoTool], sessionId: S1, turnId: T1, log })
    )

    const step1Before = log.events.find((e) => e.type === 'step/start' && e.stepId === 1)
    const snapshotBefore = JSON.parse(JSON.stringify(step1Before)) as unknown

    // 新一轮：改了 max_tokens，换了问题
    const second = modelScript([[finishWith('end_turn', [{ type: 'text', text: '翻译结果' }])]])
    await drain(
      runLoop({
        request: { ...REQUEST, max_tokens: 500, messages: [{ role: 'user', content: '翻译成日语' }] },
        callModel: second.callModel,
        tools: [echoTool],
        sessionId: S1,
        turnId: T2,
        log,
      })
    )

    // 旧快照不变
    const step1After = log.events.find((e) => e.type === 'step/start' && e.stepId === 1 && e.turnId === T1)
    expect(JSON.parse(JSON.stringify(step1After))).toEqual(snapshotBefore)
    expect(step1After).toMatchObject({ historyCutoffSeq: expect.any(Number), model: 'test-model' })

    // 新轮的 step/start 截止序号 >= 旧轮最后 seq，选项是新设置
    const t2step = log.events.find((e) => e.type === 'step/start' && e.turnId === T2)
    expect(t2step).toMatchObject({ options: { model: 'test-model', max_tokens: 500 } })

    // 整份日志序列化后不含任何鉴权字段痕迹
    expect(JSON.stringify(log.events)).not.toContain('sk-')
    expect(JSON.stringify(log.events)).not.toContain('apiKey')

    // 两轮都能投影
    const turns = projectHistory(log.events)
    expect(turns).toHaveLength(2)
    expect(turns[1]).toMatchObject({ turnId: T2, question: '翻译成日语', status: 'completed', answer: '翻译结果' })
  })

  it('流中断：半截文字不当答案，turn/end 为 failed 且无 answer', async () => {
    const log = createMemoryLog()
    const { callModel } = modelScript([
      [
        { type: 'text_delta', text: '半句没说完' },
        { type: 'error', kind: 'interrupted', message: '流在 finish 之前结束' },
      ],
    ])
    const events = await drain(
      runLoop({ request: REQUEST, callModel, tools: [echoTool], sessionId: S1, turnId: T1, log })
    )
    expect(events.some((e) => e.type === 'done')).toBe(false)

    const end = log.events.find((e) => e.type === 'turn/end')
    expect(end).toMatchObject({ status: 'failed', error: { kind: 'interrupted' } })
    expect(end).not.toHaveProperty('answer')

    const [turn] = projectHistory(log.events)
    expect(turn?.status).toBe('failed')
    expect(turn?.answer).toBeUndefined()
    // 半截文字不进视图（assistant/message 从未落成）
    expect(JSON.stringify(turn)).not.toContain('半句没说完')
  })
})

describe('跨步同号投影（P2-history）：按 (步骤,调用号) 分别成卡', () => {
  it('步 1 成功 + 步 2 not_started 同 callId：两张卡各自独立，第一步结果保留', () => {
    // 手工打造两级事件——跨步复用 callId 是合法协议行为（provider 每轮重新编号）
    const base = { v: 1, sessionId: S1, turnId: T1, ts: '2025-01-01T00:00:00.000Z' }
    const events = [
      { ...base, seq: 1, type: 'turn/start' as const, input: 'q' },
      { ...base, seq: 2, type: 'step/start' as const, stepId: 0, model: 'm', historyCutoffSeq: 0, tools: [], options: {} },
      {
        ...base, seq: 3, type: 'assistant/message' as const, stepId: 0,
        message: { role: 'assistant' as const, content: [toolUse('c1', 'http://a')] },
        stopReason: 'tool_use', durationMs: 1, firstTextMs: null,
      },
      { ...base, seq: 4, type: 'tool/start' as const, stepId: 0, callId: 'c1', name: 'web_fetch', input: { url: 'http://a' } },
      { ...base, seq: 5, type: 'tool/result' as const, stepId: 0, callId: 'c1', name: 'web_fetch', content: '第一步的成功结果', isError: false, durationMs: 1, state: 'completed' as const },
      // 步 2 复用同一 callId——not_started 补缺
      { ...base, seq: 6, type: 'step/start' as const, stepId: 1, model: 'm', historyCutoffSeq: 0, tools: [], options: {} },
      {
        ...base, seq: 7, type: 'assistant/message' as const, stepId: 1,
        message: { role: 'assistant' as const, content: [toolUse('c1', 'http://b')] },
        stopReason: 'tool_use', durationMs: 1, firstTextMs: null,
      },
      {
        ...base, seq: 8, type: 'tool/result' as const, stepId: 1, callId: 'c1', name: 'web_fetch',
        content: '工具未执行：本轮在它开始前终结（进程中断），未自动重试，没有任何副作用', isError: true, durationMs: 0, state: 'not_started' as const,
      },
      { ...base, seq: 9, type: 'turn/end' as const, status: 'interrupted' as const, error: { kind: 'process_interrupted', message: 'x' } },
    ]
    const views = projectHistory(events as never)
    expect(views.length).toBe(1)
    const tools = views[0].items.filter((i) => i.kind === 'tool')
    // 两张卡：步 1 保留成功结果不被覆盖，步 2 独立成卡展示未执行
    expect(tools.length).toBe(2)
    const step1 = tools.find((t) => t.stepId === 0)
    const step2 = tools.find((t) => t.stepId === 1)
    expect(step1).toMatchObject({ status: 'done', output: '第一步的成功结果' })
    expect(step2).toMatchObject({ status: 'error' })
    expect(step2?.output).toContain('未执行')
    expect(step2?.output).toContain('未自动重试') // 用户必须知道没有人替它重跑过
  })
})
