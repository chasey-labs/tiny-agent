import { createHash } from 'node:crypto'
import { mkdir, open, stat, type FileHandle } from 'node:fs/promises'
import { dirname } from 'node:path'
import { publishCredential, type ConfirmedCredential } from './confirmed.js'
import { serializeEvent, type SessionEvent } from './events.js'
import { writeFully } from './file-io.js'
import type { JsonlIo, JsonlLog } from './jsonl.js'
import { StorageError, type StoragePhase } from './memory.js'
import type { HistoryPrefix } from './scan.js'

export const realIo: JsonlIo = {
  open: (path) => open(path, 'a'),
  write: (handle, bytes) => handle.write(bytes),
  fsync: (handle) => handle.sync(),
  publishCredential,
}

function failure(phase: StoragePhase, durableSeq: number, cause: unknown): StorageError {
  const detail = cause instanceof Error ? cause.message : String(cause)
  return new StorageError(`会话日志保存失败（${phase}）：${detail}`, durableSeq, { phase, cause })
}

/** 只在持锁扫描后使用。开卷、补发和追加沿用同一份前缀，绝不重新序列化旧记录。 */
export async function openVerifiedLog(history: HistoryPrefix, io = realIo): Promise<JsonlLog> {
  const { dir, sessionId, filePath, events: stored, order, prefix, confirmedSeq } = history
  const digest = createHash('sha256')
  let byteOffset = 0
  // 仅在一条完整记录的换行后取摘要快照。即使同批又开了新轮，凭据也停在结束行。
  const extend = (bytes: Buffer, last: SessionEvent | undefined): ConfirmedCredential | undefined => {
    digest.update(bytes)
    byteOffset += bytes.length
    if (last?.type !== 'turn/end') {return undefined}
    return {
      v: 1, sessionId, terminalSeq: last.seq, byteBoundary: byteOffset,
      prefixSha256: digest.copy().digest('hex'),
    }
  }

  let durable = confirmedSeq
  const existing = extend(prefix, stored.at(-1))
  let opening: FileHandle | undefined
  let phase: StoragePhase = 'open'
  try {
    await mkdir(dirname(filePath), { recursive: true })
    opening = await io.open(filePath)
    if ((await stat(filePath)).size !== prefix.length) {
      throw new Error('日志长度与已校验的前缀不一致')
    }
    if (prefix.length > 0) {
      await io.fsync(opening)
      durable = stored.length
    }
    if (existing && existing.terminalSeq > confirmedSeq) {
      phase = 'publish'
      await io.publishCredential(existing, dir)
    }
  } catch (err) {
    try {
      await opening?.close()
    } catch (closeError) {
      throw failure(phase, durable, new AggregateError([err, closeError], '开卷和关闭均失败', { cause: err }))
    }
    throw failure(phase, durable, err)
  }
  const handle = opening
  let pending: Buffer[] = []
  let pendingCredential: ConfirmedCredential | undefined
  let failed: StorageError | null = null
  let closed = false
  let writeMs = 0
  let syncMs = 0
  let inflight = Promise.resolve()

  const flush = async (): Promise<void> => {
    if (pending.length === 0) {return}
    // 首个 await 前冻结本批的三个事实。同步期间的追加只属于下一批。
    const bytes = Buffer.concat(pending)
    const frozenEnd = stored.length
    const credential = pendingCredential
    pending = []
    pendingCredential = undefined
    let phase: StoragePhase = 'write'
    try {
      const start = performance.now()
      await writeFully((chunk) => io.write(handle, chunk), bytes)
      const written = performance.now()
      writeMs += written - start
      phase = 'fsync'
      await io.fsync(handle)
      syncMs += performance.now() - written
      durable = frozenEnd
      if (credential) {
        phase = 'publish'
        await io.publishCredential(credential, dir)
      }
    } catch (err) {
      failed = failure(phase, durable, err)
      throw failed
    }
  }

  return {
    sessionId,
    append(event) {
      if (failed) {throw failed}
      if (closed) {throw new Error('日志已关闭')}
      const seq = stored.length + 1
      const line = serializeEvent({ ...event, seq, ts: new Date().toISOString() })
      const full = order.read(line, sessionId, seq)
      if (typeof full === 'string') {throw new Error(`拒绝追加第 ${seq} 条记录：${full}`)}
      const bytes = Buffer.from(`${line}\n`)
      pendingCredential = extend(bytes, full) ?? pendingCredential
      stored.push(full)
      pending.push(bytes)
      return full
    },
    sync() {
      if (closed) {return Promise.reject(new Error('日志已关闭'))}
      // 任一批失败后链永久拒绝，已排队的批次也不能写入。
      inflight = inflight.then(flush)
      return inflight
    },
    async close() {
      if (closed) {return}
      closed = true
      try {
        await handle.close()
      } catch (err) {
        failed ??= failure('close', durable, err)
        throw failed
      }
    },
    get lastSeq() {return stored.length},
    get failure() {return failed},
    get durableSeq() {return durable},
    get events() {return stored},
    get writeMs() {return writeMs},
    get syncMs() {return syncMs},
    filePath,
  }
}
