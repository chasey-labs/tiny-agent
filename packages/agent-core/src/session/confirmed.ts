// session/confirmed.ts - 持久化凭据：「确认保存成功」的可验证证据（#27 V2 落地）
//
// 要回答的问题：读者读到 turn/end 字节，凭什么相信它已持久？
// 跨进程读者无法知道写者 fsync 到哪——但写者自己可以留下证据：
//   推理链：凭据存在且校验吻合 ⟹ 写者曾真实完成 ≤terminalSeq 的 fsync
//          ⟹ 那些字节真持久（fsync 一旦完成不可撤销）
// 凭据本身也是 fsync 过的文件——它与日志同寿，不比日志更脆弱。
//
// 凭据可重建不代表可伪造：恢复者持写锁后自己 fsync 日志再补发——
// 确权的是「现在」不是「上次」，不反推历史同步成功（#48 V2 评审纪律）。
// 只增前移：凭据只随更新的终态前移，T2 启动不使 T1 降级（append-only
// 保证旧字节永不移动，确认过前缀的凭据对旧终态持续有效）。
import { createHash } from 'node:crypto'
import { parseEventLine } from './events.js'
import { open, readFile, rename } from 'node:fs/promises'
import { join } from 'node:path'

/** 凭据文件格式。byteBoundary + prefixSha256 防凭据与日志错配：
    读者读日志前 byteBoundary 字节验哈希，吻合才证明这份凭据说的就是这份日志 */
export type ConfirmedCredential = {
  v: 1
  sessionId: string
  /** 已确认持久的最后一个 turn/end 的 seq——确认界：任何 seq ≤ 它的终态都在持久区内 */
  terminalSeq: number
  /** 日志文件在 terminalSeq 记录末尾的字节偏移（append-only：此前缀永不变化） */
  byteBoundary: number
  /** 日志前 byteBoundary 字节的 sha256（hex） */
  prefixSha256: string
}

export const credentialPath = (dir: string, sessionId: string) =>
  join(dir, 'sessions', `${sessionId}.confirmed.json`)

/** 计算日志前缀的凭据字段：读前 byteBoundary 字节并哈希 */
export async function hashPrefix(filePath: string, byteBoundary: number): Promise<string> {
  const handle = await open(filePath, 'r')
  try {
    const buf = Buffer.alloc(byteBoundary)
    const { bytesRead } = await handle.read(buf, 0, byteBoundary, 0)
    if (bytesRead < byteBoundary) {
      throw new Error(`日志短于凭据边界（${bytesRead} < ${byteBoundary}）：文件被外力截短`)
    }
    return createHash('sha256').update(buf).digest('hex')
  } finally {
    await handle.close()
  }
}

/** 字节计数的写全循环：write 合法部分返回（与 jsonl flush 同一纪律）——
    字节数不核，短写残缺凭据会被 rename 覆盖掉完好的旧凭据（P1-3） */
export async function writeFully(
  write: (bytes: Buffer) => Promise<{ bytesWritten: number }>,
  bytes: Buffer,
): Promise<void> {
  let offset = 0
  while (offset < bytes.length) {
    const res = await write(bytes.subarray(offset))
    if (res.bytesWritten <= 0) {
      throw new Error('写入零进展：字节数为 0 的 write 在重试下不会自愈')
    }
    offset += res.bytesWritten
  }
}

/** 原子发布凭据：临时文件写全（字节计数）+ fsync + 关闭成功后才能 rename 替换。
    任一环节失败抛错——旧凭据原样保留：残缺证据永不覆盖有效证据 */
export async function publishCredential(credential: ConfirmedCredential, dir: string): Promise<void> {
  const finalPath = credentialPath(dir, credential.sessionId)
  const tmpPath = `${finalPath}.tmp`
  const handle = await open(tmpPath, 'w')
  try {
    await writeFully((bytes) => handle.write(bytes), Buffer.from(JSON.stringify(credential), 'utf8'))
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(tmpPath, finalPath) // 同目录 rename 原子替换——读者要么看到旧版要么看到新版
}

/** 读取并校验凭据形状。文件不存在/损坏/形状非法都返回 null——缺凭据不是错误，是 observed */
export async function readCredential(dir: string, sessionId: string): Promise<ConfirmedCredential | null> {
  let raw: string
  try {
    raw = await readFile(credentialPath(dir, sessionId), 'utf8')
  } catch {
    return null
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (
      parsed.v !== 1
      || parsed.sessionId !== sessionId
      || typeof parsed.terminalSeq !== 'number'
      || typeof parsed.byteBoundary !== 'number'
      || typeof parsed.prefixSha256 !== 'string'
    ) {
      return null
    }
    return parsed as unknown as ConfirmedCredential
  } catch {
    return null
  }
}

export type CredentialCheck = 'valid' | 'conflict'

/** 凭据与日志的对质：valid=证据吻合；conflict=凭据与原件互相矛盾。
    conflict 的每种形态都意味着外力动过文件（append-only+行边界纪律下，
    正常写盘路径不可能产生这些错位）：
      - 文件短于凭据边界——字节被移除（合法截断永远够不到已确认前缀）
      - 前缀哈希不吻合——同位置的字节内容变了
      - 边界不在换行后/边界行不是 terminalSeq 本尊——声明的结构与日志不符
    IO 错误抛出让调用方决定（操作失败不是证据结论，恢复可以稍后重试） */
export async function checkCredential(
  credential: ConfirmedCredential,
  logFilePath: string,
): Promise<CredentialCheck> {
  const handle = await open(logFilePath, 'r')
  try {
    const buf = Buffer.alloc(credential.byteBoundary)
    const { bytesRead } = await handle.read(buf, 0, credential.byteBoundary, 0)
    if (bytesRead < credential.byteBoundary) {return 'conflict'} // 字节被外力移除
    if (createHash('sha256').update(buf).digest('hex') !== credential.prefixSha256) {return 'conflict'}
    if (buf[buf.length - 1] !== 0x0a) {return 'conflict'} // 边界不在换行后——声明的不是整行前缀
    const lineStart = buf.lastIndexOf(0x0a, buf.length - 2) + 1
    const last = parseEventLine(buf.subarray(lineStart, buf.length - 1).toString('utf8'))
    if (!last || last.type !== 'turn/end' || last.seq !== credential.terminalSeq) {return 'conflict'}
    return 'valid'
  } finally {
    await handle.close()
  }
}

/** 核对凭据与日志：证据吻合才算 confirmed。任何校验失败都是 observed——不是错误 */
export async function verifyCredential(
  credential: ConfirmedCredential,
  logFilePath: string,
): Promise<boolean> {
  try {
    return await checkCredential(credential, logFilePath) === 'valid'
  } catch {
    return false // 日志读不出——无法吻合，诚实报 observed
  }
}
