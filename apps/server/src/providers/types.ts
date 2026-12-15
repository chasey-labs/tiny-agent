// providers/types.ts - ModelEvent：provider 无关的模型事件，适配层的输出、loop 的输入
// 任何 provider 都能映射进来的最小公倍数；provider 私有知识（signature、ping、[DONE] 有无）不许漏进来
export type ModelEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_delta'; text: string }
  /** 累计值语义由适配层归一：loop 拿到的永远是全轮累计 */
  | { type: 'usage'; usage: unknown }
  /** provider 层正常终界（DeepSeek 的 message_stop 归一成它） */
  | { type: 'finish' }
  | {
      type: 'error'
      kind: 'http' | 'stream' | 'interrupted' | 'network'
      message: string
      status?: number
    }
