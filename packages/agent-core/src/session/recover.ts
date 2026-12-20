// 恢复只修记录，不执行模型或工具。重入时重新扫描：已落盘的结果不再补写。
import { createHash, randomUUID } from 'node:crypto'
import { link, mkdir, open, readFile, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'
import { isValidId } from './events.js'
import { withFile, writeFully, writeThenPublish } from './file-io.js'
import type { JsonlIo } from './jsonl.js'
import { locksDirOf, tryAcquireWriteLock, writeLockPath, type WriteLock } from './lock.js'
import { StorageError, SubmitError, type StoragePhase } from './memory.js'
import { reconcileToolPairing } from './reconcile.js'
import { readHistory, type HistoryPrefix } from './scan.js'
import { openVerifiedLog, realIo } from './writer.js'

export type RecoveryVerdict =
  /** 会话可用——不等于原任务成功：原轮永不续跑，interrupted 收官是事实记录。
      想继续任务就发新轮，新轮上下文里能看到前轮的半截工作与 unknown 标记 */
  | { kind: 'ready' }
  /** 写锁拿不到——有活写者。绝不凭锁文件年龄/进程暂停猜测崩溃：
      无窗口持锁只能报 busy，等待与重试是调用方的决策 */
  | { kind: 'busy' }
  /** 完整行级腐败（坏行/跳号/孤儿事件/跨会话混入）——保留原件转只读。
      撕裂尾是唯一可修复形态；其余一律不修复不伪装 */
  | { kind: 'read_only'; reason: string }

export type RecoverDeps = {
  dir: string
  /** 与 store 一致的注入缝——验收需要时可控 io 直通恢复路径 */
  io?: JsonlIo
}

/** link 不覆盖旧证据。若上次在发布后、截断前中断，只复用逐字节一致的备份。 */
async function backupTail(filePath: string, cut: number, fragment: Buffer, io: JsonlIo): Promise<void> {
  const digest = createHash('sha256').update(fragment).digest('hex')
  const backup = `${filePath}.torn-backup-${cut}-${digest}`
  const temp = `${backup}.${randomUUID()}.tmp`
  await writeThenPublish(temp, 'wx', async (handle) => {
    await writeFully((chunk) => io.write(handle, chunk), fragment)
    await io.fsync(handle)
  }, async () => {
    try {
      await link(temp, backup)
    } catch (err) {
      if (!(err instanceof Error && 'code' in err && err.code === 'EEXIST')) {throw err}
      if (!(await readFile(backup)).equals(fragment)) {
        throw new Error('同名备份与原始尾片不一致', { cause: err })
      }
    }
    await unlink(temp)
  })
  await withFile(await open(dirname(filePath), 'r'), (handle) => io.fsync(handle))
}

async function quarantineTornTail(scan: HistoryPrefix & { fragment: Buffer }, io: JsonlIo): Promise<void> {
  const { filePath, prefix, fragment, confirmedSeq } = scan
  let phase: StoragePhase = 'backup'
  try {
    await backupTail(filePath, prefix.length, fragment, io)
    phase = 'truncate'
    await withFile(await open(filePath, 'r+'), async (handle) => {
      if ((await handle.stat()).size !== prefix.length + fragment.length) {
        throw new Error('日志长度已改变，拒绝截断')
      }
      await handle.truncate(prefix.length)
      phase = 'fsync'
      await io.fsync(handle)
    })
  } catch (cause) {
    throw new StorageError(`隔离日志尾片失败（${phase}）`, confirmedSeq, { phase, cause })
  }
}

export async function recoverSession(deps: RecoverDeps, sessionId: string): Promise<RecoveryVerdict> {
  if (!isValidId(sessionId)) {
    throw new SubmitError('invalid', 'sessionId 须为带连字符的小写 UUID v4')
  }
  const { dir, io = realIo } = deps
  let writeLock: WriteLock | null
  try {
    await mkdir(locksDirOf(dir), { recursive: true })
    writeLock = tryAcquireWriteLock(writeLockPath(dir, sessionId))
  } catch (cause) {
    throw new StorageError('恢复时无法取得会话写锁', undefined, { phase: 'open', cause })
  }
  if (!writeLock) {return { kind: 'busy' }}
  try {
    const scan = await readHistory(dir, sessionId, 'write')
    if (scan.kind === 'untrusted') {
      return { kind: 'read_only', reason: scan.reason }
    }

    if (scan.kind === 'torn') {
      await quarantineTornTail(scan, io)
    }
    const last = scan.events.at(-1)
    if (!last) {return { kind: 'ready' }}
    const log = await openVerifiedLog(scan, io)
    try {
      // 顺序校验保证只有最后一轮可能尚未结束。
      if (last.type !== 'turn/end') {
        reconcileToolPairing(log, sessionId, last.turnId, '进程中断')
        log.append({
          type: 'turn/end',
          sessionId,
          turnId: last.turnId,
          status: 'interrupted',
          error: { kind: 'process_interrupted', message: '进程中断：本轮未收官，恢复流程补齐记录——原轮永不续跑' },
        })
        await log.sync()
      }
    } finally {
      await log.close()
    }
    return { kind: 'ready' }
  } finally {
    writeLock.release()
  }
}
