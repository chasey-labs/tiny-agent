// openai-completions.test.ts - OpenAI 方言行为测试
// 证据出处：2026-01 对 deepseek-flash 的 OpenAI 兼容端点裸 curl 抓取
// （/chat/completions + Bearer；reasoning_content 思考分相、tool_calls 首帧 id+name
// 后续纯 arguments 分片、finish_reason 与 usage 同帧、[DONE] 终界均来自实测）。
// 样本帧结构按真实抓取对齐：
//   data-only 帧、delta.content/reasoning_content 互斥分相、tool_calls 首帧带 id+name 后续纯分片、
//   finish_reason 与 usage 同帧、[DONE] 哨兵终界
import { describe, expect, it } from 'vitest'
import { streamOpenAiCompletions, toOpenAiWireMessages } from './openai-completions.js'
import type { ModelEvent, ModelInput } from '../types.js'

const chunk = (delta: Record<string, unknown>, finishReason?: string, usage?: unknown): string =>
  `data: ${JSON.stringify({
    id: 'x', object: 'chat.completion.chunk', created: 1, model: 'm',
    choices: [{ index: 0, delta, logprobs: null, finish_reason: finishReason ?? null }],
    usage: usage ?? null,
  })}\n\n`

const DONE = 'data: [DONE]\n\n'
const INPUT: ModelInput = { model: 'm', messages: [{ role: 'user', content: 'hi' }], tools: [], options: {} }
const ENDPOINT = { url: 'https://x.test/chat/completions', headers: { authorization: 'Bearer k' } }

async function collect(frames: string[]): Promise<ModelEvent[]> {
  const fetchImpl = async () => new Response(new TextEncoder().encode(frames.join('')), { status: 200 })
  const out: ModelEvent[] = []
  for await (const event of streamOpenAiCompletions(INPUT, ENDPOINT, { fetchImpl })) {out.push(event)}
  return out
}

describe('streamOpenAiCompletions 文本与思考', () => {
  it('思考增量→thinking_delta、正文增量→text_delta、finish 同帧 usage、stop 归一 end_turn', async () => {
    const usage = { prompt_tokens: 32, completion_tokens: 40, total_tokens: 72, prompt_tokens_details: { cached_tokens: 16 } }
    const events = await collect([
      chunk({ role: 'assistant', content: null, reasoning_content: '' }),
      chunk({ content: null, reasoning_content: '我们需要' }),
      chunk({ content: null, reasoning_content: '回答' }),
      chunk({ content: '好', reasoning_content: null }),
      chunk({ content: '。', reasoning_content: null }),
      chunk({ content: '', reasoning_content: null }, 'stop', usage),
      DONE,
    ])

    expect(events.filter((e) => e.type === 'thinking_delta').map((e) => (e as { text: string }).text)).toEqual(['我们需要', '回答'])
    expect(events.filter((e) => e.type === 'text_delta').map((e) => (e as { text: string }).text)).toEqual(['好', '。'])
    const finish = events.find((e) => e.type === 'finish')
    expect(finish).toMatchObject({ stopReason: 'end_turn' })
    // 完整消息：thinking 块在前（无签名——方言没有这个概念），text 块在后
    if (finish?.type !== 'finish') {throw new Error('unreachable')}
    expect(finish.message.content).toEqual([
      { type: 'thinking', thinking: '我们需要回答' },
      { type: 'text', text: '好。' },
    ])
    // usage 在 finish 之前上行
    const kinds = events.map((e) => e.type)
    expect(kinds.indexOf('usage')).toBeLessThan(kinds.indexOf('finish'))
    expect(events.find((e) => e.type === 'usage')).toMatchObject({ usage })
  })

  it('length 归一为 max_tokens，content_filter 归一为 refusal', async () => {
    const usage = { prompt_tokens: 1 }
    const truncated = await collect([chunk({ content: '半句' }, 'length', usage), DONE])
    expect(truncated.find((e) => e.type === 'finish')).toMatchObject({ stopReason: 'max_tokens' })
    const refused = await collect([chunk({ content: '' }, 'content_filter', usage), DONE])
    expect(refused.find((e) => e.type === 'finish')).toMatchObject({ stopReason: 'refusal' })
  })
})

describe('streamOpenAiCompletions 工具调用', () => {
  const toolFrames = (): string[] => [
    chunk({ content: null, reasoning_content: '要用工具' }),
    chunk({ tool_calls: [{ index: 0, id: 'call_00_abc', type: 'function', function: { name: 'web_fetch', arguments: '' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '{"' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: 'url' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '": "https://a.example"' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '}' } }] }),
    chunk({ content: '' }, 'tool_calls', { prompt_tokens: 296, completion_tokens: 59 }),
    DONE,
  ]

  it('首帧 id+name、分片按 index 拼接、finish(tool_use) 参数解析完整', async () => {
    const events = await collect(toolFrames())
    const finish = events.find((e) => e.type === 'finish')
    expect(finish).toMatchObject({ stopReason: 'tool_use' })
    if (finish?.type !== 'finish') {throw new Error('unreachable')}
    const toolUse = finish.message.content.find((b) => b.type === 'tool_use')
    expect(toolUse).toEqual({ type: 'tool_use', id: 'call_00_abc', name: 'web_fetch', input: { url: 'https://a.example' } })
    // 分片从不上行：参数齐了之前没有任何工具相关事件
    expect(events.every((e) => e.type === 'thinking_delta' || e.type === 'usage' || e.type === 'finish')).toBe(true)
  })

  it('非法 JSON 参数 → error(invalid) 且无 finish', async () => {
    const frames = toolFrames()
    frames[4] = chunk({ tool_calls: [{ index: 0, function: { arguments: '": 非法' } }] })
    const events = await collect(frames)
    expect(events.find((e) => e.type === 'error')).toMatchObject({ kind: 'invalid' })
    expect(events.some((e) => e.type === 'finish')).toBe(false)
  })

  it('finish_reason 与内容矛盾 → invalid（stop 却带工具调用）', async () => {
    const frames = toolFrames()
    frames[frames.length - 2] = chunk({ content: '' }, 'stop', { prompt_tokens: 1 })
    const events = await collect(frames)
    expect(events.find((e) => e.type === 'error')).toMatchObject({ kind: 'invalid' })
  })

  it('没有 finish_reason 流就没了 → interrupted（哪怕参数收齐、[DONE] 出现）', async () => {
    const frames = toolFrames()
    frames.splice(frames.length - 2, 1) // 去掉 finish 帧但保留 [DONE]
    const events = await collect(frames)
    expect(events.find((e) => e.type === 'error')).toMatchObject({ kind: 'interrupted' })
    expect(events.some((e) => e.type === 'finish')).toBe(false)
  })

  it('同一 index 的 id 矛盾 → invalid', async () => {
    const frames = toolFrames()
    frames.splice(2, 0, chunk({ tool_calls: [{ index: 0, id: 'call_DIFFERENT', function: { arguments: '' } }] }))
    const events = await collect(frames)
    expect(events.find((e) => e.type === 'error')).toMatchObject({ kind: 'invalid' })
  })
})

describe('streamOpenAiCompletions 死法归一', () => {
  it('非 200 → http；明确超窗措辞 → context_limit；413 → context_limit', async () => {
    const errBody = (msg: string) => JSON.stringify({ error: { type: 'invalid_request_error', message: msg } })
    const run = async (status: number, body: string) => {
      const fetchImpl = async () => new Response(body, { status })
      const out: ModelEvent[] = []
      for await (const e of streamOpenAiCompletions(INPUT, ENDPOINT, { fetchImpl })) {out.push(e)}
      return out[0]
    }
    expect(await run(400, errBody('max_tokens must be positive'))).toMatchObject({ kind: 'http' })
    expect(await run(400, errBody('prompt is too long: 9 tokens > 8 maximum'))).toMatchObject({ kind: 'context_limit' })
    expect(await run(413, errBody('whatever'))).toMatchObject({ kind: 'context_limit' })
  })
})

describe('toOpenAiWireMessages 输入转换', () => {
  it('system 摆首条、tool_result 拆独立 tool 消息、assistant tool_use 转 tool_calls、thinking 不上行', () => {
    const wire = toOpenAiWireMessages({
      model: 'm',
      system: '你是助手',
      messages: [
        { role: 'user', content: '抓一下' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '应该用工具' },
            { type: 'text', text: '我来抓' },
            { type: 'tool_use', id: 'C1', name: 'web_fetch', input: { url: 'https://a.example' } },
          ],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'C1', content: '网页正文', is_error: true }] },
        { role: 'user', content: '继续' },
      ],
      tools: [],
      options: {},
    })

    expect(wire[0]).toEqual({ role: 'system', content: '你是助手' })
    expect(wire[1]).toEqual({ role: 'user', content: '抓一下' })
    // assistant：思考不上行；tool_use 转 tool_calls 数组，arguments 重序列化
    expect(wire[2]).toEqual({
      role: 'assistant',
      content: '我来抓',
      tool_calls: [{ id: 'C1', type: 'function', function: { name: 'web_fetch', arguments: '{"url":"https://a.example"}' } }],
    })
    expect(JSON.stringify(wire[2])).not.toContain('应该用工具')
    // tool_result 拆成独立 role:tool 消息；is_error 不发明字段（协议没有）
    expect(wire[3]).toEqual({ role: 'tool', tool_call_id: 'C1', content: '网页正文' })
    expect(wire[4]).toEqual({ role: 'user', content: '继续' })
  })
})
describe('toOpenAiWireTools 工具声明转换（真机 422 取证：missing field type）', () => {
  it('anthropic 规范形重包装为 function 形态，parameters 取自 input_schema', async () => {
    let captured = ''
    const fetchImpl = async (_url: unknown, init?: { body?: unknown }) => {
      captured = String(init?.body ?? '')
      return new Response(new TextEncoder().encode('data: [DONE]\n\n'), { status: 200 })
    }
    for await (const _ of streamOpenAiCompletions(
      {
        model: 'm',
        messages: [],
        tools: [{ name: 'web_fetch', description: '抓取', input_schema: { type: 'object', properties: { url: { type: 'string' } } } }],
        options: {},
      },
      ENDPOINT,
      { fetchImpl }
    )) {
      void _
    }
    const wire = JSON.parse(captured) as { tools: unknown[] }
    expect(wire.tools).toEqual([
      { type: 'function', function: { name: 'web_fetch', description: '抓取', parameters: { type: 'object', properties: { url: { type: 'string' } } } } },
    ])
  })
})
