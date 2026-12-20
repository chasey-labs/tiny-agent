// session/recover.ts - 崩溃恢复本体（#27 心脏）
//
// 兑现三票的崩溃语义：#24 的记录、#25 的门控、#26 的互斥在这里汇合——
// 日志里没有什么，什么就没发生过（门控定理）：
//   assistant/message 声明了 tool_use
//     ├─ 无 tool/start   → 工具绝未执行（#25 门控：tool/start 未 fsync 不许执行）
//     │                   → 补 not_started——不是猜测，是门控推出的定理
//     ├─ 有 start 无结果  → 不可区分「没来得及执行」与「执行完没存上」
//     │                   → 补 unknown——真实世界可能已变，诚实是唯一选择
//     └─ 结果已落盘       → 不动，原结果就是事实
//
// 恢复自身的崩溃安全：补缺+turn/end 一批一次 sync——恢复半截再崩，
// 重入扫描时已补的命中配对跳过、缺着的再补（append-only 幂等红利）。
// 确权纪律（#48 V2 评审归档）：不反推上次同步成功——持锁后自己 fsync
// 一次面向未来确权，再补发凭据；只凭锁空闲或可读行数确认是假装。
import { mkdir, open, readFile, stat } from 'node:fs/promises'
import { createJsonlLog, scanJsonl, type JsonlIo } from './jsonl.js'
import { tryAcquireWriteLock } from './lock.js'
import { reconcileToolPairing } from './reconcile.js'
import { checkCredential, hashPrefix, publishCredential, readCredential } from './confirmed.js'
import { isValidId, type SessionEvent } from './events.js'
import { SubmitError } from './memory.js'
import { dirname, join } from 'node:path'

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

const locksDirOf = (dir: string) => join(dir, 'sessions', 'locks')
const writeLockPath = (dir: string, sessionId: string) => join(locksDirOf(dir), `${sessionId}.write.lock`)
const logPath = (dir: string, sessionId: string) => join(dir, 'sessions', `${sessionId}.jsonl`)

/** 持写锁者自己 fsync 日志文件：此后文件全部既有内容真持久（面向未来确权）。
    fsync 按文件不按写者——前任写者崩在 write/fsync 之间的字节经这次同步
    才获得持久性证据；这不是反推历史，是证据的现场制造 */
async function selfFsync(filePath: string): Promise<void> {
  const handle = await open(filePath, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/** 隔离撕裂尾：先按原始字节备份残片（截断是破坏性操作，证据必须留存），
    再截到最近换行、fsync。半截字节从来不是有效记录——前缀才是真相。
    备份纪律（P1-5）：独占创建唯一名（固定时钟/连跑都不能覆盖旧证据），
    备份文件与所在目录双 sync——目录项不持久，断电后备份等于从未存在；
    备份失败的任何形态都放弃截断保留原件 */
async function quarantineTornTail(filePath: string): Promise<void> {
  const bytes = await readFile(filePath)
  const lastNewline = bytes.lastIndexOf(0x0a)
  if (lastNewline === bytes.length - 1) {return} // 恰好整行结尾，无残片
  const fragment = bytes.subarray(lastNewline + 1)

  let backup: Awaited<ReturnType<typeof open>> | null = null
  for (let attempt = 0; attempt < 100 && !backup; attempt++) {
    backup = await open(`${filePath}.torn-backup-${Date.now()}-${process.pid}-${attempt}`, 'wx').catch(() => null)
  }
  if (!backup) {
    throw new Error('无法独占创建残片备份：放弃截断，原件保留')
  }
  try {
    await backup.write(fragment)
    await backup.sync() // 内容持久
  } finally {
    await backup.close()
  }
  const dirHandle = await open(dirname(filePath), 'r')
  try {
    await dirHandle.sync() // 目录项持久——此后备份的存在不依赖易失页缓存
  } finally {
    await dirHandle.close()
  }

  const handle = await open(filePath, 'r+')
  try {
    await handle.truncate(lastNewline + 1)
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/** 最新终态的 seq（turn/end 是收官记录；无终态返回 0） */
function latestTerminalSeq(events: readonly SessionEvent[]): number {
  let latest = 0
  for (const e of events) {
    if (e.type === 'turn/end') {latest = e.seq}
  }
  return latest
}

export async function recoverSession(deps: RecoverDeps, sessionId: string): Promise<RecoveryVerdict> {
  if (!isValidId(sessionId)) {
    throw new SubmitError('invalid', 'sessionId 须为带连字符的小写 UUID v4')
  }
  const { dir, io } = deps
  const file = logPath(dir, sessionId)
  await mkdir(locksDirOf(dir), { recursive: true })

  // 只取写锁、不反向申请接收锁——锁序无环（#26 结构保证）。
  // 拿不到就是 busy：活写者与崩写者在锁上不可区分，而猜测就是双跑的种子
  const writeLock = tryAcquireWriteLock(writeLockPath(dir, sessionId))
  if (!writeLock) {return { kind: 'busy' }}
  try {
    // ── 校验：原件重读，信任从零建立 ──
    const scan = await scanJsonl(file, sessionId)
    if (scan.kind === 'untrusted') {
      return { kind: 'read_only', reason: scan.reason }
    }

    // ── 凭据对质先于一切修改（P1-2）：缺失可补发、有效落后可前移，
    // 但矛盾是外力改证的痕迹——保留两份证据等人工裁决，
    // 日志、尾片、凭据一个字节都不动。覆盖矛盾凭据等于销毁证据 ──
    const existing = await readCredential(dir, sessionId)
    if (existing) {
      const check = await checkCredential(existing, file) // IO 错误上抛：操作失败可重试，不误判
      if (check === 'conflict') {
        return { kind: 'read_only', reason: '持久化凭据与日志原件互相矛盾：文件证据链被外力改动，保留两份证据待人工裁决' }
      }
    }
    if (scan.kind === 'clean' && scan.events.length === 0) {
      return { kind: 'ready' } // 会话不存在或空日志——无需恢复，也不多造一个文件
    }

    // ── 隔离尾片（唯一可修复形态）──
    if (scan.kind === 'torn') {
      await quarantineTornTail(file)
    }

    // ── 面向未来确权：此后 scan 前缀里的每个字节都真持久 ──
    await selfFsync(file)

    // ── 补缺 + 恰好一次收官 ──
    const log = await createJsonlLog({ dir, sessionId, ...(io ? { io } : {}) })
    try {
      const ends = new Set(log.events.filter((e) => e.type === 'turn/end').map((e) => e.turnId))
      const unfinished = [...new Set(
        log.events.filter((e) => e.type === 'turn/start').map((e) => e.turnId),
      )].filter((turnId) => !ends.has(turnId))
      for (const turnId of unfinished) {
        reconcileToolPairing(log, sessionId, turnId, '进程中断')
        log.append({
          type: 'turn/end',
          sessionId,
          turnId,
          status: 'interrupted',
          error: { kind: 'process_interrupted', message: '进程中断：本轮未收官，恢复流程补齐记录——原轮永不续跑' },
        })
        // 补缺与收官同一批一次 sync：要么全持久要么全不在——
        // 恢复半截再崩，重入时已补的命中配对跳过，天然幂等。
        // 批次含 turn/end ⟹ flush 自动发布凭据（机制嵌在文件层，恢复免费继承）
        await log.sync()
      }

      // ── 补发凭据：收官写盘时 flush 已自动发布；这里兜底的是
      //    「历史终态缺凭据」（前任写者崩在 turn/end fsync 与发布之间）──
      const terminal = latestTerminalSeq(log.events)
      if (terminal > 0) {
        const credential = await readCredential(dir, sessionId)
        const fresh = credential !== null
          && credential.terminalSeq >= terminal
          && await checkCredential(credential, file) === 'valid' // 持锁期间无外力——对质结论在开锁时已定，这里只复核前移性
        if (!fresh) {
          // byteBoundary 取当前文件全长：selfFsync/sync 之后全部字节真持久，
          // 确认界覆盖到最新终态——新凭据是真命题，无论旧凭据曾声称什么
          const size = (await stat(file)).size
          await publishCredential({
            v: 1,
            sessionId,
            terminalSeq: terminal,
            byteBoundary: size,
            prefixSha256: await hashPrefix(file, size),
          }, dir)
        }
      }
    } finally {
      await log.close()
    }
    return { kind: 'ready' }
  } finally {
    writeLock.release()
  }
}
