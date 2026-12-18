// session/jsonl.ts - JSONL 持久化日志：sessions/<id>.jsonl
// 核心语义：append 接受进内存（未持久），sync 写盘+fsync 后才算确认——
// 「持久化先于进度」的门控由 loop 在前进点 await sync() 兑现。
// 失败闩锁：一旦写/同步失败，实例永久进入失败态——拒绝后续追加
// （不补写虚假记录），durableSeq 停在最后确认位置（内存态，上报不靠写盘）。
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
}

/**
 * 打开（或创建）会话日志文件。追加模式打开：既有内容不动，
 * 多轮连续性与崩溃续写都靠 append-only 天然成立。
 * 注意：本函数不回读校验既有内容——恢复是 #27 的票，本票只管写路径。
 */
export async function createJsonlLog({ dir, sessionId, io = realIo }: JsonlLogDeps): Promise<JsonlLog> {
  const sessionsDir = join(dir, 'sessions')
  await mkdir(sessionsDir, { recursive: true })
  const filePath = join(sessionsDir, `${sessionId}.jsonl`)
  const handle = await open(filePath, 'a')

  // ── 开卷扫描：续 seq 防碰撞 ──
  // 文件可能已有内容（多轮连续性/重开）。只扫描不消化：把既有行纳入口径
  // 只是为了续上 seq 不产生碰撞——恢复语义（哪个 turn 完整、谁该重跑）
  // 是 #27 的票，这里不提前回答。首个解析失败的行即停扫：
  // 撕裂尾部（崩溃半途写入）之后的字节不算数，但本票不做截断修复
  const stored: SessionEvent[] = []
  try {
    const existing = await readFile(filePath, 'utf8')
    for (const line of existing.split('\n')) {
      if (line.trim() === '') {continue}
      const parsed = parseEventLine(line)
      if (!parsed) {break}
      stored.push(parsed)
    }
  } catch {
    // 读不到=新文件：从空开始
  }
  let pending = '' // 已接受未落盘的行
  let durable = stored.length // 开卷既有的行本就在盘上
  let failed: StorageError | null = null // 失败闩锁：非 null 即永久失败态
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
      // 串行化：前一个 sync 在飞则排在它后面——完成后必须重新检查余量
      const next = (inflight ?? Promise.resolve()).then(async () => {
        if (failed) {throw failed}
        await flush()
      })
      inflight = next.catch(() => undefined) // 链不断裂：失败由调用方各自的 promise 承载
      return next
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
