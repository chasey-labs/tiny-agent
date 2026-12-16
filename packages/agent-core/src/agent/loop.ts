// agent/loop.ts - Agent loop：ModelEvent → AgentEvent
// v0.1 直通翻译 + 终界裁决：finish 只代表"一次模型请求结束"，
// 算不算成功回答由 stopReason 决定。工具执行未来在这里插入——
// finish(tool_use) 将是执行入口而不是错误，UI 协议不变。
// 本文件（乃至整个 agent/ 目录）不许出现任何 provider 名：归一化方向的机械检验。
import type { AgentEvent } from '@tiny-agent/shared'
import type { ModelEvent } from '../providers/types.js'

const invalid = (message: string): AgentEvent => ({ type: 'error', kind: 'invalid', message })

/**
 * 直通 loop：逐个翻译 ModelEvent，finish 时按 stopReason 裁决。
 * end_turn → done（UI 唯一完整终界）；其余 → 明确报错，都不发 done。
 */
export async function* runLoop(
  modelEvents: AsyncGenerator<ModelEvent, void, void>
): AsyncGenerator<AgentEvent, void, void> {
  for await (const event of modelEvents) {
    switch (event.type) {
      case 'text_delta':
        yield { type: 'text', text: event.text }
        break
      case 'thinking_delta':
        yield { type: 'thinking', text: event.text }
        break
      case 'usage':
        yield { type: 'usage', usage: event.usage }
        break
      case 'finish':
        yield* judgeFinish(event.stopReason)
        return
      case 'error':
        yield {
          type: 'error',
          kind: event.kind,
          message: event.message,
          ...(event.status !== undefined ? { status: event.status } : {}),
        }
        return
    }
  }
  // modelEvents 耗尽却既没有 finish 也没有 error——适配层契约被破坏，按不完整处理
  yield { type: 'error', kind: 'interrupted', message: '模型事件流不完整结束' }
}

/** turn 语义裁决：只有 end_turn 是成功回答。工具执行接入后 tool_use 分支改为执行入口 */
function* judgeFinish(stopReason: string): Generator<AgentEvent, void, void> {
  switch (stopReason) {
    case 'end_turn':
      yield { type: 'done' }
      return
    case 'tool_use':
      yield invalid('模型要求调用工具，但本轮没有启用任何工具')
      return
    case 'max_tokens':
      yield invalid('回复达到长度上限')
      return
    case 'refusal':
      yield invalid('模型拒绝回答')
      return
    default:
      yield invalid(`未知结束原因：${stopReason}`)
      return
  }
}
