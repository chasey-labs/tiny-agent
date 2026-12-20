// session/confirmed.ts - 持久化凭据：「确认保存成功」的可验证证据（#27 V2 落地）
//
// 要回答的问题：读者读到 turn/end 字节，凭什么相信它已持久？
// 跨进程读者无法知道写者 fsync 到哪——但写者自己可以留下证据：
//   推理链：凭据存在且校验吻合 ⟹ 写者曾真实完成 ≤terminalSeq 的 fsync
//          ⟹ 那些字节真持久（fsync 一旦完成不可撤销）
// 恢复者持写锁后自己 fsync 日志再补发，不反推历史同步成功。
// 只增前移：凭据只随更新的终态前移，T2 启动不使 T1 降级（append-only
// 保证旧字节永不移动，确认过前缀的凭据对旧终态持续有效）。
import { isUtf8 } from 'node:buffer'
import { createHash } from 'node:crypto'
import { readFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { parseEventLine } from './events.js'
import { writeFully, writeThenPublish } from './file-io.js'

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

/** 原子发布凭据：临时文件写全（字节计数）+ fsync + 关闭成功后才能 rename 替换。
    任一环节失败抛错——旧凭据原样保留：残缺证据永不覆盖有效证据 */
export async function publishCredential(credential: ConfirmedCredential, dir: string): Promise<void> {
  const finalPath = credentialPath(dir, credential.sessionId)
  const tmpPath = `${finalPath}.tmp`
  await writeThenPublish(tmpPath, 'w', async (handle) => {
    await writeFully((bytes) => handle.write(bytes), Buffer.from(JSON.stringify(credential), 'utf8'))
    await handle.sync()
  }, () => rename(tmpPath, finalPath))
}

export class CredentialConflict extends Error {}

function isCredential(value: unknown): value is ConfirmedCredential {
  if (typeof value !== 'object' || value === null) {return false}
  return 'v' in value && value.v === 1
    && 'sessionId' in value && typeof value.sessionId === 'string'
    && 'terminalSeq' in value && typeof value.terminalSeq === 'number'
    && Number.isSafeInteger(value.terminalSeq) && value.terminalSeq > 0
    && 'byteBoundary' in value && typeof value.byteBoundary === 'number'
    && Number.isSafeInteger(value.byteBoundary) && value.byteBoundary > 0
    && 'prefixSha256' in value && typeof value.prefixSha256 === 'string'
    && /^[0-9a-f]{64}$/.test(value.prefixSha256)
}

/** 只有文件不存在才返回 null。坏凭据与读盘故障都不能授权重建。 */
export async function readCredential(dir: string, sessionId: string): Promise<ConfirmedCredential | null> {
  let raw: Buffer
  try {
    raw = await readFile(credentialPath(dir, sessionId))
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') {return null}
    throw err
  }
  if (!isUtf8(raw)) {throw new CredentialConflict('持久化凭据不是有效的 UTF-8')}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.toString('utf8'))
  } catch (err) {
    throw new CredentialConflict('持久化凭据不是合法的 JSON', { cause: err })
  }
  if (!isCredential(parsed) || parsed.sessionId !== sessionId) {
    throw new CredentialConflict('持久化凭据格式错误或属于其他会话')
  }
  return parsed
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
  log: string | Buffer,
): Promise<CredentialCheck> {
  if (!isCredential(credential)) {return 'conflict'}
  let bytes = log
  if (typeof bytes === 'string') {
    try {
      bytes = await readFile(bytes)
    } catch (err) {
      if (err instanceof Error && 'code' in err && err.code === 'ENOENT') {return 'conflict'}
      throw err
    }
  }
  // 边界来自不可信的文件，不能按声明的长度分配内存。
  const end = credential.byteBoundary
  if (end > bytes.length || bytes[end - 1] !== 0x0a) {return 'conflict'}
  const lineStart = bytes.lastIndexOf(0x0a, end - 2) + 1
  const last = parseEventLine(bytes.subarray(lineStart, end - 1).toString('utf8'))
  if (last?.type !== 'turn/end' || last.seq !== credential.terminalSeq
    || last.sessionId !== credential.sessionId) {return 'conflict'}
  const digest = createHash('sha256').update(bytes.subarray(0, end)).digest('hex')
  return digest === credential.prefixSha256 ? 'valid' : 'conflict'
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
