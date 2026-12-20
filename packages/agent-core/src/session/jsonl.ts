// session/jsonl.ts - JSONL 持久化日志：sessions/<id>.jsonl
// 核心语义：append 接受进内存（未持久），sync 写盘+fsync 后才算确认——
// 「持久化先于进度」的门控由 loop 在前进点 await sync() 兑现。
// 失败闩锁：一旦写/同步失败，实例永久进入失败态——拒绝后续追加
// （不补写虚假记录），durableSeq 停在最后确认位置（内存态，上报不靠写盘）。
//
// ── 开卷纪律（#26）──────────────────────────────────────────
// 查重依赖可靠的缺席证明：「读不出」伪装成「没发生」会让同号轮次被执行两次。
// 所以开卷扫描的判决是二值的——clean（完整可信前缀，含真不存在）或
// untrusted（残片/坏行/跳号/读取失败）。untrusted 一律拒绝新写：
// 本票不截断、不补终态，区分可隔离尾片与必须只读的损坏是 #27 的事。
import { mkdir, open, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { FileHandle } from 'node:fs/promises'
import { parseEventLine, serializeEvent, type NewSessionEvent, type SessionEvent } from './events.js'
import { hashPrefix, publishCredential, type ConfirmedCredential } from './confirmed.js'
import { StorageError, type StoragePhase, type SessionLog } from './memory.js'

/** 可注入的 IO 边界：测试用可控实现模拟暂停/失败/短写，生产用真实磁盘。
    write 必须回报实际落盘字节数——FileHandle.write 合法短写，
    字节不计数，撕裂写入会被当成完整持久化（验收实测：40B 短写 + fsync 成功
    照样回 accepted，是把没存上的 turn/start 说成存上了） */
export type JsonlIo = {
  open: (filePath: string) => Promise<FileHandle>
  write: (handle: FileHandle, data: Buffer) => Promise<{ bytesWritten: number }>
  fsync: (handle: FileHandle) => Promise<unknown>
  /** 发布持久化凭据：默认实现是临时文件+fsync+原子 rename。
      进 io 边界是因为「发布失败不发 done」必须用注入故障确定性验收 */
  publishCredential: (credential: ConfirmedCredential, dir: string) => Promise<unknown>
}

const realIo: JsonlIo = {
  open: (filePath) => open(filePath, 'a'),
  write: (handle, data) => handle.write(data),
  fsync: (handle) => handle.sync(),
  publishCredential: (credential, dir) => publishCredential(credential, dir),
}

export type JsonlLogDeps = {
  /** 会话存储根目录：文件落在 <dir>/sessions/<sessionId>.jsonl（自动创建） */
  dir: string
  sessionId: string
  io?: JsonlIo
}

export type JsonlLog = SessionLog & {
  /** 写 syscall 累计耗时（毫秒）——与 fsync 分开计，不混入模型/工具耗时 */
  readonly writeMs: number
  /** fsync 累计耗时（毫秒） */
  readonly syncMs: number
  readonly filePath: string
  /** 关闭文件句柄：写权释放路径的一部分（先收尾、再 close、后解锁）。
      关闭是放弃未 sync 的 pending——它们从未确认持久，放弃是诚实的。
      调用方纪律：close 前必须无在飞 sync（收尾路径按序执行天然保证） */
  close: () => Promise<void>
}

/** 开卷扫描判决三态：
    clean=完整可信无缝片（含真正不存在/空文件）
    torn=可信前缀 + 撕裂尾——尾部未完字节不算数，但前缀是真事实。
      锁外查重必须用前缀（活动写者的在飞批次常态就是撕裂尾，
      把暂态撕裂当整份不可信会把已完成轮次误报 busy）；持锁写开则拒绝 torn
      （锁内不存在合法在飞写者，撕裂只能是前任崩溃残片——修复是 #27 的事）
    untrusted=完整行损坏/跳号/语义违规/读取失败——无法确认历史 */
export type LogScan =
  | { kind: 'clean'; events: SessionEvent[] }
  | { kind: 'torn'; events: SessionEvent[]; trailingBytes: number }
  | { kind: 'untrusted'; reason: string }

/**
 * 只读扫描日志文件：不加锁、不创建、不写——锁外只读判别的事实来源。
 * 可信规则（任一违反即 untrusted）：
 *   每个非空行可解析且版本相符——坏行说明写入不完整或格式漂移
 *   seq 从 1 连续无跳号无重复——跳号说明有记录丢失
 *   文件必须以换行结尾——否则尾部是撕裂写（崩溃半途），之后的内容不算数也不敢算数
 * 注意：clean 不代表「所有轮次都收官」——崩溃半途的轮次是合法 clean 前缀，
 * 怎么对待它是恢复（#27）的语义，不是扫描层的判决
 */
export async function scanJsonl(filePath: string, expectedSessionId: string): Promise<LogScan> {
  let content: string
  try {
    content = await readFile(filePath, 'utf8')
  } catch (err) {
    // 真不存在是唯一合法的「没有历史」；其他读取失败都是无法确认
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'clean', events: [] }
    }
    return { kind: 'untrusted', reason: `日志读取失败：${err instanceof Error ? err.message : String(err)}` }
  }

  // 撕裂尾分离：最后一个换行之后的字节是未完批次——它们不算数也不敢算数，
  // 但换行之前的完整行仍是可核实的事实（前缀）
  const lastNewline = content.lastIndexOf('\n')
  const torn = content !== '' && !content.endsWith('\n')
  const completePart = torn ? content.slice(0, lastNewline + 1) : content
  const trailingBytes = torn ? Buffer.byteLength(content.slice(lastNewline + 1), 'utf8') : 0

  const events: SessionEvent[] = []
  const openTurns = new Set<string>() // 有 turn/start 在前的轮次——事件的合法宿主
  for (const line of completePart.split('\n')) {
    if (line.trim() === '') {continue}
    const parsed = parseEventLine(line)
    if (!parsed) {
      return { kind: 'untrusted', reason: `第 ${events.length + 1} 行解析失败（含语义形状非法）：无法确认历史` }
    }
    if (parsed.seq !== events.length + 1) {
      return { kind: 'untrusted', reason: `seq 不连续（期望 ${events.length + 1}，实为 ${parsed.seq}）：有记录丢失` }
    }
    if (parsed.sessionId !== expectedSessionId) {
      return { kind: 'untrusted', reason: `第 ${events.length + 1} 行属于其他会话（${parsed.sessionId}）：文件内容与路径身份不符` }
    }
    // 轮次边界：除 turn/start 外的一切事件都必须落在某个已开轮的边界内——
    // 孤儿事件意味着 start 丢失（或事件是伪造的），seq 按日志只增有序，
    // start 不可能在后面补票登场。注意反过来不要求轮次收官：
    // 撕裂尾/崩溃现场的未收官轮是合法前缀，怎么对待它是 #27 的语义
    if (parsed.type === 'turn/start') {
      openTurns.add(parsed.turnId)
    } else if (!openTurns.has(parsed.turnId)) {
      return { kind: 'untrusted', reason: `第 ${events.length + 1} 行是孤儿事件（turnId ${parsed.turnId} 无在前的 turn/start）：轮次边界腐败` }
    }
    events.push(parsed)
  }
  // ── 配对完整性（P1-4）：既有记录互相矛盾 = 不可信，与撕裂/解析失败同级。
  // 在截断、补写或发布之前就必须拦住——否则恢复会在矛盾现场上施工，
  // 提交会绕过到 buildContext 才炸。两种矛盾形态：
  //   重复结果：同一 (轮次,步骤,调用号) 两条 tool/result——单次执行纪律的尸体
  //   已收官轮缺洞：turn/end 在案但声明过的 tool_use 无结果——收官承诺与记录不符
  // 未收官轮的洞合法：那是崩溃现场，恢复会补；取消/恢复路径的补缺都写在收官前 ──
  const endTurns = new Set(events.filter((e) => e.type === 'turn/end').map((e) => e.turnId))
  const resultKeys = new Map<string, number>() // key → 首条结果的 seq
  const useKeys = new Map<string, { seq: number; name: string; turnId: string }>()
  for (const e of events) {
    if (e.type === 'tool/result') {
      const key = `${e.turnId}/${e.stepId}/${e.callId}`
      const first = resultKeys.get(key)
      if (first !== undefined) {
        return { kind: 'untrusted', reason: `第 ${e.seq} 行与第 ${first} 行是同一调用（${e.callId}）的重复结果：单次执行纪律被违反，记录互相矛盾` }
      }
      resultKeys.set(key, e.seq)
    } else if (e.type === 'assistant/message') {
      for (const block of e.message.content) {
        if (block.type === 'tool_use') {
          useKeys.set(`${e.turnId}/${e.stepId}/${block.id}`, { seq: e.seq, name: block.name, turnId: e.turnId })
        }
      }
    }
  }
  for (const [key, use] of useKeys) {
    if (!resultKeys.has(key) && endTurns.has(use.turnId)) {
      const end = events.find((e) => e.type === 'turn/end' && e.turnId === use.turnId)
      return { kind: 'untrusted', reason: `第 ${end?.seq ?? '?'} 行收官但工具 ${use.name}（第 ${use.seq} 行声明）无结果：收官承诺与记录矛盾` }
    }
  }
  if (torn) {return { kind: 'torn', events, trailingBytes }}
  return { kind: 'clean', events }
}

/**
 * 打开（或创建）会话日志文件用于写入。追加模式打开：既有内容不动，
 * 多轮连续性与崩溃续写都靠 append-only 天然成立。
 * 纪律：开卷扫描 untrusted 即抛错拒绝——「无法确认历史」时一切新写都是赌博。
 * 调用方（session 层）必须先持有会话写锁：扫描+打开在锁内才与原子的重验等价。
 */
export async function createJsonlLog({ dir, sessionId, io = realIo }: JsonlLogDeps): Promise<JsonlLog> {
  const sessionsDir = join(dir, 'sessions')
  await mkdir(sessionsDir, { recursive: true })
  const filePath = join(sessionsDir, `${sessionId}.jsonl`)

  const scan = await scanJsonl(filePath, sessionId)
  if (scan.kind === 'untrusted') {
    throw new Error(`拒绝写入：${scan.reason}`)
  }
  if (scan.kind === 'torn') {
    // 持锁打开时 torn 只可能是前任写者崩溃的残片（锁内没有合法的在飞写者）。
    // 截断/隔离是恢复（#27）的语义——本票一切残片都拒绝新写
    throw new Error(`拒绝写入：日志尾部有 ${scan.trailingBytes} 字节撕裂残片（崩溃现场），恢复之前不在不明现场上施工`)
  }
  const stored: SessionEvent[] = [...scan.events]
  // 初始字节数：append-only 保证这份前缀永不移动——凭据 byteBoundary 的基准。
  // 扫描与打开之间文件不会变（调用方持写锁）
  let totalBytes = await stat(filePath).then((s) => s.size, () => 0)
  const handle = await io.open(filePath)
  if (stored.length > 0) {
    // fsync-on-open（V9b）：开卷先自确权——durableSeq=既有行数从此是真命题
    // 而非「按可读行数假装确认过」。fsync 按文件不按写者：前任写者崩在
    // write/fsync 之间的字节经这次同步才获得持久性证据——确权的是「现在」。
    // 失败即无法确认历史持久性：抛错拒开比带着谎言写下去诚实
    try {
      await io.fsync(handle)
    } catch (err) {
      await handle.close().catch(() => {})
      throw new StorageError(
        `开卷确权失败：${err instanceof Error ? err.message : String(err)}`,
        0,
        { cause: err, phase: 'open' },
      )
    }
  }

  let pending = '' // 已接受未落盘的行
  let durable = stored.length // 开卷既有的行本就在盘上
  let failed: StorageError | null = null // 失败闩锁：非 null 即永久失败态
  let closed = false
  let writeMs = 0
  let syncMs = 0
  // sync 串行化：并发 sync 等前一个完成再校验余量，不叠加 syscall
  let inflight: Promise<void> | null = null

  const latchFailure = (cause: unknown, phase: StoragePhase): StorageError => {
    if (failed) {return failed}
    failed = new StorageError(
      `会话日志写入失败（${phase}）：${cause instanceof Error ? cause.message : String(cause)}`,
      durable,
      { cause, phase },
    )
    return failed
  }

  const flush = async (): Promise<void> => {
    if (pending === '') {return}
    // ── 批次冻结：首个 await 之前钉死本批的全部事实（P1-1）──
    // bytes/pending 的不变量：pending 的行与 stored[durable..] 一一对应。
    // 在飞期间的追加进 stored 与新 pending，与这批字节无关——若用活数组
    // 计算终态或 durable，会把连 write 都没进的事件「确认」进凭据与序号
    const bytes = Buffer.from(pending, 'utf8')
    pending = ''
    const frozenEnd = stored.length
    const batchEvents = stored.slice(durable, frozenEnd)
    const batchTerminal = batchEvents.filter((e) => e.type === 'turn/end').at(-1)
    // byteBoundary 落在终态行的结束换行之后而非批末：批内终态之后若还有
    // 记录，它们不在本凭据的声明范围——读者按行边界核对，不能只验前缀摘要
    let terminalBoundary = 0
    if (batchTerminal) {
      let offset = 0
      for (const e of batchEvents) {
        const lineEnd = bytes.indexOf(0x0a, offset) + 1 // 一行恰好一个换行结尾（JSON 无内嵌裸换行）
        if (e.seq === batchTerminal.seq) {
          terminalBoundary = totalBytes + lineEnd
          break
        }
        offset = lineEnd
      }
    }
    let start = performance.now()
    try {
      // 短写补写循环：write syscall 合法部分返回（大写/压力/信号中断），
      // 字节数不核，撕裂批次会被 fsync「确认」成完整持久——那是数据级说谎。
      // Buffer 切片按字节精确，不会像字符串切片那样劈开多字节字符
      let offset = 0
      while (offset < bytes.length) {
        const res = await io.write(handle, bytes.subarray(offset))
        if (res.bytesWritten <= 0) {
          throw new Error('写入零进展：字节数为 0 的 write 在重试下不会自愈')
        }
        offset += res.bytesWritten
      }
    } catch (err) {
      // 写失败：pending 已出队但未必落盘——诚实做法是闩锁失败，
      // 这些事件只在内存视图里，durableSeq 不认它们
      throw latchFailure(err, 'write')
    }
    writeMs += performance.now() - start
    start = performance.now()
    try {
      await io.fsync(handle)
    } catch (err) {
      throw latchFailure(err, 'fsync')
    }
    syncMs += performance.now() - start
    totalBytes += bytes.length
    // turn/end 持久化凭据：批次含终态时先发布凭据才算 sync 完成——
    // 「发布失败不发 done」由这层保证：凭据缺席时 loop 的 done 闸就是失败的 sync。
    // terminalSeq/byteBoundary 都是冻结时刻的事实：在飞期间的追加不属于本批。
    // 凭据只随更新的终态前移：T2 启动不使 T1 降级（append-only 旧字节永不移动）
    if (batchTerminal) {
      try {
        const credential: ConfirmedCredential = {
          v: 1,
          sessionId,
          terminalSeq: batchTerminal.seq,
          byteBoundary: terminalBoundary,
          prefixSha256: await hashPrefix(filePath, terminalBoundary),
        }
        await io.publishCredential(credential, dir)
      } catch (err) {
        // 发布失败=sync 失败：终态字节虽已 fsync（不回滚、不假装没写），
        // 但「已确认保存」的证据缺席——闩锁如实上报，恢复（#27）会补发凭据
        throw latchFailure(err, 'publish')
      }
    }
    durable = frozenEnd // 不是 stored.length：在飞期间追加的事件连 write 都没进
  }

  const log: JsonlLog = {
    append(event: NewSessionEvent): SessionEvent {
      if (failed) {throw failed} // 失败态拒绝补写：不制造虚假记录
      if (closed) {throw new Error('日志已关闭：写权释放后的追加是编程错误')}
      const full = {
        ...event,
        seq: stored.length + 1,
        ts: new Date().toISOString(),
      } as SessionEvent
      stored.push(full)
      const line = `${serializeEvent(full)}\n`
      pending += line
      return full
    },

    sync(): Promise<void> {
      if (failed) {return Promise.reject(failed)}
      if (closed) {return Promise.reject(new Error('日志已关闭'))}
      // 串行化：前一个 sync 在飞则排在它后面——完成后必须重新检查余量
      const next = (inflight ?? Promise.resolve()).then(async () => {
        if (failed) {throw failed}
        await flush()
      })
      inflight = next.catch(() => undefined) // 链不断裂：失败由调用方各自的 promise 承载
      return next
    },

    async close() {
      if (closed) {return}
      closed = true
      await handle.close() // 放弃 pending：未 sync 的从未确认持久，放弃不等于丢失
    },

    get lastSeq() {
      return stored.length
    },
    get failure() {
      return failed
    },
    get durableSeq() {
      return durable
    },
    get events() {
      return stored
    },
    get writeMs() {
      return writeMs
    },
    get syncMs() {
      return syncMs
    },
    filePath,
  }
  return log
}
