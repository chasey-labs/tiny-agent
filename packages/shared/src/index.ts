/** server /api/health 的响应体类型，web/server 共用 */
export interface HealthStatus {
  ok: true
  service: string
}

/**
 * POST /api/chat 的请求体（Anthropic Messages 兼容协议的最低要求）。
 * 其余字段（stream、max_tokens、tools 等）原样透传给上游，不在此声明。
 */
export type ChatRequest = {
  model: string
  messages: unknown[]
}

/** 把 unknown 收窄成 ChatRequest：只校验转发所必需的字段 */
export const isChatRequest = (value: unknown): value is ChatRequest =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as ChatRequest).model === 'string' &&
  (value as ChatRequest).model.length > 0 &&
  Array.isArray((value as ChatRequest).messages)

/** server 错误响应的统一形状（上游错误透传时不在此列，原样返回上游错误体） */
export interface ApiErrorBody {
  error: { message: string }
}

/**
 * AgentEvent：server → web 的 UI 协议（/api/chat 的 SSE 事件载荷）。
 * 渲染的是 Agent 的行为流——想了什么、说了什么、花了多少、何时结束、出了什么错。
 * 未来 loop 执行工具时扩展 tool_started / tool_output / tool_finished，UI 协议不变式：done 是唯一完整终界。
 */
export type AgentEvent =
  /** 正文增量（打字机） */
  | { type: 'text'; text: string }
  /** 思考增量（折叠卡） */
  | { type: 'thinking'; text: string }
  /** 累计用量，每轮一次，done 之前。跨步相加得出；某步缺报时 incomplete=true，不当作零 */
  | { type: 'usage'; usage: unknown; incomplete?: boolean }
  /** 工具开始执行（loop 校验通过后逐个发出），callId 配对三件事 */
  | { type: 'tool_started'; callId: string; name: string; input: unknown }
  /** 工具产出（错误时携带错误文本），UI 据此渲染卡片内容 */
  | { type: 'tool_output'; callId: string; output: string }
  /** 工具收尾：isError 区分执行失败与成功，取消不是工具失败 */
  | { type: 'tool_finished'; callId: string; isError: boolean }
  /** 唯一完整终界；done 之前流结束一律按不完整处理 */
  | { type: 'done' }
  /** 统一错误形态。kind：http=流开始前非 200；stream=上游错误帧；interrupted=流不完整中断（模型断流）；cancelled=用户主动停止本轮；storage_error=会话记录持久化失败（含最后确认 seq）；network=上游不可达；invalid=回复内容不可用（截断/拒答/协议矛盾等）；step_limit=轮内步数超限；context_limit=模型明确报上下文超限 */
  | {
      type: 'error'
      kind:
        | 'http'
        | 'stream'
        | 'interrupted'
        | 'network'
        | 'invalid'
        | 'step_limit'
        | 'context_limit'
        | 'cancelled'
        | 'storage_error'
      message: string
      status?: number
    }
