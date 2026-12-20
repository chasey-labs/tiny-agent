// session/controllable.ts - 测试支持：可控同步日志 + 有限轮询
// 「未同步则不前进」的唯一确定性测法——allow(n) 放行 n 次后挂起，
// 挂起中的 sync 由 resume/failAt 改变结局。比 sleep 碰运气可靠：时序精确掌控
import { createMemoryLog, StorageError, type SessionLog } from './memory.js'

export type SyncControl = {
  log: SessionLog
  syncCount: () => number
  /** 再放行 n 次 sync，之后挂起；挂起中的 sync 由 resume 放行 */
  allow: (n: number) => void
  resume: () => void
  /** 让后续（含挂起中的）sync 失败，携带指定的 durableSeq */
  failAt: (durableSeq: number) => void
}

export function createControllableLog(): SyncControl {
  const inner = createMemoryLog()
  let count = 0
  let passes = Infinity // 剩余放行次数：每次 sync 消耗 1，归零则挂起
  let failure: StorageError | null = null
  let durable = 0 // 已确认持久的 seq：只在 sync 成功时追平 lastSeq——内存 durableSeq 恒等于
  // lastSeq 是平凡实现，模拟真实存储必须让失败前的确认界冻住，否则
  // 「写了但没存上」的场景（turn/end sync 失败）在测试里根本不存在
  const waiters: (() => void)[] = []
  const wake = (): void => {
    for (const w of waiters.splice(0)) {w()}
  }
  const log: SessionLog = {
    get sessionId() {return inner.sessionId},
    append: (e) => inner.append(e),
    get lastSeq() {
      return inner.lastSeq
    },
    get durableSeq() {
      return durable
    },
    get events() {
      return inner.events
    },
    get failure() {
      return failure
    },
    async sync() {
      count++
      for (;;) {
        if (failure) {throw failure}
        if (passes > 0) {
          passes--
          durable = inner.lastSeq // sync 成功 = 至此追加的全部确认持久
          return
        }
        await new Promise<void>((resolve) => {
          waiters.push(resolve)
        })
      }
    },
  }
  return {
    log,
    syncCount: () => count,
    allow: (n) => {
      passes = n
      wake() // 唤醒已挂起的 sync 重估——「再放行 n 次」的语义
    },
    resume: () => {
      passes = Infinity
      wake()
    },
    failAt: (durableSeq) => {
      failure = new StorageError('磁盘满了', durableSeq)
      wake()
    },
  }
}

/** 等条件成立的有限轮询（0ms macrotask 冲洗，非 sleep 等待） */
export async function until(cond: () => boolean, spins = 200): Promise<void> {
  for (let i = 0; i < spins && !cond(); i++) {
    await new Promise((r) => setTimeout(r, 0))
  }
  if (!cond()) {throw new Error('until 条件超时')}
}
