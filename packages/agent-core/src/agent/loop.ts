// agent/loop.ts - Agent loop：ModelEvent → AgentEvent
// v0.1 直通翻译：无工具执行，但缝已留好——未来工具调用在这里插入
// tool_started / tool_output / tool_finished，UI 协议不变。
// 本文件（乃至整个 agent/ 目录）不许出现任何 provider 名：归一化方向的机械检验。
import type { AgentEvent } from '@tiny-agent/shared'
import type { ModelEvent } from '../providers/types.js'

/**
 * 直通 loop：逐个翻译 ModelEvent。
 * finish → 补 done（UI 的唯一完整终界）；error → 透传后结束（不发 done，即不完整）。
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
        yield { type: 'done' }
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
