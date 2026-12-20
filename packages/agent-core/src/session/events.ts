// session/events.ts - 会话事件：唯一真相源的类型定义
// 只追加、按 seq 有序。模型可见 ⟺ 已记录：发给模型的一切必须能从这里重建（#36 组装器消费）
// 不存鉴权信息；思考签名只为协议回传保留，投影给 UI 时剥掉
// 序列化对（serializeEvent/parseEventLine）也住在这里：格式知识与类型同源，
// 版本演进时类型与编码不会脱节——索引（seq/turnId 检索）永远能从日志重建
import type { AssistantMessage, ContentBlock } from '@tiny-agent/provider/types'

type Base = {
  /** 由日志在追加时分配，从 1 连续递增 */
  seq: number
  /** UTC ISO 时间戳 */
  ts: string
  sessionId: string
  turnId: string
}

/** 本步请求的快照：固定历史截止序号与生效设置，后续变更不影响旧快照 */
export type StepSnapshot = {
  /** 本步可见的历史截止 seq：组装时只取 seq <= 此值的事件 */
  historyCutoffSeq: number
  model: string
  system?: unknown
  dynamicContext?: unknown
  tools: unknown[]
  /** model/messages/tools/system 之外的请求选项（max_tokens 等） */
  options: Record<string, unknown>
}

export type SessionEvent =
  | (Base & { type: 'turn/start'; input: string })
  | (Base & { type: 'step/start'; stepId: number } & StepSnapshot)
  | (Base & {
      type: 'assistant/message'
      stepId: number
      /** 完整助手消息（含思考签名，供回传） */
      message: AssistantMessage
      stopReason: string
      /** 原始 usage（每步最后一份）；跨步合计与输入合并是投影的职责 */
      usage?: unknown
      /** 本步模型耗时（单调时钟毫秒） */
      durationMs: number
      /** 首段非空正文等待时间；纯工具步没有正文为 null */
      firstTextMs: number | null
    })
  | (Base & { type: 'tool/start'; stepId: number; callId: string; name: string; input: unknown })
  | (Base & {
      type: 'tool/result'
      stepId: number
      callId: string
      /** 结果自描述：整批校验失败的回传没有对应 start，靠它仍可解读 */
      name: string
      /** 实际回传给模型的文本（限长后），失败含错误内容 */
      content: string
      isError: boolean
      durationMs: number
      /** 截断信息（#41 落地前缺省） */
      truncated?: boolean
      originalBytes?: number
      modelBytes?: number
      /** 取消、失败或恢复时补齐的结果。not_started=从未执行；unknown=已开始但结局不明。 */
      state?: 'not_started' | 'unknown'
    })
  | (Base & {
      type: 'turn/end'
      /** completed=有完整答案；failed=整轮失败；interrupted=取消或进程中断（B3/B6 完善） */
      status: 'completed' | 'failed' | 'interrupted'
      /** 仅 completed：最终答案全文。半截流式文字永不被当作答案 */
      answer?: string
      error?: { kind: string; message: string }
    })

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

/** 追加时由调用方提供的形态（seq/ts 由日志填充） */
export type NewSessionEvent = DistributiveOmit<SessionEvent, 'seq' | 'ts'>

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

/** 核心校验入口编号：带连字符的小写 UUID v4（Web/CLI 用 crypto.randomUUID 生成） */
export function isValidId(id: string): boolean {
  return UUID_V4.test(id)
}

export const textOfMessage = (content: ContentBlock[]): string =>
  content.filter((block) => block.type === 'text').map((block) => block.text).join('')

// ── JSONL 线格式 ────────────────────────────────────────────────
// 每行一个完整事件 JSON，外加 v（格式版本）。恢复（#27）按行解析、
// 按 seq 校验连续性；版本不一致的行拒绝沉默吞掉——诚实报坏。

/** 当前线格式版本。结构变更时递增并在 parseEventLine 处理旧版 */
export const EVENT_LINE_VERSION = 1

/** 事件 → 一行 JSONL（不含换行符） */
export function serializeEvent(event: SessionEvent): string {
  return JSON.stringify({ v: EVENT_LINE_VERSION, ...event })
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isIndex = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

const isDuration = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0

function isBlock(block: unknown): block is ContentBlock {
  if (!isRecord(block)) {return false}
  switch (block.type) {
    case 'text':
      return typeof block.text === 'string'
    case 'thinking':
      return typeof block.thinking === 'string'
        && (block.signature === undefined || typeof block.signature === 'string')
    case 'tool_use':
      return typeof block.id === 'string' && block.id !== '' && typeof block.name === 'string' && 'input' in block
    default:
      return false
  }
}

/** 只校验单行能证明的事实；跨行的轮次、步骤和调用关系由扫描器校验。 */
function hasEventShape(rec: unknown): rec is SessionEvent & { v: number } {
  if (!isRecord(rec) || rec.v !== EVENT_LINE_VERSION || !isIndex(rec.seq) || rec.seq === 0
    || typeof rec.ts !== 'string' || typeof rec.sessionId !== 'string'
    || typeof rec.turnId !== 'string' || !isValidId(rec.turnId)) {return false}
  switch (rec.type) {
    case 'turn/start':
      return typeof rec.input === 'string'
    case 'step/start':
      return isIndex(rec.stepId) && typeof rec.model === 'string'
        && isIndex(rec.historyCutoffSeq) && rec.historyCutoffSeq < rec.seq
        && Array.isArray(rec.tools) && isRecord(rec.options)
    case 'assistant/message':
      return isIndex(rec.stepId) && typeof rec.stopReason === 'string'
        && isRecord(rec.message) && rec.message.role === 'assistant'
        && Array.isArray(rec.message.content) && rec.message.content.every(isBlock)
        && isDuration(rec.durationMs) && (rec.firstTextMs === null || isDuration(rec.firstTextMs))
    case 'tool/start':
      return isIndex(rec.stepId) && typeof rec.callId === 'string' && typeof rec.name === 'string' && 'input' in rec
    case 'tool/result':
      return isIndex(rec.stepId) && typeof rec.callId === 'string' && isDuration(rec.durationMs)
        && typeof rec.name === 'string' && typeof rec.content === 'string' && typeof rec.isError === 'boolean'
        && (rec.state === undefined || (rec.isError && (rec.state === 'unknown' || rec.state === 'not_started')))
        && (rec.truncated === undefined || typeof rec.truncated === 'boolean')
        && (rec.originalBytes === undefined || isIndex(rec.originalBytes))
        && (rec.modelBytes === undefined || isIndex(rec.modelBytes))
    case 'turn/end':
      if (rec.status === 'completed') {return typeof rec.answer === 'string' && rec.error === undefined}
      return (rec.status === 'failed' || rec.status === 'interrupted') && rec.answer === undefined
        && isRecord(rec.error) && typeof rec.error.kind === 'string' && typeof rec.error.message === 'string'
    default:
      return false
  }
}

/**
 * 一行 JSONL → 事件。解析失败/版本不符/语义形状非法返回 null——调用方决定
 * 是拒绝整份日志还是跳过（恢复策略的选择权在恢复层，不在格式层）。
 * 语义校验在这里而非扫描层：线格式层是唯一知道「什么算一个事件」的地方
 */
export function parseEventLine(line: string): SessionEvent | null {
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch {
    return null
  }
  if (!hasEventShape(raw)) {return null}
  const { v: _v, ...event } = raw
  void _v
  return event
}
