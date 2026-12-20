// agent/run-turn.ts - runTurn：一轮的生命周期拥有者
// 与 runLoop 的关系：loop 是步骤机制（拉取式 generator），runTurn 是轮次生命周期——
//   · eager：调用即启动，不依赖任何消费者拉取（「入口不展示任何事件也能跑完」）
//   · 每轮一个独立 AbortController：cancel() 只影响本轮，会话间互不串扰
//   · 事件分接：缓冲回放 + 实时，晚订阅不丢、先取消后订阅也不漏
//   · 内存快照：phase/stepId/callId/stopRequestedAt——取消期间仍能定位原步骤
// 持久化恢复（B6）之前快照只在内存；它是 runTurn 的公开事实，不是私有黑盒。
import type { AgentEvent } from '@tiny-agent/shared'
import { createMemoryLog, StorageError, type SessionLog } from '../session/memory.js'
import { defaultSessionId, runLoop, type LoopDeps } from './loop.js'

/** 内存快照：取消/恢复期间定位本轮在哪。phase 词汇与 loop 的通报对齐 */
export type TurnSnapshot = {
  /** starting=启动未发请求；model_request=等模型响应；executing_tool=等工具退出；settled=已终局 */
  phase: 'starting' | 'model_request' | 'executing_tool' | 'settled'
  stepId?: number
  /** executing_tool 期间的调用号——等工具退出时能定位是哪一项 */
  callId?: string
  /** 首次受理停止的时刻（ISO）。重复停止不覆盖——计时从用户真实意图起算 */
  stopRequestedAt?: string
}

/** 终局裁决：本轮 turn/end 记录的投影（日志是真相，outcome 不是第二份事实）。
    storage_error 是独立终态而非一种 failed：系统没能持久化，轮次本身未表态——
    它携带最后确认的 durableSeq，供调用方判断哪些记录肯定还在 */
export type TurnOutcome =
  | { status: 'completed'; answer: string }
  | { status: 'failed'; kind: string; message: string }
  | { status: 'interrupted'; kind: string; message: string }
  | { status: 'storage_error'; durableSeq: number; message: string; cause?: StorageError }

export type TurnHandle = {
  /** 事件分接：缓冲回放 + 实时。单消费者——多订阅是 C 组订阅接口的事 */
  events: AsyncGenerator<AgentEvent, void, void>
  /** 请求取消本轮：幂等。首次受理记 stopRequestedAt 并 abort 本轮控制器 */
  cancel: () => void
  /** 接收确证（#26）：首次 sync 成功（turn/start 确认持久）即解决；
      轮次终结都未被接收则拒绝——未接收 ⟹ 模型零调用、工具零执行（#25 门控保证），
      同号重验安全。调用方不必等接收才能拿句柄取消：取消先于接收完成是合法时序 */
  accepted: Promise<void>
  /** 终局裁决：pump 结束后从日志投影得出——只认本轮（turnId）且已确认持久（≤durableSeq）的终态 */
  outcome: Promise<TurnOutcome>
  /** 当前内存快照 */
  snapshot: () => TurnSnapshot
  /** 本轮日志（与多轮连续性同一机制：调用方持有可跨轮复用） */
  readonly log: SessionLog
  readonly sessionId: string
  readonly turnId: string
}

/**
 * 事件分接器：缓冲全部事件直到关闭。
 * 晚订阅的消费者从缓冲回放——「先取消后订阅也不漏」的结构保证。
 * v1 接受整轮缓冲（轮次短、事件小）；背压裁剪是性能票的事。
 */
class EventTap {
  private readonly buffer: AgentEvent[] = []
  private waiters: (() => void)[] = []
  private closed = false

  push(event: AgentEvent): void {
    this.buffer.push(event)
    for (const wake of this.waiters.splice(0)) {wake()}
  }

  close(): void {
    this.closed = true
    for (const wake of this.waiters.splice(0)) {wake()}
  }

  async *iterate(): AsyncGenerator<AgentEvent, void, void> {
    for (let cursor = 0; ; ) {
      while (cursor < this.buffer.length) {
        yield this.buffer[cursor]
        cursor++
      }
      if (this.closed) {return}
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve)
      })
    }
  }
}

/**
 * 启动一轮：立即执行（eager），返回句柄。
 * deps.signal（若有）是外部取消来源（如客户端断连），与 cancel() 等效联动——
 * 它 abort 的是本轮控制器，触发的是同一套取消收官，不是绕过语义的强拆。
 *
 * 时序事实（探针实证，勿靠直觉）：async generator 的首次推进是同步的——
 * 本函数返回前 loop 首段已同步执行到第一个 await（通常意味着第一步请求已发出）。
 * 推论一：「cancel 先于启动」结构上不存在，最早的取消落在第一请求在飞时——
 *   保证不是「请求 0 次」而是「取消不漏接、后续调用 0 次」。
 * 推论二：构造时已 aborted 的外部信号仍能做到 0 请求——联动 cancel 在 pump
 *   启动前执行，步顶停点在首次同步推进中就收口。
 */
export function runTurn(deps: LoopDeps): TurnHandle {
  const controller = new AbortController()
  const tap = new EventTap()
  const log = deps.log ?? createMemoryLog()
  // 编号在 runTurn 层钉死而不是留给 loop 自配：outcome 投影与接收确证都要按它过滤
  const sid = deps.sessionId ?? defaultSessionId(log)
  if (sid === undefined) {throw new TypeError('日志没有唯一会话，请显式指定 sessionId')}
  const tid = deps.turnId ?? crypto.randomUUID()

  // 接收确证：onAccepted 由 loop 在首次 sync 成功处同步触发——
  // 那是 turn/start 确认持久的唯一确证位置。轮次终结仍未触发则拒绝：
  // 未接收 ⟹ 零副作用（#25 门控顺序的推论），同号重验/重试天然安全。
  // noop catch 常驻：不消费 accepted 的调用方（如直跑 runTurn 的壳）不该被 unhandled rejection 误伤
  let wasAccepted = false
  let acceptResolve!: () => void
  let acceptReject!: (err: Error) => void
  const accepted = new Promise<void>((resolve, reject) => {
    acceptResolve = resolve
    acceptReject = reject
  })
  accepted.catch(() => {})

  const state: TurnSnapshot = { phase: 'starting' }

  const cancel = (): void => {
    if (controller.signal.aborted) {return} // 幂等：重复停止不重置计时
    state.stopRequestedAt = new Date().toISOString()
    controller.abort()
  }

  // 外部信号联动：客户端断连等效于请求取消（走同一套收官，语义无旁路）
  if (deps.signal !== undefined) {
    if (deps.signal.aborted) {
      cancel()
    } else {
      deps.signal.addEventListener('abort', cancel, { once: true })
    }
  }

  // eager pump：调用即启动。pump 的唯一职责是驱动 loop 并把事件搬进分接器——
  // 取消收官（配平/落账）的全部逻辑在 loop 内，这里不复制第二份
  let storageFailure: string | null = null // 存储失败的如实记录：outcome 不回退、不伪装
  const pumpDone = (async (): Promise<void> => {
    try {
      for await (const event of runLoop({
        ...deps,
        sessionId: sid,
        turnId: tid,
        log,
        signal: controller.signal,
        onAccepted: () => {
          wasAccepted = true
          acceptResolve()
        },
        onPhase: (phase) => {
          // loop 在发起风险操作【前】通报——快照领先于危险，不是事后追认
          if (phase.kind === 'model_request') {
            state.phase = 'model_request'
            state.stepId = phase.stepId
            delete state.callId
          } else {
            state.phase = 'executing_tool'
            state.stepId = phase.stepId
            state.callId = phase.callId
          }
        },
      })) {
        if (event.type === 'error' && event.kind === 'storage_error') {
          storageFailure = event.message
        }
        tap.push(event)
      }
    } catch (err) {
      // loop 自身抛异常是机制 bug，不是业务失败——如实上抛为事件，不假装正常收官
      tap.push({
        type: 'error',
        kind: 'interrupted',
        message: `loop 机制异常：${err instanceof Error ? err.message : String(err)}`,
      })
    } finally {
      state.phase = 'settled'
      delete state.callId
      tap.close()
      if (!wasAccepted) {
        acceptReject(new StorageError(
          `轮次未被接收：turn/start 从未确认持久（零副作用，同号重验安全）${storageFailure ? `；存储失败：${storageFailure}` : ''}`,
          log.durableSeq,
          log.failure ? { cause: log.failure, phase: log.failure.phase } : undefined,
        ))
      }
    }
  })()

  // 终局裁决 = 本轮 turn/end 记录的投影。三条投影纪律（#26 实测两个串味案例倒逼）：
  //   只认本轮 (sessionId, turnId)——共享日志里其他轮/其他会话的终态与本轮无关
  //   （T2 失败不能回退成 T1 的答案；同号异会话的 S1 答案不能串给 S2）
  //   只认 seq ≤ durableSeq——未确认持久的终态等于不存在（turn/end 写了但 sync 失败
  //     不能报 completed，那是拿未保存的答案说谎）
  //   存储失败独立成态——既不回退上一轮也不伪装 interrupted：取消和存储失败是两种终局
  const outcome: Promise<TurnOutcome> = pumpDone.then(() => {
    // 日志同步后仍可能发布凭据失败。此时 durableSeq 已覆盖终态，也不能报告完成。
    if (storageFailure !== null) {
      return { status: 'storage_error', durableSeq: log.durableSeq, message: storageFailure, cause: log.failure ?? undefined }
    }
    const end = log.events
      .filter((e) => e.type === 'turn/end' && e.sessionId === sid && e.turnId === tid && e.seq <= log.durableSeq)
      .at(-1)
    if (end?.type === 'turn/end') {
      if (end.status === 'completed') {
        return { status: 'completed', answer: end.answer ?? '' }
      }
      const kind = end.error?.kind ?? 'invalid'
      const message = end.error?.message ?? ''
      return end.status === 'interrupted'
        ? { status: 'interrupted', kind, message } as const
        : { status: 'failed', kind, message } as const
    }
    return { status: 'interrupted', kind: 'interrupted', message: '轮次无终局记录（机制异常）' }
  })

  return {
    events: tap.iterate(),
    cancel,
    accepted,
    outcome,
    snapshot: () => ({ ...state }),
    log,
    sessionId: sid,
    turnId: tid,
  }
}
