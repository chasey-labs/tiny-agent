// providers/types.ts - ModelEvent：provider 无关的模型事件，适配层的输出、loop 的输入
// 任何 provider 都能映射进来的最小公倍数；provider 私有知识（ping、[DONE] 有无）不许漏进来
// 例外是 AssistantMessage：签名等 provider 私有字段可以存在里面——它由适配层写出、适配层读回，
// loop 只原样持有和回传，不解读内部，所以不构成泄漏

/** 助手消息的内容块。思考签名供多轮回传，绝不进 UI */
export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string; signature?: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }

/** 完整助手消息：finish 时由适配层拼好，loop 存入历史并在下一次请求原样回传 */
export type AssistantMessage = {
  role: 'assistant'
  content: ContentBlock[]
}

export type ModelEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_delta'; text: string }
  /** 累计值语义由适配层归一：loop 拿到的永远是全轮累计 */
  | { type: 'usage'; usage: unknown }
  /**
   * provider 层正常终界（DeepSeek 的 message_stop 归一成它）。
   * stopReason 原样透传（end_turn/tool_use/max_tokens/…）——
   * 适配层只保证协议自洽，"算不算成功回答"是 loop 的裁决
   */
  | {
      type: 'finish'
      stopReason: string
      message: AssistantMessage
    }
  | {
      type: 'error'
      /** http=流开始前非 200；stream=上游错误帧；interrupted=流不完整；network=上游不可达；invalid=内容或协议不自洽 */
      kind: 'http' | 'stream' | 'interrupted' | 'network' | 'invalid'
      message: string
      status?: number
    }
