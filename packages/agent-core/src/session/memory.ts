// session/memory.ts - 内存会话日志：同一写入接口的最简单实现
// 只追加；seq 从 1 连续分配，落盘实现（B4）复用同一接口
import type { NewSessionEvent, SessionEvent } from './events.js'

export type SessionLog = {
  /** 追加一条事件，返回带 seq/ts 的完整形态 */
  append: (event: NewSessionEvent) => SessionEvent
  /** 当前最后一条的 seq；空日志为 0 */
  readonly lastSeq: number
  /** 只读视图，按 seq 有序 */
  readonly events: readonly SessionEvent[]
}

export function createMemoryLog(): SessionLog {
  const stored: SessionEvent[] = []
  return {
    append(event) {
      const full = {
        ...event,
        seq: stored.length + 1,
        ts: new Date().toISOString(),
      } as SessionEvent
      stored.push(full)
      return full
    },
    get lastSeq() {
      return stored.length
    },
    get events() {
      return stored
    },
  }
}
