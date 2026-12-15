// loop.test.ts - loop 裁决测试：手写 ModelEvent 流 → AgentEvent
// 不碰 SSE、不碰网络：loop 只消费适配层契约，这正是"循环不解析原始 SSE"的形态
import { describe, expect, it } from 'vitest'
import type { AgentEvent } from '@tiny-agent/shared'
import { runLoop } from './loop.js'
import type { AssistantMessage, ModelEvent } from '../providers/types.js'

async function* eventsOf(list: ModelEvent[]): AsyncGenerator<ModelEvent, void, void> {
  for (const event of list) {yield event}
}

async function collect(events: ModelEvent[]): Promise<AgentEvent[]> {
  const out: AgentEvent[] = []
  for await (const event of runLoop(eventsOf(events))) {out.push(event)}
  return out
}

const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: '你好' }] }
const finish = (stopReason: string): ModelEvent => ({ type: 'finish', stopReason, message })

describe('runLoop 终界裁决', () => {
  it('end_turn：done 恰好一次，是最后一个事件', async () => {
    const events = await collect([
      { type: 'thinking_delta', text: '嗯' },
      { type: 'text_delta', text: '你好' },
      { type: 'usage', usage: { output_tokens: 10 } },
      finish('end_turn'),
    ])
    expect(events).toEqual([
      { type: 'thinking', text: '嗯' },
      { type: 'text', text: '你好' },
      { type: 'usage', usage: { output_tokens: 10 } },
      { type: 'done' },
    ])
  })

  it('tool_use：没有启用工具时明确报错，不发 done', async () => {
    const events = await collect([finish('tool_use')])
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: 'error', kind: 'invalid' })
    expect(events[0]).not.toMatchObject({ type: 'done' })
    if (events[0]?.type === 'error') {expect(events[0].message).toContain('工具') }
  })

  it('max_tokens：报长度上限，不发 done', async () => {
    const events = await collect([finish('max_tokens')])
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: 'error', kind: 'invalid' })
    if (events[0]?.type === 'error') {expect(events[0].message).toContain('长度') }
  })

  it('refusal：报拒答，不发 done', async () => {
    const events = await collect([finish('refusal')])
    expect(events[0]).toMatchObject({ type: 'error', kind: 'invalid' })
  })

  it('未知结束原因：报错，不发 done', async () => {
    const events = await collect([finish('pause_turn')])
    expect(events[0]).toMatchObject({ type: 'error', kind: 'invalid' })
    if (events[0]?.type === 'error') {expect(events[0].message).toContain('pause_turn') }
  })

  it('error 透传后结束，不发 done', async () => {
    const events = await collect([
      { type: 'text_delta', text: '半' },
      { type: 'error', kind: 'stream', message: 'upstream timeout' },
    ])
    expect(events).toEqual([
      { type: 'text', text: '半' },
      { type: 'error', kind: 'stream', message: 'upstream timeout' },
    ])
  })

  it('流耗尽却无 finish/error：按 interrupted 处理', async () => {
    const events = await collect([{ type: 'text_delta', text: '半' }])
    expect(events[events.length - 1]).toMatchObject({ type: 'error', kind: 'interrupted' })
  })
})
