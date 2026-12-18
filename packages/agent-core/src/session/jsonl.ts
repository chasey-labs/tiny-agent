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
import { mkdir, open, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { FileHandle } from 'node:fs/promises'
import { parseEventLine, serializeEvent, type NewSessionEvent, type SessionEvent } from './events.js'
import { StorageError, type SessionLog } from './memory.js'

/** 可注入的 IO 边界：测试用可控实现模拟暂停/失败，生产用真实磁盘 */
export type JsonlIo = {
  write: (handle: FileHandle, data: string) => Promise<unknown>
  fsync: (handle: FileHandle) => Promise<unknown>
}

const realIo: JsonlIo = {
  write: (handle, data) => handle.write(data),
  fsync: (handle) => handle.sync(),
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

/** 开卷扫描判决：clean=完整可信前缀（含真正不存在/空文件）；untrusted=无法确认历史 */
export type LogScan =
  | { kind: 'clean'; events: SessionEvent[] }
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
export async function scanJsonl(filePath: string): Promise<LogScan> {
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
  if (content !== '' && !content.endsWith('\n')) {
    return { kind: 'untrusted', reason: '日志尾部不是完整行（撕裂写）：无法确认历史边界' }
  }
  const events: SessionEvent[] = []
  for (const line of content.split('\n')) {
    if (line.trim() === '') {continue}
    const parsed = parseEventLine(line)
    if (!parsed) {
      return { kind: 'untrusted', reason: `第 ${events.length + 1} 行解析失败：无法确认历史` }
    }
    if (parsed.seq !== events.length + 1) {
      return { kind: 'untrusted', reason: `seq 不连续（期望 ${events.length + 1}，实为 ${parsed.seq}）：有记录丢失` }
    }
    events.push(parsed)
  }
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

  const scan = await scanJsonl(filePath)
  if (scan.kind === 'untrusted') {
    throw new Error(`拒绝写入：${scan.reason}`)
  }
  const stored: SessionEvent[] = [...scan.events]
  const handle = await open(filePath, 'a')

  let pending = '' // 已接受未落盘的行
  let durable = stored.length // 开卷既有的行本就在盘上
  let failed: StorageError | null = null // 失败闩锁：非 null 即永久失败态
  let closed = false
  let writeMs = 0
  let syncMs = 0
  // sync 串行化：并发 sync 等前一个完成再校验余量，不叠加 syscall
  let inflight: Promise<void> | null = null

  const latchFailure = (cause: unknown): StorageError => {
    if (failed) {return failed}
    failed = new StorageError(
      `会话日志写入失败：${cause instanceof Error ? cause.message : String(cause)}`,
      durable
    )
    return failed
  }

  const flush = async (): Promise<void> => {
    if (pending === '') {return}
    const data = pending
    pending = ''
    let start = performance.now()
    try {
      await io.write(handle, data)
    } catch (err) {
      // 写失败：pending 已出队但未必落盘——诚实做法是闩锁失败，
      // 这些事件只在内存视图里，durableSeq 不认它们
      throw latchFailure(err)
    }
    writeMs += performance.now() - start
    start = performance.now()
    try {
      await io.fsync(handle)
    } catch (err) {
      throw latchFailure(err)
    }
    syncMs += performance.now() - start
    durable = stored.length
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
