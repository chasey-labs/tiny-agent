// deepseek.test.ts - 适配层行为测试：假 SSE 流 → ModelEvent
// 样本帧结构按真实抓取对齐（content_block 按 index 开闭、stop_reason 在 message_delta.delta）
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEEPSEEK_MODELS, streamDeepSeekAnthropic } from './deepseek.js'
import type { ModelEvent } from '../types.js'

const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
const blockStart = (index: number, block: unknown) =>
  frame('content_block_start', { type: 'content_block_start', index, content_block: block })
const delta = (index: number, d: unknown) =>
  frame('content_block_delta', { type: 'content_block_delta', index, delta: d })
const blockStop = (index: number) => frame('content_block_stop', { type: 'content_block_stop', index })
const messageDelta = (stopReason: string | null, usage?: unknown) =>
  frame('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: stopReason, stop_sequence: null },
    ...(usage !== undefined ? { usage } : {}),
  })
const MESSAGE_STOP = frame('message_stop', { type: 'message_stop' })

const thinkingBlock = (index: number) => blockStart(index, { type: 'thinking', thinking: '', signature: '' })
const textBlock = (index: number) => blockStart(index, { type: 'text', text: '' })
const toolBlock = (index: number, id: string, name: string) =>
  blockStart(index, { type: 'tool_use', id, name, input: {} })

/** 收集整个事件流；每次调用独立构造 Response（body 只能消费一次） */
async function collect(frames: string[]): Promise<ModelEvent[]> {
  const fetchImpl = async () => new Response(new TextEncoder().encode(frames.join('')), { status: 200 })
  const out: ModelEvent[] = []
  for await (const event of streamDeepSeekAnthropic(
    { model: 'x', messages: [], tools: [], options: {} },
    { apiKey: 'sk-test', fetchImpl }
  )) {
    out.push(event)
  }
  return out
}

const USAGE = { input_tokens: 10, output_tokens: 20 }

describe('streamDeepSeekAnthropic 块拼装与终界', () => {
  it('end_turn 正常流：finish 带完整消息，usage 在 finish 前', async () => {
    const events = await collect([
      thinkingBlock(0),
      delta(0, { type: 'thinking_delta', thinking: '嗯' }),
      delta(0, { type: 'signature_delta', signature: 'sig-abc' }),
      blockStop(0),
      textBlock(1),
      delta(1, { type: 'text_delta', text: '你好' }),
      blockStop(1),
      messageDelta('end_turn', USAGE),
      MESSAGE_STOP,
    ])

    expect(events.map((e) => e.type)).toEqual(['thinking_delta', 'text_delta', 'usage', 'finish'])
    const finish = events[events.length - 1]
    if (finish?.type !== 'finish') {throw new Error('最后应是 finish')}
    expect(finish.stopReason).toBe('end_turn')
    expect(finish.message).toEqual({
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: '嗯', signature: 'sig-abc' },
        { type: 'text', text: '你好' },
      ],
    })
  })

  it('签名不进上行事件流，只留在 finish 的消息里', async () => {
    const events = await collect([
      thinkingBlock(0),
      delta(0, { type: 'thinking_delta', thinking: '嗯' }),
      delta(0, { type: 'signature_delta', signature: 'sig-secret' }),
      blockStop(0),
      textBlock(1),
      delta(1, { type: 'text_delta', text: '好' }),
      blockStop(1),
      messageDelta('end_turn'),
      MESSAGE_STOP,
    ])

    const nonFinish = events.filter((e) => e.type !== 'finish')
    expect(JSON.stringify(nonFinish)).not.toContain('sig-secret')
    const finish = events[events.length - 1]
    if (finish?.type !== 'finish') {throw new Error('最后应是 finish')}
    expect(JSON.stringify(finish.message)).toContain('sig-secret')
  })

  it('两个工具调用的分片交错到达：调用号、顺序、参数不串', async () => {
    const events = await collect([
      textBlock(0),
      delta(0, { type: 'text_delta', text: '我先查一下' }),
      blockStop(0),
      toolBlock(1, 'call_A', 'web_fetch'),
      toolBlock(2, 'call_B', 'web_fetch'),
      delta(1, { type: 'input_json_delta', partial_json: '{"ur' }),
      delta(2, { type: 'input_json_delta', partial_json: '{"ur' }),
      delta(1, { type: 'input_json_delta', partial_json: 'l":"https://a.example"}' }),
      delta(2, { type: 'input_json_delta', partial_json: 'l":"https://b.example"}' }),
      blockStop(1),
      blockStop(2),
      messageDelta('tool_use', USAGE),
      MESSAGE_STOP,
    ])

    const finish = events[events.length - 1]
    if (finish?.type !== 'finish') {throw new Error('最后应是 finish')}
    expect(finish.stopReason).toBe('tool_use')
    expect(finish.message.content).toEqual([
      { type: 'text', text: '我先查一下' },
      { type: 'tool_use', id: 'call_A', name: 'web_fetch', input: { url: 'https://a.example' } },
      { type: 'tool_use', id: 'call_B', name: 'web_fetch', input: { url: 'https://b.example' } },
    ])
    // 参数分片不上行：事件流里没有任何 input_json 片段
    expect(JSON.stringify(events.filter((e) => e.type !== 'finish'))).not.toContain('partial_json')
  })

  it('工具参数为空串（无分片）按 {} 处理', async () => {
    const events = await collect([
      toolBlock(0, 'call_A', 'web_fetch'),
      blockStop(0),
      messageDelta('tool_use'),
      MESSAGE_STOP,
    ])
    const finish = events[events.length - 1]
    if (finish?.type !== 'finish') {throw new Error('最后应是 finish')}
    expect(finish.message.content[0]).toMatchObject({ input: {} })
  })

  it('max_tokens 原样透传给 loop 裁决，适配层不拒绝', async () => {
    const events = await collect([
      textBlock(0),
      delta(0, { type: 'text_delta', text: '半句' }),
      blockStop(0),
      messageDelta('max_tokens'),
      MESSAGE_STOP,
    ])
    const finish = events[events.length - 1]
    if (finish?.type !== 'finish') {throw new Error('最后应是 finish')}
    expect(finish.stopReason).toBe('max_tokens')
  })
})

describe('streamDeepSeekAnthropic 不自洽归一为 invalid，都不产出 finish', () => {
  const expectInvalid = async (frames: string[], match: RegExp) => {
    const events = await collect(frames)
    const last = events[events.length - 1]
    expect(last?.type).toBe('error')
    expect(last).toMatchObject({ kind: 'invalid' })
    if (last?.type === 'error') {expect(last.message).toMatch(match)}
    expect(events.some((e) => e.type === 'finish')).toBe(false)
  }

  it('缺失 stop_reason', async () => {
    await expectInvalid(
      [textBlock(0), delta(0, { type: 'text_delta', text: '好' }), blockStop(0), messageDelta(null), MESSAGE_STOP],
      /stop_reason/
    )
  })

  it('end_turn 但含工具调用（矛盾）', async () => {
    await expectInvalid(
      [toolBlock(0, 'call_A', 'web_fetch'), blockStop(0), messageDelta('end_turn'), MESSAGE_STOP],
      /end_turn/
    )
  })

  it('tool_use 但没有任何工具调用（矛盾）', async () => {
    await expectInvalid(
      [textBlock(0), delta(0, { type: 'text_delta', text: '好' }), blockStop(0), messageDelta('tool_use'), MESSAGE_STOP],
      /tool_use/
    )
  })

  it('工具参数是非法 JSON', async () => {
    await expectInvalid(
      [
        toolBlock(0, 'call_A', 'web_fetch'),
        delta(0, { type: 'input_json_delta', partial_json: '{"url": 这不是json' }),
        blockStop(0),
        messageDelta('tool_use'),
        MESSAGE_STOP,
      ],
      /JSON/
    )
  })

  it('工具调用 id 重复', async () => {
    await expectInvalid(
      [
        toolBlock(0, 'call_A', 'web_fetch'),
        toolBlock(1, 'call_A', 'web_fetch'),
        blockStop(0),
        blockStop(1),
        messageDelta('tool_use'),
        MESSAGE_STOP,
      ],
      /重复/
    )
  })

  it('message_stop 时仍有未关闭的块', async () => {
    await expectInvalid(
      [textBlock(0), delta(0, { type: 'text_delta', text: '好' }), messageDelta('end_turn'), MESSAGE_STOP],
      /未关闭/
    )
  })

  it('收到未开启块的增量', async () => {
    await expectInvalid(
      [delta(3, { type: 'text_delta', text: '好' }), MESSAGE_STOP],
      /未开启/
    )
  })
})

describe('streamDeepSeekAnthropic 不完整流', () => {
  it('工具参数已收齐但缺 message_stop：按中断，不产出 finish', async () => {
    const events = await collect([
      toolBlock(0, 'call_A', 'web_fetch'),
      delta(0, { type: 'input_json_delta', partial_json: '{"url":"https://a.example"}' }),
      blockStop(0),
      messageDelta('tool_use'),
      // 没有 MESSAGE_STOP，流直接结束
    ])
    const last = events[events.length - 1]
    expect(last).toMatchObject({ type: 'error', kind: 'interrupted' })
    expect(events.some((e) => e.type === 'finish')).toBe(false)
  })
})

describe('streamDeepSeekAnthropic context_limit 归一与协议转换', () => {
  it('上游明确说 prompt too long → kind=context_limit（HTTP 400 也一样归）', async () => {
    const fetchImpl = async () =>
      new Response(JSON.stringify({ error: { type: 'invalid_request_error', message: 'prompt is too long: 200000 tokens > 128000 maximum' } }), {
        status: 400,
      })
    const out: ModelEvent[] = []
    for await (const event of streamDeepSeekAnthropic(
      { model: 'x', messages: [], tools: [], options: {} },
      { apiKey: 'sk-test', fetchImpl }
    )) {
      out.push(event)
    }
    expect(out[0]).toMatchObject({ type: 'error', kind: 'context_limit', status: 400 })
  })

  it('同为 400 的普通参数错误 → 仍是 http，不误报 context_limit', async () => {
    const fetchImpl = async () =>
      new Response(JSON.stringify({ error: { type: 'invalid_request_error', message: 'max_tokens must be positive' } }), {
        status: 400,
      })
    const out: ModelEvent[] = []
    for await (const event of streamDeepSeekAnthropic(
      { model: 'x', messages: [], tools: [], options: {} },
      { apiKey: 'sk-test', fetchImpl }
    )) {
      out.push(event)
    }
    expect(out[0]).toMatchObject({ type: 'error', kind: 'http', status: 400 })
  })

  it('协议转换：options 展开、stream 强制 true、system/tools 摆位，不增删内容', async () => {
    let captured = ''
    const fetchImpl = async (_url: unknown, init?: { body?: unknown }) => {
      captured = String(init?.body ?? '')
      return new Response(new TextEncoder().encode('event: message_stop\ndata: {}\n\n'), { status: 200 })
    }
    const messages = [{ role: 'user' as const, content: '你好' }]
    for await (const _ of streamDeepSeekAnthropic(
      {
        model: 'deepseek-v4-flash',
        messages,
        system: 'sys',
        tools: [{ name: 'web_fetch' }],
        options: { max_tokens: 1000, thinking: { type: 'enabled' } },
      },
      { apiKey: 'sk-test', fetchImpl }
    )) {
      void _
    }
    const wire = JSON.parse(captured) as Record<string, unknown>
    expect(wire).toMatchObject({
      model: 'deepseek-v4-flash',
      messages,
      system: 'sys',
      tools: [{ name: 'web_fetch' }],
      max_tokens: 1000,
      stream: true,
    })
  })
})
describe('context_limit 检测边界（pi-ai 证据驱动）', () => {
  const errorResponse = (status: number, message: string) => async () =>
    new Response(JSON.stringify({ error: { type: 'invalid_request_error', message } }), { status })

  async function firstEvent(fetchImpl: () => Promise<Response>): Promise<ModelEvent | undefined> {
    const out: ModelEvent[] = []
    for await (const event of streamDeepSeekAnthropic(
      { model: 'x', messages: [], tools: [], options: {} },
      { apiKey: 'sk-test', fetchImpl }
    )) {
      out.push(event)
    }
    return out[0]
  }

  it('HTTP 413 无论消息内容都是 context_limit（字节超限与 token 超窗同族）', async () => {
    const event = await firstEvent(errorResponse(413, 'Request Entity Too Large'))
    expect(event).toMatchObject({ type: 'error', kind: 'context_limit', status: 413 })
  })

  it('限流的「Too many tokens」不误报为超窗（pi 证据：Bedrock 限流同款措辞）', async () => {
    const event = await firstEvent(errorResponse(429, 'Too many tokens, please wait before trying again'))
    expect(event).toMatchObject({ type: 'error', kind: 'http' })
  })
})

describe('DEEPSEEK_MODELS 模型目录', () => {
  it('flash 与 pro 都在册，窗口为实测的 1 Mi token', () => {
    expect(DEEPSEEK_MODELS['deepseek-flash']).toMatchObject({ contextWindow: 1048576, maxOutputTokens: 393216 })
    expect(DEEPSEEK_MODELS['deepseek-v4-pro']).toMatchObject({ contextWindow: 1048576 })
  })
})
describe('方言/厂商分层机械检验', () => {
  it('api/ 目录（方言层）不出现任何厂商名', () => {
    const apiDir = join(import.meta.dirname, '..', 'api')
    const files = readdirSync(apiDir, { recursive: true, encoding: 'utf8' }).filter(
      (f) => f.endsWith('.ts') && !f.endsWith('.test.ts')
    )
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) {
      const src = readFileSync(join(apiDir, file), 'utf8').toLowerCase()
      expect(src).not.toContain('deepseek')
    }
  })

  it('厂商层 slim：deepseek.ts 不认识 SSE/块拼装等协议词汇', () => {
    const src = readFileSync(join(import.meta.dirname, 'deepseek.ts'), 'utf8')
    // 协议解析的证据词汇出现在厂商层即分层泄漏
    for (const word of ['SseParser', 'MessageAssembler', 'content_block', 'stop_reason', 'input_json_delta']) {
      expect(src).not.toContain(word)
    }
  })
})
