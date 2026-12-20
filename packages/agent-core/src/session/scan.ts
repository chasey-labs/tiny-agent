import { isUtf8 } from 'node:buffer'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { ContentBlock } from '@tiny-agent/provider/types'
import { checkCredential, CredentialConflict, readCredential, type ConfirmedCredential } from './confirmed.js'
import { parseEventLine, textOfMessage, type SessionEvent } from './events.js'
import { StorageError } from './memory.js'

type Call = {
  declaration: Extract<ContentBlock, { type: 'tool_use' }>
  status: 'declared' | 'started' | 'resolved'
}

type Step = {
  id: number
  message?: Extract<SessionEvent, { type: 'assistant/message' }>
  calls: Map<string, Call>
  batch?: 'rejected' | 'executing'
  closing: boolean
}

function recordCall(step: Step, event: Extract<SessionEvent, { type: 'tool/start' | 'tool/result' }>): string | null {
  const call = step.calls.get(event.callId)
  if (!call || call.declaration.name !== event.name) {return '调用号或名称与本步声明不符'}
  if (call.status === 'resolved') {
    return event.type === 'tool/result' ? '同一调用有重复结果' : '调用已有结果，不能再次开始'
  }
  if (event.type === 'tool/start') {
    if (call.status === 'started') {return '同一调用重复开始'}
    if (step.batch === 'rejected' || step.closing || step.message?.stopReason !== 'tool_use') {
      return '批次已拒绝或进入收尾，不能再启动工具'
    }
    if (!isDeepStrictEqual(call.declaration.input, event.input)) {return '开始参数与调用声明不符'}
    step.batch = 'executing'
    call.status = 'started'
    return null
  }

  const started = call.status === 'started'
  if (event.state !== undefined) {
    if ((event.state === 'unknown') !== started) {return '补记状态与工具开始记录矛盾'}
    step.closing = true
  } else if (!started) {
    // 只有整批校验失败才有未启动的普通错误结果；这种批次不可能执行过其他项。
    if (!event.isError || step.batch === 'executing') {return '工具结果缺少对应的开始记录'}
    step.batch = 'rejected'
  }
  call.status = 'resolved'
  return null
}

/** 只有最后一个开放步骤可留缺口。跨到下一步或结束轮次后已不能插回缺失记录。 */
class HistoryOrder {
  private readonly seen = new Set<string>()
  private turnId?: string
  private step?: Step

  /** 重开和追加都消费实际的线格式；被拒绝的行不能改变下一条可接受的记录。 */
  read(line: string, sessionId: string, seq: number): SessionEvent | string {
    const event = parseEventLine(line)
    if (!event) {return '解析失败：记录格式或版本错误'}
    if (event.seq !== seq) {return 'seq 不连续'}
    if (event.sessionId !== sessionId) {return '记录属于其他会话'}
    return this.accept(event) ?? event
  }

  private accept(event: SessionEvent): string | null {
    if (event.type === 'turn/start') {
      if (this.turnId !== undefined || this.seen.has(event.turnId)) {return '轮次重叠或重用轮次号'}
      this.seen.add(event.turnId)
      this.turnId = event.turnId
      return null
    }
    if (event.turnId !== this.turnId) {return '孤儿事件：轮次未开始或已结束'}
    const step = this.step
    if (event.type === 'step/start' || event.type === 'turn/end') {
      if (step) {
        for (const [id, call] of step.calls) {
          if (call.status !== 'resolved') {return `调用 ${id} 无结果，不能进入下一步或结束轮次`}
        }
      }
      if (event.type === 'step/start') {
        // v1 会话内只有顺序执行的记录，快照必须覆盖本轮问题和此前所有工具结果。
        if (event.historyCutoffSeq !== event.seq - 1) {return '步骤快照未覆盖此前的完整历史'}
        if (event.stepId !== (step?.id ?? 0) + 1) {return '步骤号必须从 1 连续递增'}
        if (step && (step.message?.stopReason !== 'tool_use' || step.closing)) {return '上一步不可继续'}
        this.step = { id: event.stepId, calls: new Map(), closing: false }
        return null
      }
      if (event.status === 'completed') {
        if (step?.message?.stopReason !== 'end_turn') {return '缺少最终助手消息，不能完成轮次'}
        if (textOfMessage(step.message.message.content) !== event.answer) {return '终态答案与助手消息矛盾'}
      }
      this.step = undefined
      this.turnId = undefined
      return null
    }
    if (!step || event.stepId !== step.id) {return '事件不属于当前步骤'}
    if (event.type !== 'assistant/message') {return recordCall(step, event)}
    if (step.message) {return '同一步有多条助手消息'}
    const calls = new Map<string, Call>()
    for (const block of event.message.content) {
      if (block.type !== 'tool_use') {continue}
      if (calls.has(block.id)) {return '同一步重复声明调用号'}
      calls.set(block.id, { declaration: block, status: 'declared' })
    }
    if (event.stopReason === 'tool_use' && calls.size === 0) {return '缺少工具调用声明'}
    if (event.stopReason === 'end_turn' && calls.size !== 0) {return '最终回答含工具调用'}
    step.message = event
    step.calls = calls
    return null
  }
}

type Untrusted = { kind: 'untrusted'; reason: string }
export type LogScan =
  | { kind: 'clean'; events: SessionEvent[] }
  | { kind: 'torn'; events: SessionEvent[]; trailingBytes: number }
  | Untrusted

const untrusted = (reason: string): Untrusted => ({ kind: 'untrusted', reason })

async function readLogBytes(filePath: string): Promise<Buffer> {
  try {
    return await readFile(filePath)
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') {return Buffer.alloc(0)}
    throw new StorageError('日志读取失败', undefined, { cause: err, phase: 'open' })
  }
}

function scanEvents(bytes: Buffer, sessionId: string, order = new HistoryOrder()): LogScan {
  const events: SessionEvent[] = []
  for (let offset = 0; offset < bytes.length;) {
    const newline = bytes.indexOf(0x0a, offset)
    if (newline < 0) {return { kind: 'torn', events, trailingBytes: bytes.length - offset }}
    const line = bytes.subarray(offset, newline)
    const number = events.length + 1
    if (!isUtf8(line)) {return untrusted(`第 ${number} 行不是有效的 UTF-8`)}
    const event = order.read(line.toString('utf8'), sessionId, number)
    if (typeof event === 'string') {return untrusted(`第 ${number} 行：${event}`)}
    events.push(event)
    offset = newline + 1
  }
  return { kind: 'clean', events }
}

/** 只检查日志本身，供诊断使用。clean 不代表已有保存凭据，也不代表末轮已结束。 */
export async function scanJsonl(filePath: string, expectedSessionId: string): Promise<LogScan> {
  try {
    return scanEvents(await readLogBytes(filePath), expectedSessionId)
  } catch (err) {
    if (err instanceof StorageError) {return untrusted(err.message)}
    throw err
  }
}

export type HistoryPrefix = {
  dir: string
  sessionId: string
  filePath: string
  events: SessionEvent[]
  order: HistoryOrder
  prefix: Buffer
  confirmedSeq: number
}

/** 先读凭据，再用同一份日志字节核对凭据和投影。并发追加至多使读者暂时看到旧的确认界。 */
export async function readHistory(dir: string, sessionId: string, access: 'query' | 'write') {
  let credential: ConfirmedCredential | null | undefined
  try {
    credential = await readCredential(dir, sessionId)
  } catch (err) {
    if (err instanceof CredentialConflict) {return untrusted(err.message)}
    if (access === 'write') {
      throw new StorageError('持久化凭据读取失败', undefined, { phase: 'open', cause: err })
    }
    // 查询仍可展示已读到的终态，但不能确认保存或证明某轮不存在。
  }
  const filePath = join(dir, 'sessions', `${sessionId}.jsonl`)
  let bytes: Buffer
  try {
    bytes = await readLogBytes(filePath)
  } catch (err) {
    if (access === 'query' && err instanceof StorageError) {return untrusted(err.message)}
    throw err
  }
  const order = new HistoryOrder()
  const scan = scanEvents(bytes, sessionId, order)
  if (scan.kind === 'untrusted') {return scan}
  if (credential && await checkCredential(credential, bytes) === 'conflict') {
    return untrusted('持久化凭据与日志原件互相矛盾，保留现场')
  }
  const cut = scan.kind === 'torn' ? bytes.length - scan.trailingBytes : bytes.length
  const history: HistoryPrefix = {
    dir, sessionId, filePath, events: scan.events, order, prefix: bytes.subarray(0, cut),
    confirmedSeq: credential?.terminalSeq ?? 0,
  }
  return { ...scan, ...history, fragment: bytes.subarray(cut), credentialUnavailable: credential === undefined }
}
