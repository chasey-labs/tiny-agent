// session/jsonl.ts - JSONL 持久化日志：sessions/<id>.jsonl
// 核心语义：append 接受进内存（未持久），sync 写盘+fsync 后才算确认——
// 「持久化先于进度」的门控由 loop 在前进点 await sync() 兑现。
// 失败闩锁：一旦写/同步失败，实例永久进入失败态——拒绝后续追加
// （不补写虚假记录），durableSeq 停在最后确认位置（内存态，上报不靠写盘）。
import type { FileHandle } from 'node:fs/promises'
import type { ConfirmedCredential } from './confirmed.js'
import type { SessionLog } from './memory.js'
import { readHistory } from './scan.js'
import { openVerifiedLog } from './writer.js'

// 包对外只公开日志诊断；含凭据和后续写入状态的 readHistory 留在包内。
export { scanJsonl, type LogScan } from './scan.js'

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

/**
 * 打开（或创建）会话日志文件用于写入。追加模式打开：既有内容不动，
 * 多轮连续性与崩溃续写都靠 append-only 天然成立。
 * 纪律：开卷扫描 untrusted 即抛错拒绝——「无法确认历史」时一切新写都是赌博。
 * 调用方（session 层）必须先持有会话写锁：扫描+打开在锁内才与原子的重验等价。
 */
export async function createJsonlLog({ dir, sessionId, io }: JsonlLogDeps): Promise<JsonlLog> {
  const scan = await readHistory(dir, sessionId, 'write')
  if (scan.kind === 'untrusted') {
    throw new Error(`拒绝写入：${scan.reason}`)
  }
  if (scan.kind === 'torn') {
    throw new Error(`拒绝写入：日志尾部有 ${scan.trailingBytes} 字节撕裂残片，请先恢复`)
  }
  return openVerifiedLog(scan, io)
}
