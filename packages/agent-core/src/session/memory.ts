// session/memory.ts - 内存会话日志：同一写入接口的最简单实现
// 只追加；seq 从 1 连续分配。durability 语义在内存实现里是平凡的：
// 接受即持久（没有更深的存储层），sync 是即刻解决的 no-op——
// 这让测试可以用同一套门控逻辑跑 loop，而不需要真磁盘
import type { NewSessionEvent, SessionEvent } from './events.js'

/** 接收前拒绝提交的原因；接收后的错误由 Run 报告。 */
export class SubmitError extends Error {
  readonly reason: 'cancelled' | 'invalid' | 'storage' | 'untrusted_history' | 'unfinished_history'
  /** 最后核实的持久序号：只在确知时填写——未知不填 0（0 是有信息的值：什么都没存上） */
  readonly durableSeq?: number
  constructor(
    reason: SubmitError['reason'],
    message: string,
    options?: { cause?: unknown; durableSeq?: number },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'SubmitError'
    this.reason = reason
    if (options?.durableSeq !== undefined) {this.durableSeq = options.durableSeq}
  }
}

export type StoragePhase = 'open' | 'write' | 'fsync' | 'publish' | 'backup' | 'truncate' | 'close'

export class StorageError extends Error {
  /** 未读到可信历史时确认位置未知，不等于空日志的 0。 */
  readonly durableSeq?: number
  readonly phase?: StoragePhase
  constructor(message: string, durableSeq: number | undefined, options?: { cause?: unknown; phase?: StoragePhase }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'StorageError'
    if (durableSeq !== undefined) {this.durableSeq = durableSeq}
    if (options?.phase !== undefined) {this.phase = options.phase}
  }
}

export type SessionLog = {
  /** 未显式指定会话时可沿用的编号。空的内存日志或混合会话没有默认编号。 */
  readonly sessionId?: string
  /** 追加一条事件，返回带 seq/ts 的完整形态。
      注意：接受 ≠ 持久——持久化以 sync() 解决为准（#25 的核心语义）。
      存储进入失败态后追加会抛 StorageError：不补写虚假记录 */
  append: (event: NewSessionEvent) => SessionEvent
  /** 等待至此追加的全部事件真正持久化。失败抛 StorageError。
      纪律：sync 不感知取消信号——已发生事实的落账永远值得完成 */
  sync: () => Promise<void>
  /** 当前最后一条的 seq；空日志为 0 */
  readonly lastSeq: number
  /** 最后确认持久的 seq：只有它之前的记录保证在存储里。
      内存实现里恒等于 lastSeq */
  readonly durableSeq: number
  /** 闩锁的存储失败（含阶段与原始异常链）；未失败为 null。
      暴露给错误通道：上报链不依赖再访问存储（V9b） */
  readonly failure: StorageError | null
  /** 只读视图，按 seq 有序 */
  readonly events: readonly SessionEvent[]
}

export function createMemoryLog(): SessionLog {
  // 内存实现无失败态：接受即持久
  const stored: SessionEvent[] = []
  return {
    get sessionId() {
      const id = stored[0]?.sessionId
      return stored.every((event) => event.sessionId === id) ? id : undefined
    },
    append(event) {
      const full = {
        ...event,
        seq: stored.length + 1,
        ts: new Date().toISOString(),
      }
      stored.push(full)
      return full
    },
    async sync() {
      // 接受即持久：没有更深的存储层
    },
    get lastSeq() {
      return stored.length
    },
    get durableSeq() {
      return stored.length
    },
    get failure() {
      return null // 内存实现无失败态
    },
    get events() {
      return stored
    },
  }
}
