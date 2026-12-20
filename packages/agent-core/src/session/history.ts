// session/history.ts - 投影：同一份事件记录 → 用户可见历史
// 铁律在投影层执行：思考签名、鉴权信息不出现在视图里；半截流式文字不是答案
import type { ContentBlock } from '@tiny-agent/provider/types'
import type { SessionEvent } from './events.js'

export type HistoryItem =
  | { kind: 'thinking'; stepId: number; text: string }
  | { kind: 'text'; stepId: number; text: string }
  | {
      kind: 'tool'
      stepId: number
      callId: string
      name: string
      input: unknown
      status: 'running' | 'done' | 'error'
      output?: string
    }

export type TurnUsage = { inputTokens: number; outputTokens: number }

export type TurnView = {
  turnId: string
  question: string
  items: HistoryItem[]
  status: 'running' | 'completed' | 'failed' | 'interrupted'
  /** 完成状态与答案同属一条记录；只有 completed 才有 */
  answer?: string
  usage?: TurnUsage
}

/** DeepSeek 用量口径：输入 = input + cache_read + cache_creation；输出不重复加思考（output 已含） */
function accumulateUsage(acc: TurnUsage, usage: unknown): void {
  if (typeof usage !== 'object' || usage === null) {return}
  const u = usage as Record<string, unknown>
  const num = (key: string) => (typeof u[key] === 'number' ? (u[key] as number) : 0)
  acc.inputTokens += num('input_tokens') + num('cache_read_input_tokens') + num('cache_creation_input_tokens')
  acc.outputTokens += num('output_tokens')
}

const textOf = (content: ContentBlock[], type: 'text' | 'thinking'): string =>
  content
    .filter((b): b is Extract<ContentBlock, { type: typeof type }> => b.type === type)
    .map((b) => (type === 'text' ? (b as { text: string }).text : (b as { thinking: string }).thinking))
    .join('')

/**
 * 折叠事件为逐轮视图。纯函数：不请求模型或工具，不改写事件。
 * 未完成的对（tool/start 无 result）保持 running——恢复逻辑（B6）会补终态，投影不猜测。
 */
export function projectHistory(events: readonly SessionEvent[]): TurnView[] {
  const turns: TurnView[] = []
  let current: TurnView | undefined
  /** (stepId, callId) → 卡片：跨步复用同一 callId 是合法协议行为（provider 每步重新编号），
      裸 callId 键会让步 2 的补缺结果命中步 1 的卡——成功被覆盖成错误（P2-history） */
  const cards = new Map<string, Extract<HistoryItem, { kind: 'tool' }>>()
  const keyOf = (stepId: number, callId: string) => `${stepId}/${callId}`

  for (const event of events) {
    switch (event.type) {
      case 'turn/start': {
        current = {
          turnId: event.turnId,
          question: event.input,
          items: [],
          status: 'running',
        }
        turns.push(current)
        cards.clear()
        break
      }
      case 'assistant/message': {
        if (!current) {break}
        const thinking = textOf(event.message.content, 'thinking')
        const text = textOf(event.message.content, 'text')
        if (thinking !== '') {current.items.push({ kind: 'thinking', stepId: event.stepId, text: thinking })}
        if (text !== '') {current.items.push({ kind: 'text', stepId: event.stepId, text })}
        if (event.usage !== undefined) {
          current.usage = current.usage ?? { inputTokens: 0, outputTokens: 0 }
          accumulateUsage(current.usage, event.usage)
        }
        break
      }
      case 'tool/start': {
        if (!current) {break}
        const card: Extract<HistoryItem, { kind: 'tool' }> = {
          kind: 'tool',
          stepId: event.stepId,
          callId: event.callId,
          name: event.name,
          input: event.input,
          status: 'running',
        }
        cards.set(keyOf(event.stepId, event.callId), card)
        current.items.push(card)
        break
      }
      case 'tool/result': {
        if (!current) {break}
        const card = cards.get(keyOf(event.stepId, event.callId))
        if (card) {
          card.status = event.isError ? 'error' : 'done'
          card.output = event.content
        } else {
          // 整批校验失败的回传：从未执行（没有 start），但文本对模型可见，必须在视图里
          const orphan: Extract<HistoryItem, { kind: 'tool' }> = {
            kind: 'tool',
            stepId: event.stepId,
            callId: event.callId,
            name: event.name,
            input: undefined,
            status: event.isError ? 'error' : 'done',
            output: event.content,
          }
          current.items.push(orphan)
          cards.set(keyOf(event.stepId, event.callId), orphan)
        }
        break
      }
      case 'turn/end': {
        if (!current) {break}
        current.status = event.status
        if (event.answer !== undefined) {current.answer = event.answer}
        break
      }
      case 'step/start':
        break // 快照是给 #36 组装器的，不进用户视图
    }
  }
  return turns
}
