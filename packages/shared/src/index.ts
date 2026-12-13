/** server /api/health 的响应体类型，web/server 共用 */
export interface HealthStatus {
  ok: true
  service: string
}

/**
 * POST /api/chat 的请求体（Anthropic Messages 兼容协议的最低要求）。
 * 其余字段（stream、max_tokens、tools 等）原样透传给上游，不在此声明。
 */
export interface ChatRequest {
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
