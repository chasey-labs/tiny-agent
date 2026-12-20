// session/session.ts - 会话存储：每个会话一个写入者，每个已接收的轮次最多启动一次（#26）
// Session 决定能不能开始，Run 负责执行和收尾，JSONL 记录跨进程、跨重启仍可核实的事实。
//
// ── 两层协调，固定先短后长 ──────────────────────────────────
// 仅看「会话锁忙、日志里没有 T1」区分不了持有者正在接收 T1 还是 T2，
// 所以用两个不同粒度的 flock，不用超时猜测：
//   接收短锁  sessions/locks/<sid>.<tid>.accept.lock
//     只协调同号竞争者：持有者从扫描前拿到接收判定（首刷成功/拒绝/失败）即放——
//     不等模型不等工具。等待者拿到短锁时判定已终局，扫描结果就是事实
//   会话写锁  sessions/locks/<sid>.write.lock
//     只做非阻塞 tryLock：从打开可写日志前持有到整轮收尾（工具退出/配平/
//     终态同步或存储失败处理/句柄关闭）完成，finally 释放
// 锁序单向（先短后长），#27 恢复只取写锁不反向申请短锁——无环。
// 锁文件只增不减是刻意的：删了重建换 inode，老持有者的锁在新文件上无效。
//
// ── 幂等语义 ────────────────────────────────────────────────
// 身份在编号里不在内容里：按 (sessionId, turnId) 去重，不比较问题文字。
// 重发是查询语义（duplicate_turn），换号重问同一句是新的一轮。
// 接收是持久化事实不是注册表事实：唯有 turn/start 落盘跨死亡有效——
// 而复用 #25 首次 sync 的位置，不多做一次 fsync。
// 接收失败 ⟹ 零副作用（#25 门控：接收前模型零调用、工具零执行），
// 所以持锁重验确认无记录后，同号可以再走一次接收流程——不是自动续跑，是显式重提交。
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { runTurn, type TurnHandle, type TurnOutcome } from '../agent/run-turn.js'
import type { LoopTool } from '../agent/loop.js'
import type { ModelCaller } from '../agent/loop.js'
import { isValidId, type SessionEvent } from './events.js'
import { SubmitError } from './memory.js'
export { SubmitError }
import { createJsonlLog, scanJsonl, type JsonlIo } from './jsonl.js'
import { checkCredential, readCredential } from './confirmed.js'
import { tryAcquireWriteLock, type WriteLock } from './lock.js'
import { recoverSession, type RecoveryVerdict } from './recover.js'

/** 提交应答的判别联合：宿主控制面的回答，不是轮次内的失败（不进 AgentEvent 错误闭集）。
    注意 duplicate_turn 只承诺「不再执行同一轮」——它不是成功回执：
    原轮可能 completed/failed/interrupted，甚至是 storage_error 或未收官现场。
    原 Run 自己报告的终局（含 storage_error）是权威，不被任何后续的只读查询覆盖 */
export type Submission =
  | { kind: 'accepted'; turn: SessionTurn }
  | { kind: 'duplicate_turn'; turnId: string }
  | { kind: 'busy' }

/** 暴露给调用方的轮次句柄：只有事件/快照/取消/终局——没有能绕过锁的写接口。
    outcome 在清理（句柄关闭、写锁释放）后兑现：拿到终局时资源已归还 */
export type SessionTurn = {
  readonly sessionId: string
  readonly turnId: string
  readonly events: TurnHandle['events']
  readonly cancel: () => void
  readonly snapshot: TurnHandle['snapshot']
  readonly outcome: Promise<TurnOutcome>
}

/** 只读查询的轮次投影：重发者的「查原轮」通道。
    终态种类表示「读到了相应记录」，不承诺该记录已确认持久（见 query 的契约说明）。
    unfinished 不区分还在跑/崩溃/暂停——那是 #27 恢复要细化的事 */
export type QueriedTurn =
  | { kind: 'unknown' }
  | { kind: 'unfinished'; input: string }
  // 终态种类的 confirmed 判别（#27 V2 落地）：true=凭据验证吻合——写者曾真实完成
  // 覆盖该终态的 fsync，字节真持久；false=observed——读到了记录但无持久性证据。
  // 读不到凭据/校验不吻合都不是错误，诚实报 observed
  | { kind: 'completed'; answer: string; confirmed: boolean }
  | { kind: 'failed'; errorKind: string; message: string; confirmed: boolean }
  | { kind: 'interrupted'; errorKind: string; message: string; confirmed: boolean }
  | { kind: 'untrusted'; reason: string }

export type SessionStoreDeps = {
  /** 数据目录：日志在 <dir>/sessions/，锁在 <dir>/sessions/locks/ */
  dir: string
  /** 绑定的模型与工具——提交不再传；方言适配在更外层装配 */
  model: string
  callModel: ModelCaller
  tools: LoopTool[]
  system?: unknown
  /** 测试注入缝：jsonl 的 IO 边界——验收用可控实现卡住/失败 fsync 精确复现故障矩阵。
      生产不传（真实磁盘）。这不是可选行为，是验收设施的一部分 */
  io?: JsonlIo
}

export type SubmitParams = {
  sessionId: string
  turnId: string
  input: string
  /** 请求级选项（max_tokens 等），并入 request */
  options?: Record<string, unknown>
  /** 调用方自己的取消信号：启动前取消则不创建新轮；启动后等效于取消本轮——
      语义在接收边界上移位但从不说谎。重发者的信号只影响自己的等待，够不到原轮 */
  signal?: AbortSignal
}

const locksDirOf = (dir: string) => join(dir, 'sessions', 'locks')
const writeLockPath = (dir: string, sessionId: string) => join(locksDirOf(dir), `${sessionId}.write.lock`)
const acceptLockPath = (dir: string, sessionId: string, turnId: string) =>
  join(locksDirOf(dir), `${sessionId}.${turnId}.accept.lock`)
const logPath = (dir: string, sessionId: string) => join(dir, 'sessions', `${sessionId}.jsonl`)

/** 同号等待的轮询间隔：接收判定通常在一次 fsync（~5ms）内完成，25ms 粒度是噪声级 */
const WAIT_POLL_MS = 25

/** 等短锁释放后再取得：轮询 tryLock（跨进程唯一的等待机制），可被提交者自己的信号取消。
    返回 null 表示被取消——取消只影响等待者自己，够不到持有者 */
async function awaitAcceptLock(path: string, signal?: AbortSignal): Promise<WriteLock | null> {
  for (;;) {
    // 先查取消再试锁：唤醒后若顺序颠倒，「取消与锁释放在同一轮询窗口」
    // 会把已取消的提交判成 duplicate_turn——取消只影响等待者的承诺就破了
    if (signal?.aborted) {return null}
    const lock = tryAcquireWriteLock(path)
    if (lock) {return lock}
    await new Promise((resolve) => setTimeout(resolve, WAIT_POLL_MS))
  }
}

/** 从已扫描的事件里投影轮次状态：duplicate 判别与 query 共用一个事实源 */
function projectTurn(events: readonly SessionEvent[], turnId: string): QueriedTurn {
  const mine = events.filter((e) => e.turnId === turnId)
  const start = mine.find((e) => e.type === 'turn/start')
  if (!start || start.type !== 'turn/start') {return { kind: 'unknown' }}
  const end = mine.filter((e) => e.type === 'turn/end').at(-1)
  if (!end || end.type !== 'turn/end') {return { kind: 'unfinished', input: start.input }}
  // confirmed 占位 false：projectTurn 是纯日志投影不知道凭据——
  // query 层负责用凭据验证覆写它；占位值永不下山（busy 判别路径只看 kind）
  if (end.status === 'completed') {return { kind: 'completed', answer: end.answer ?? '', confirmed: false }}
  const errorKind = end.error?.kind ?? 'invalid'
  const message = end.error?.message ?? ''
  return end.status === 'interrupted'
    ? { kind: 'interrupted', errorKind, message, confirmed: false }
    : { kind: 'failed', errorKind, message, confirmed: false }
}

/** 有未收官的轮次（turn/start 无 turn/end）吗——有则禁止开新轮：
    它可能是崩溃现场，在 #27 恢复之前开新轮等于在不明现场上继续施工 */
function hasUnfinishedTurn(events: readonly SessionEvent[]): boolean {
  const started = new Set<string>()
  const ended = new Set<string>()
  for (const e of events) {
    if (e.type === 'turn/start') {started.add(e.turnId)}
    if (e.type === 'turn/end') {ended.add(e.turnId)}
  }
  for (const tid of started) {
    if (!ended.has(tid)) {return true}
  }
  return false
}

/**
 * 创建会话存储：绑定数据目录、模型与工具的统一入口。
 * 本对象几乎无状态——互斥与幂等的事实全在文件系统（锁）与日志里，
 * 这正是跨进程、跨重启能核实的原因；进程内注册表当不了真相。
 */
export function createSessionStore(deps: SessionStoreDeps): {
  submit: (params: SubmitParams) => Promise<Submission>
  query: (sessionId: string, turnId: string) => Promise<QueriedTurn>
  recover: (sessionId: string) => Promise<RecoveryVerdict>
} {
  const { dir, model, callModel, tools, system, io } = deps

  const submit = async ({ sessionId, turnId, input, options, signal }: SubmitParams): Promise<Submission> => {
    if (!isValidId(sessionId) || !isValidId(turnId)) {
      throw new SubmitError('invalid', 'sessionId/turnId 须为带连字符的小写 UUID v4，调用方生成，不代填')
    }
    // 保留键拒绝：model/messages/system 是 store 绑定与 input 的权威，
    // 静默覆盖会让落账内容与绑定配置脱节还无从察觉；max_tokens 类请求级选项才走 options
    const reserved = ['model', 'messages', 'system', 'tools'].filter((k) => options !== undefined && k in options)
    if (reserved.length > 0) {
      throw new SubmitError('invalid', `options 含保留键（${reserved.join(', ')}）：模型/上下文/工具由 store 绑定，问题由 input 承载`)
    }
    // 序列化性预验：不可序列化的请求选项（BigInt 等）是参数错误不是存储故障——
    // 在信任边界拒绝，免得它流到首刷里被报成 storage（V9b）
    if (options !== undefined) {
      try {
        JSON.stringify(options)
      } catch (err) {
        throw new SubmitError('invalid', 'options 不可序列化为 JSON：参数错误而非存储故障', { cause: err })
      }
    }
    if (signal?.aborted) {
      throw new SubmitError('cancelled', '提交前已取消：不创建新轮')
    }
    await mkdir(locksDirOf(dir), { recursive: true })

    // ── 第一层：同号短锁（先短）──
    // 拿不到说明有同号接收在飞：等它出判定。等待只等接收判定，不等模型或工具；
    // 短锁释放只代表可以重新核实，不证明原提交成功，也不让等待者自动接管执行
    const acceptLock = await awaitAcceptLock(acceptLockPath(dir, sessionId, turnId), signal)
    if (!acceptLock) {
      throw new SubmitError('cancelled', '等待同号接收判定期间被取消')
    }

    // 从这里起持有的资源必须在所有分支上归还（拒绝/异常/取消同责）
    let writeLock: WriteLock | null = null
    try {
      // ── 第二层：会话写锁（后长），非阻塞——异号不等彼此的接收判定 ──
      writeLock = tryAcquireWriteLock(writeLockPath(dir, sessionId))

      if (!writeLock) {
        // 写权繁忙：只读完整、可核实的历史前缀。锁外读取只能判别，永不授权执行。
        // 注意：因为短锁拿到手时接收判定已终局，若原提交接收成功，
        // turn/start 此刻必然在盘上（append-only + 已 fsync）——scan 漏读不成立
        const scan = await scanJsonl(logPath(dir, sessionId), sessionId)
        acceptLock.release()
        if (scan.kind !== 'untrusted' && projectTurn(scan.events, turnId).kind !== 'unknown') {
          // clean 或 torn 的前缀都是真事实：目标轮 start 在前缀里即是已接收的确证。
          // torn 尾片里没有可核实的内容——目标不在前缀时缺席不成立，按 busy 报
          return { kind: 'duplicate_turn', turnId }
        }
        // 扫描不可信也报 busy：会话有人持有，损坏由持有者/恢复流程处理，这里读不出事实
        return { kind: 'busy' }
      }

      // ── 拿到写锁：必须重新读取并校验日志（不用锁前快照），查整个会话的 turn/start ──
      const scan = await scanJsonl(logPath(dir, sessionId), sessionId)
      if (scan.kind === 'untrusted') {
        writeLock.release()
        acceptLock.release()
        throw new SubmitError('untrusted_history', `拒绝启动：${scan.reason}`)
      }
      if (scan.kind === 'torn') {
        writeLock.release()
        acceptLock.release()
        throw new SubmitError(
          'untrusted_history',
          `拒绝启动：日志尾部有 ${scan.trailingBytes} 字节撕裂残片（前任写者崩溃现场），恢复（#27）之前不在不明现场上施工`,
        )
      }
      if (projectTurn(scan.events, turnId).kind !== 'unknown') {
        // 已有本轮记录：禁止再次执行。重发只定位原轮——duplicate_turn 不等于成功回执，
        // 原轮可能 completed/failed/interrupted，甚至只有 turn/start（崩溃现场，归 #27）
        writeLock.release()
        acceptLock.release()
        return { kind: 'duplicate_turn', turnId }
      }
      if (hasUnfinishedTurn(scan.events)) {
        writeLock.release()
        acceptLock.release()
        throw new SubmitError(
          'unfinished_history',
          '拒绝启动新轮：会话里有未收官的轮次（可能是崩溃现场）——先调 store.recover(sessionId) 收官，不在不明现场上施工',
        )
      }
      if (signal?.aborted) {
        writeLock.release()
        acceptLock.release()
        throw new SubmitError('cancelled', '启动前已取消：不创建新轮')
      }

      // ── 确认是新轮：启动一次 runTurn。写锁所有权随之移交给收尾路径 ──
      const log = await createJsonlLog({ dir, sessionId, ...(io !== undefined ? { io } : {}) })
      if (signal?.aborted) {
        // 取消落在开卷窗口内：此刻还未启动 runTurn、未追加任何事件——
        // 关闭句柄、释放双锁走取消通道，不留接收事实（启动前取消不创建新轮）
        await log.close().catch(() => {})
        writeLock.release()
        writeLock = null
        acceptLock.release()
        throw new SubmitError('cancelled', '启动前已取消：不创建新轮')
      }
      const inner = runTurn({
        request: {
          model,
          messages: [{ role: 'user', content: input }], // 仅供 turn/start 记录 input；上下文重建走日志
          ...(system !== undefined ? { system } : {}),
          ...(options ?? {}),
        },
        callModel,
        tools,
        sessionId,
        turnId,
        log,
        signal, // 调用方信号联动进轮次：启动后取消等效于 cancel()，语义无缝移位
      })
      const heldWriteLock = writeLock
      writeLock = null // 所有权已移交：下面的收尾路径负责释放

      // 收尾路径：写锁持续到终局、句柄关闭，finally 释放——
      // 不能在返回句柄、调用 cancel() 或读者退出时提前解锁。
      // outcome 在清理后兑现：拿到终局时资源已归还，恢复者可以立即进场
      const settled: Promise<TurnOutcome> = (async () => {
        try {
          return await inner.outcome
        } finally {
          await log.close().catch(() => {}) // close 失败不盖住终局：fd 随进程死亡也释放
          heldWriteLock.release()
        }
      })()
      settled.catch(() => {}) // 不消费 outcome 的调用方不该被 unhandled rejection 误伤

      const turn: SessionTurn = {
        sessionId,
        turnId,
        events: inner.events,
        cancel: inner.cancel,
        snapshot: inner.snapshot,
        outcome: settled,
      }

      // 接收确证：首次 sync 成功（turn/start 落盘）才放短锁、才回 accepted——
      // 短锁在判定前多放一毫秒，同号等待者就可能读到未终局的假事实
      try {
        await inner.accepted
      } catch (err) {
        acceptLock.release()
        // 首刷失败：零副作用（#25 门控保证模型零调用、工具零执行）。
        // 不重写历史、不自动续跑——同号重验安全，下一次显式提交可以重新接收
        throw new SubmitError('storage', `接收失败：${err instanceof Error ? err.message : String(err)}`, {
          cause: err,
          ...(typeof (err as { durableSeq?: unknown }).durableSeq === 'number'
            ? { durableSeq: (err as { durableSeq: number }).durableSeq }
            : {}),
        })
      }
      acceptLock.release()
      return { kind: 'accepted', turn }
    } catch (err) {
      // 兜底：异常路径上仍持有写锁则归还（正常路径所有权已移交收尾）。
      // 两个 release 都幂等——各分支的定点释放是时序语义，这里是防漏路径的保险
      writeLock?.release()
      acceptLock.release()
      throw err
    }
  }

  // query 只读当前可见且通过校验的日志前缀。completed/failed/interrupted 表示
  // 读到了相应的 turn/end——不保证这条记录已确认持久化（写者的 fsync 状态
  // 跨进程不可知，读者也不应为此占锁/补同步：实测两条路都走不通——
  // 查询持写锁会把空闲会话的新提交 busy 掉；同步与读取之间又存在竞态窗口。
  // 持久性确认是恢复（#27）的语义，不是查询的职责）。
  // 查询不占用会话写锁，不同步、不修复，也不启动执行
  const query = async (sessionId: string, turnId: string): Promise<QueriedTurn> => {
    if (!isValidId(sessionId) || !isValidId(turnId)) {
      throw new SubmitError('invalid', 'sessionId/turnId 须为带连字符的小写 UUID v4')
    }
    const scan = await scanJsonl(logPath(dir, sessionId), sessionId)
    if (scan.kind === 'untrusted') {
      return { kind: 'untrusted', reason: scan.reason }
    }
    const projected = projectTurn(scan.events, turnId)
    if (scan.kind === 'torn' && projected.kind === 'unknown') {
      // 撕裂尾是不透明的：目标轮的 start 可能就在未完字节里——报 unknown 是假装证实了缺席
      return { kind: 'untrusted', reason: '日志尾部撕裂：无法确认该轮的缺席' }
    }
    if (projected.kind !== 'completed' && projected.kind !== 'failed' && projected.kind !== 'interrupted') {
      return projected
    }
    // 凭据验证：终态 seq 在确认界内且前缀哈希吻合才算 confirmed——
    // 推理链：凭据吻合 ⟹ 写者曾真实完成覆盖该终态的 fsync ⟹ 字节真持久。
    // 确认界只前移：T2 启动不使 T1 降级（凭据仍停在 T1 的 seq 时 T1 依旧 confirmed）
    const end = scan.events.filter((e) => e.type === 'turn/end' && e.turnId === turnId).at(-1)
    let confirmed = false
    if (end) {
      const credential = await readCredential(dir, sessionId)
      if (credential) {
        // 凭据对质（P1-2）：矛盾不是「不确认」而是「不可信」——
        // 外力动过文件证据链，整份日志的出处存疑，任何答案都是嫌疑
        try {
          const check = await checkCredential(credential, logPath(dir, sessionId))
          if (check === 'conflict') {
            return { kind: 'untrusted', reason: '持久化凭据与日志原件互相矛盾：文件证据链被外力改动，保留现场待人工裁决' }
          }
          confirmed = end.seq <= credential.terminalSeq
        } catch {
          // 读取失败是操作问题不是证据结论——降级为 observed 不误报矛盾
        }
      }
    }
    return { ...projected, confirmed }
  }

  // recover 不接触模型与工具——它只补记录，执行计数恒为零（验收③的结构保证）
  const recover = (sessionId: string): Promise<RecoveryVerdict> =>
    recoverSession({ dir, ...(io ? { io } : {}) }, sessionId)

  return { submit, query, recover }
}
