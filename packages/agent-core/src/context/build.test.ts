// build.test.ts - buildContext 验收：模型输入由事件重建，不多不少、可复算、抗时移
import { describe, expect, it } from 'vitest'
import type { AgentEvent } from '@tiny-agent/shared'
import { runLoop, type LoopTool } from '../agent/loop.js'
import type { AssistantMessage, ContentBlock, ModelEvent, ModelInput } from '@tiny-agent/provider/types'
import { createMemoryLog, type SessionLog } from '../session/memory.js'
import type { SessionEvent } from '../session/events.js'
import { buildContext } from './build.js'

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
  const requests: ModelInput[] = []
  const callModel = (input: ModelInput): AsyncGenerator<ModelEvent, void, void> => {
    requests.push(JSON.parse(JSON.stringify(input)) as ModelInput)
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

const QUESTION = '帮我看看 example.com 讲了什么？'
const REQUEST = { model: 'test-model', messages: [{ role: 'user', content: QUESTION }], max_tokens: 1000 }

/** 网页案例：第一步思考后要求抓 C1，第二步作答 */
const webCaseSteps = (): ModelEvent[][] => [
  [
    { type: 'thinking_delta', text: '我去看看' },
    finishWith('tool_use', [{ type: 'thinking', thinking: '我去看看', signature: 'sig-1' }, toolUse('C1', 'https://example.com')]),
  ],
  [
    { type: 'text_delta', text: '是示例域名' },
    finishWith('end_turn', [{ type: 'text', text: '是示例域名' }]),
  ],
]

describe('buildContext 组装', () => {
  it('验收1：首步只有本步设置和当前问题；第二步=问题+完整助手调用（含签名）+按序配对的结果', async () => {
    const log = createMemoryLog()
    const { callModel, requests } = modelScript(webCaseSteps())
    await drain(runLoop({ request: REQUEST, callModel, tools: [echoTool], sessionId: S1, turnId: T1, log }))

    expect(requests).toHaveLength(2)
    // 首步：只有当前问题，设置来自本步快照
    expect(requests[0]).toMatchObject({ model: 'test-model', options: { max_tokens: 1000 } })
    expect(requests[0]?.messages).toEqual([{ role: 'user', content: QUESTION }])

    // 第二步：原问题 → 完整助手调用（思考块和签名原样）→ 配对结果
    const msgs = requests[1]?.messages ?? []
    expect(msgs).toHaveLength(3)
    expect(msgs[0]).toEqual({ role: 'user', content: QUESTION })
    const assistant = msgs[1] as AssistantMessage
    expect(assistant.role).toBe('assistant')
    expect(assistant.content[0]).toEqual({ type: 'thinking', thinking: '我去看看', signature: 'sig-1' })
    expect(assistant.content[1]).toMatchObject({ type: 'tool_use', id: 'C1' })
    expect(msgs[2]).toEqual({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'C1', content: '网页正文' }],
    })
  })

  it('验收2：追问翻译——新请求依次含原问题、原调用、原结果、首轮答案和追问，各一次；3 次模型 1 次抓取', async () => {
    const log = createMemoryLog()
    let fetches = 0
    const tool: LoopTool = { ...echoTool, execute: async () => { fetches++; return { content: '网页正文' } } }

    const first = modelScript(webCaseSteps())
    await drain(runLoop({ request: REQUEST, callModel: first.callModel, tools: [tool], sessionId: S1, turnId: T1, log }))

    const FOLLOWUP = '把刚才的内容翻译成日语。'
    const second = modelScript([[finishWith('end_turn', [{ type: 'text', text: '翻訳結果' }])]])
    await drain(
      runLoop({
        request: { ...REQUEST, messages: [{ role: 'user', content: FOLLOWUP }] },
        callModel: second.callModel,
        tools: [tool],
        sessionId: S1,
        turnId: T2,
        log,
      })
    )

    expect(fetches).toBe(1) // 追问不重抓
    const msgs = second.requests[0]?.messages ?? []
    // 依次：原问题、原调用、原结果、首轮答案、追问
    expect(msgs[0]).toEqual({ role: 'user', content: QUESTION })
    expect((msgs[1] as AssistantMessage).content.some((b) => b.type === 'tool_use')).toBe(true)
    expect(msgs[2]).toMatchObject({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'C1' }] })
    expect((msgs[3] as AssistantMessage).content).toEqual([{ type: 'text', text: '是示例域名' }])
    expect(msgs[4]).toEqual({ role: 'user', content: FOLLOWUP })
    expect(msgs).toHaveLength(5) // 各一次，不多不少

    expect(first.requests).toHaveLength(2)
    expect(second.requests).toHaveLength(1) // 两轮共 3 次模型
  })

  it('验收3：时移保真——改设置开新轮后，按旧快照还原第 2 步，输入与当时一致', async () => {
    const log = createMemoryLog()
    const first = modelScript(webCaseSteps())
    await drain(runLoop({ request: REQUEST, callModel: first.callModel, tools: [echoTool], sessionId: S1, turnId: T1, log }))

    // 捕获第 2 步的快照事件和当时的实际输入
    const step2 = log.events.find((e) => e.type === 'step/start' && e.stepId === 2 && e.turnId === T1)
    expect(step2).toBeDefined()
    const inputThen = first.requests[1]

    // 时移：改模型、改选项，追加新一轮
    const second = modelScript([[finishWith('end_turn', [{ type: 'text', text: '无关回答' }])]])
    await drain(
      runLoop({
        request: { model: 'new-model', messages: [{ role: 'user', content: '别的问题' }], max_tokens: 500 },
        callModel: second.callModel,
        tools: [echoTool],
        sessionId: S1,
        turnId: T2,
        log,
      })
    )

    // 用旧快照还原：不含后来的答案或追问，设置是当时的
    if (step2?.type !== 'step/start') {throw new Error('unreachable')}
    const rebuilt = buildContext(log.events, step2)
    expect(rebuilt.ok).toBe(true)
    if (!rebuilt.ok) {return}
    expect(rebuilt.input).toEqual(inputThen)
    expect(rebuilt.input.model).toBe('test-model')
    expect(JSON.stringify(rebuilt.input)).not.toContain('别的问题')
    expect(JSON.stringify(rebuilt.input)).not.toContain('无关回答')
  })

  it('验收5a：纯函数——同一输入重复组装结果相同，源事件不变', async () => {
    const log = createMemoryLog()
    const first = modelScript(webCaseSteps())
    await drain(runLoop({ request: REQUEST, callModel: first.callModel, tools: [echoTool], sessionId: S1, turnId: T1, log }))

    const step2 = log.events.find((e) => e.type === 'step/start' && e.stepId === 2)
    if (step2?.type !== 'step/start') {throw new Error('unreachable')}
    const before = JSON.stringify(log.events)
    const a = buildContext(log.events, step2)
    const b = buildContext(log.events, step2)
    expect(JSON.stringify(a)).toBe(JSON.stringify(b))
    expect(JSON.stringify(log.events)).toBe(before) // 源事件不变
  })
})

describe('buildContext 腐败抵抗（预置事件）', () => {
  /** 手工搭事件序列的最小工具：绕过 loop 直接预置 */
  function preset(log: SessionLog, events: Array<Record<string, unknown>>): void {
    for (const e of events) {
      log.append(e as Parameters<SessionLog['append']>[0])
    }
  }

  const baseTurn = { sessionId: S1, turnId: T1 }
  const question = { type: 'turn/start', ...baseTurn, input: '问题' }
  const assistantWithCall = {
    type: 'assistant/message',
    ...baseTurn,
    stepId: 1,
    message: { role: 'assistant', content: [toolUse('C1', 'https://a.example')] },
    stopReason: 'tool_use',
    durationMs: 1,
    firstTextMs: null,
  }
  const stepSnapshot = (cutoff: number): Extract<SessionEvent, { type: 'step/start' }> =>
    ({
      seq: 99,
      ts: '',
      type: 'step/start',
      ...baseTurn,
      stepId: 2,
      historyCutoffSeq: cutoff,
      model: 'm',
      tools: [],
      options: {},
    }) as Extract<SessionEvent, { type: 'step/start' }>

  it('调用缺结果 → 阻止请求，不代替恢复补记录', () => {
    const log = createMemoryLog()
    preset(log, [question, assistantWithCall])
    const result = buildContext(log.events, stepSnapshot(log.lastSeq))
    expect(result.ok).toBe(false)
    if (!result.ok) {expect(result.reason).toContain('C1')}
  })

  const matched = {
    type: 'tool/result', ...baseTurn, stepId: 1, callId: 'C1', name: 'web_fetch',
    content: '已执行', isError: false, durationMs: 1,
  }
  it.each([
    { conflict: '轮次重叠', rows: [question, { ...question, turnId: T2 }] },
    { conflict: '同一步重复助手消息', rows: [question, assistantWithCall, assistantWithCall, matched] },
    { conflict: '配对后另有孤儿结果', rows: [question, assistantWithCall, matched, { ...matched, callId: 'C2' }] },
  ])('$conflict：不能静默选取一份历史发送', ({ rows }) => {
    const log = createMemoryLog()
    preset(log, rows)
    expect(buildContext(log.events, stepSnapshot(log.lastSeq)).ok).toBe(false)
  })

  it('结果对不上调用 → 阻止请求', () => {
    const log = createMemoryLog()
    preset(log, [
      question,
      assistantWithCall,
      { type: 'tool/result', ...baseTurn, stepId: 1, callId: 'C9', name: 'web_fetch', content: 'x', isError: false, durationMs: 1 },
    ])
    expect(buildContext(log.events, stepSnapshot(log.lastSeq)).ok).toBe(false)
  })

  it.each([
    ['其他会话', { sessionId: '55555555-5555-4555-8555-555555555555' }],
    ['其他轮次', { turnId: T2 }],
    ['其他工具', { name: 'other' }],
  ] as const)('%s 的同号结果不能填上当前调用', (_, other) => {
    const log = createMemoryLog()
    preset(log, [question, assistantWithCall])
    log.append({
      type: 'tool/result', ...baseTurn, stepId: 1, callId: 'C1', name: 'web_fetch',
      content: '不属于这一调用的内容', isError: false, durationMs: 1, ...other,
    })
    expect(buildContext(log.events, stepSnapshot(log.lastSeq)).ok).toBe(false)
  })

  it('重复声明不能复用同一份结果', () => {
    const log = createMemoryLog()
    const call = toolUse('C1', 'https://a.example')
    preset(log, [
      question,
      { ...assistantWithCall, message: { role: 'assistant', content: [call, call] } },
      { type: 'tool/result', ...baseTurn, stepId: 1, callId: 'C1', name: 'web_fetch', content: 'x', isError: false, durationMs: 1 },
    ])
    expect(buildContext(log.events, stepSnapshot(log.lastSeq)).ok).toBe(false)
  })

  it('重复结果 → 阻止请求', () => {
    const log = createMemoryLog()
    const result = { type: 'tool/result', ...baseTurn, stepId: 1, callId: 'C1', name: 'web_fetch', content: 'x', isError: false, durationMs: 1 }
    preset(log, [question, assistantWithCall, result, result])
    expect(buildContext(log.events, stepSnapshot(log.lastSeq)).ok).toBe(false)
  })

  it('正常配对 + 错误结果原样标 is_error（恢复补记的形态）', () => {
    const log = createMemoryLog()
    preset(log, [
      question,
      assistantWithCall,
      { type: 'tool/result', ...baseTurn, stepId: 1, callId: 'C1', name: 'web_fetch', content: 'not_started：进程中断时未执行', isError: true, durationMs: 0 },
    ])
    const built = buildContext(log.events, stepSnapshot(log.lastSeq))
    expect(built.ok).toBe(true)
    if (!built.ok) {return}
    const userMsg = built.input.messages[2]
    expect(userMsg).toMatchObject({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'C1', is_error: true }],
    })
  })

  it('多调用配对按调用顺序而非结果事件顺序', () => {
    const log = createMemoryLog()
    const twoCalls = {
      ...assistantWithCall,
      message: {
        role: 'assistant',
        content: [toolUse('C1', 'https://a.example'), toolUse('C2', 'https://b.example')],
      },
    }
    preset(log, [
      question,
      twoCalls,
      // 结果事件刻意乱序：C2 先于 C1 落账
      { type: 'tool/result', ...baseTurn, stepId: 1, callId: 'C2', name: 'web_fetch', content: '乙', isError: false, durationMs: 1 },
      { type: 'tool/result', ...baseTurn, stepId: 1, callId: 'C1', name: 'web_fetch', content: '甲', isError: false, durationMs: 1 },
    ])
    const built = buildContext(log.events, stepSnapshot(log.lastSeq))
    expect(built.ok).toBe(true)
    if (!built.ok) {return}
    const userMsg = built.input.messages[2] as { content: Array<{ tool_use_id: string; content: string }> }
    expect(userMsg.content.map((b) => [b.tool_use_id, b.content])).toEqual([
      ['C1', '甲'],
      ['C2', '乙'],
    ])
  })


  it('跨步骤复用同一 callId：两步独立配对互不串味（#27 验收①）', () => {
    const log = createMemoryLog()
    // 步 1 与步 2 都调 C1，各自有自己的结果——按 (步骤, 调用号) 配对
    preset(log, [
      question,
      assistantWithCall, // 步 1 调 C1
      { type: 'tool/result', ...baseTurn, stepId: 1, callId: 'C1', name: 'web_fetch', content: '步一结果', isError: false, durationMs: 1 },
      { ...assistantWithCall, stepId: 2 }, // 步 2 又调 C1
      { type: 'tool/result', ...baseTurn, stepId: 2, callId: 'C1', name: 'web_fetch', content: '步二结果', isError: false, durationMs: 1 },
    ])
    const built = buildContext(log.events, stepSnapshot(log.lastSeq))
    expect(built.ok).toBe(true)
    if (!built.ok) {return}
    // 两轮调用各自配对自己的结果：步 1 配「步一结果」，步 2 配「步二结果」
    const resultBlocks = built.input.messages
      .filter((m) => m.role === 'user' && Array.isArray(m.content))
      .flatMap((m) => (m.content as Array<{ type: string; content?: string }>))
      .filter((b) => b.type === 'tool_result')
      .map((b) => b.content)
    expect(resultBlocks).toEqual(['步一结果', '步二结果'])
  })

  it('跨步同号腐败检测：步 2 缺结果时，步 1 的结果不顶账——组装拒绝（#27 验收①）', () => {
    const log = createMemoryLog()
    preset(log, [
      question,
      assistantWithCall, // 步 1 调 C1 且有结果
      { type: 'tool/result', ...baseTurn, stepId: 1, callId: 'C1', name: 'web_fetch', content: '步一结果', isError: false, durationMs: 1 },
      { ...assistantWithCall, stepId: 2 }, // 步 2 又调 C1——没有结果（恢复没补的腐败现场）
    ])
    const built = buildContext(log.events, stepSnapshot(log.lastSeq))
    expect(built.ok).toBe(false) // 缺口必须显形：静默顶账会把「没做」当「做了」
  })

  it('孤立问题不回传：零产出的失败轮整个消失，成功轮不受影响', () => {
    const log = createMemoryLog()
    preset(log, [
      { type: 'turn/start', sessionId: S1, turnId: T1, input: '没来得及回答的问题' },
      { type: 'turn/end', sessionId: S1, turnId: T1, status: 'failed', error: { kind: 'network', message: 'x' } },
      { type: 'turn/start', sessionId: S1, turnId: T2, input: '后来的问题' },
    ])
    const snapshot = {
      seq: 99, ts: '', type: 'step/start', sessionId: S1, turnId: T2, stepId: 1,
      historyCutoffSeq: log.lastSeq, model: 'm', tools: [], options: {},
    } as Extract<SessionEvent, { type: 'step/start' }>
    const built = buildContext(log.events, snapshot)
    expect(built.ok).toBe(true)
    if (!built.ok) {return}
    expect(JSON.stringify(built.input.messages)).not.toContain('没来得及回答的问题')
    expect(built.input.messages).toEqual([{ role: 'user', content: '后来的问题' }])
  })
})

describe('历史过滤：未完成的回答不能变成下一轮上下文', () => {
  const first = { sessionId: S1, turnId: T1 }
  const second = { sessionId: S1, turnId: T2 }
  const stepSnap = (turnId: string, cutoff: number, stepId = 1): Extract<SessionEvent, { type: 'step/start' }> => ({
    type: 'step/start', seq: cutoff + 1, ts: '', sessionId: S1, turnId, stepId,
    model: 'm', historyCutoffSeq: cutoff, tools: [], options: {},
  })

  it.each(['interrupted', 'failed'] as const)('%s 无工具轮：问题和未交付回答一起排除', (status) => {
    const log = createMemoryLog()
    log.append({ type: 'turn/start', ...first, input: '第一个问题' })
    log.append(stepSnap(T1, log.lastSeq))
    log.append({
      type: 'assistant/message', ...first, stepId: 1, stopReason: status === 'failed' ? 'max_tokens' : 'end_turn',
      durationMs: 1, firstTextMs: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: '从未交付给用户的回答' }] },
    })
    log.append({
      type: 'turn/end', ...first, status,
      error: { kind: status === 'failed' ? 'invalid' : 'process_interrupted', message: 'x' },
    })
    log.append({ type: 'turn/start', ...second, input: '第二个问题' })
    const built = buildContext(log.events, stepSnap(T2, log.lastSeq))
    expect(built).toMatchObject({ ok: true, input: { messages: [{ role: 'user', content: '第二个问题' }] } })
  })

  it('保留完成轮、已配对的工具与原问题，排除中断前最后一条纯文本', () => {
    const log = createMemoryLog()
    const answer: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: '交付过的回答' }] }
    const call: AssistantMessage = { role: 'assistant', content: [toolUse('c1', 'u')] }
    const tool = { ...second, stepId: 1, callId: 'c1', name: 'web_fetch' }
    const third = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    log.append({ type: 'turn/start', ...first, input: '第一个问题' })
    log.append(stepSnap(T1, log.lastSeq))
    log.append({ type: 'assistant/message', ...first, stepId: 1, stopReason: 'end_turn', durationMs: 1, firstTextMs: 1, message: answer })
    log.append({ type: 'turn/end', ...first, status: 'completed', answer: '交付过的回答' })
    log.append({ type: 'turn/start', ...second, input: '带工具的问题' })
    log.append(stepSnap(T2, log.lastSeq))
    log.append({ type: 'assistant/message', ...second, stepId: 1, stopReason: 'tool_use', durationMs: 1, firstTextMs: null, message: call })
    log.append({ type: 'tool/start', ...tool, input: { url: 'u' } })
    log.append({ type: 'tool/result', ...tool, content: '工具事实结果', isError: false, durationMs: 1 })
    log.append(stepSnap(T2, log.lastSeq, 2))
    log.append({
      type: 'assistant/message', ...second, stepId: 2, stopReason: 'end_turn', durationMs: 1, firstTextMs: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: '未提交的总结' }] },
    })
    log.append({ type: 'turn/end', ...second, status: 'interrupted', error: { kind: 'process_interrupted', message: 'x' } })
    log.append({ type: 'turn/start', sessionId: S1, turnId: third, input: '第三个问题' })
    const built = buildContext(log.events, stepSnap(third, log.lastSeq))
    if (!built.ok) {throw new Error(built.reason)}
    expect(built.input.messages).toEqual([
      { role: 'user', content: '第一个问题' }, answer,
      { role: 'user', content: '带工具的问题' }, call,
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: '工具事实结果' }] },
      { role: 'user', content: '第三个问题' },
    ])
  })
})
