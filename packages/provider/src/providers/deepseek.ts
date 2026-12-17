// providers/deepseek.ts - DeepSeek 厂商层：只有事实，没有协议
// 本文件的全部职责：URL 在哪、用什么头鉴权、有哪些模型——
// 协议解析在 api/anthropic-messages.ts（方言层），本文件一个 SSE 字节都不认识。
import { streamAnthropicMessages } from '../api/anthropic-messages.js'
import { streamOpenAiCompletions } from '../api/openai-completions.js'
import type { ModelEvent, ModelInput } from '../types.js'

export type DeepSeekDeps = {
  apiKey: string
  upstreamOrigin?: string
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}

const DEFAULT_UPSTREAM = 'https://api.deepseek.com'

/**
 * DeepSeek 模型目录：provider 层锚定的模型事实。
 * 证据来源：GET /models 实测（2026-01）+ pi-ai catalog 交叉验证。
 *   deepseek-flash   = DeepSeek-V4.1-Flash，context_window 1048576（1 Mi token），
 *                      max_output_tokens 393216（384 Ki），输入 text+image
 *   deepseek-v4-pro  = DeepSeek-V4-Pro，同上窗口，输入仅 text
 * 注意 1 Mi 是 1024×1024 不是百万整——实测 409K token 输入照常 200 与此一致。
 *
 * 这里只放事实、不放机制。未来的消费者（每个都该直接读这张表而不是自己猜）：
 *   · 压缩触发（#37）：usage.inputTokens / contextWindow 到阈值就压缩
 *   · 静默超窗检测：上游收下超限请求不报错时，usage.input > contextWindow 是唯一信号
 *     （pi-ai 证据：z.ai 等 provider 确实会静默超窗；DeepSeek 是否如此未验证）
 *   · UI 上下文用量条：占比 = 输入 token / contextWindow
 * 缓存经济性佐证（pi-ai catalog 定价，美元/M token）：flash 输入 0.3、
 * cache_read 0.006——命中缓存的前缀便宜 50 倍，这就是 build.ts 四条缓存纪律的账。
 */
export type DeepSeekModelInfo = {
  /** 上下文窗口 token 数 */
  contextWindow: number
  /** 单次输出上限 token 数 */
  maxOutputTokens: number
}

export const DEEPSEEK_MODELS: Record<string, DeepSeekModelInfo> = {
  'deepseek-flash': { contextWindow: 1_048_576, maxOutputTokens: 393_216 },
  'deepseek-v4-pro': { contextWindow: 1_048_576, maxOutputTokens: 393_216 },
}

// ── 方言的平等公民性 ─────────────────────────────────────────────
// DeepSeek 官方同时提供两种方言端点，没有谁是「默认」：
// 论血统 OpenAI 兼容端点才是原生 API（anthropic 端点是后加的兼容层），
// 论能力两者在 thinking/工具/缓存上等价。用哪个是部署配置决策（上层
// config 选择），本层只保证两种都真实可用、命名对称不暗示优先级。

/**
 * DeepSeek 流式调用（anthropic messages 方言）：厂商事实装配 + 方言层委托。
 * 本函数的全部工作是拼 endpoint——URL 路径与 x-api-key 鉴权是仅有的厂商知识。
 */
export async function* streamDeepSeekAnthropic(
  input: ModelInput,
  { apiKey, upstreamOrigin = DEFAULT_UPSTREAM, fetchImpl, signal }: DeepSeekDeps
): AsyncGenerator<ModelEvent, void, void> {
  yield* streamAnthropicMessages(
    input,
    {
      url: `${upstreamOrigin}/anthropic/v1/messages`,
      headers: { 'x-api-key': apiKey },
    },
    { ...(fetchImpl !== undefined ? { fetchImpl } : {}), ...(signal !== undefined ? { signal } : {}) }
  )
}

/**
 * DeepSeek 流式调用（OpenAI chat completions 方言）。
 * 两种方言的厂商知识差异全部体现在这两个函数里：
 *   anthropic 方言：/anthropic/v1/messages + x-api-key
 *   OpenAI 方言：  /chat/completions + Bearer（实测 2026-01）
 */
export async function* streamDeepSeekOpenAi(
  input: ModelInput,
  { apiKey, upstreamOrigin = DEFAULT_UPSTREAM, fetchImpl, signal }: DeepSeekDeps
): AsyncGenerator<ModelEvent, void, void> {
  yield* streamOpenAiCompletions(
    input,
    {
      url: `${upstreamOrigin}/chat/completions`,
      headers: { authorization: `Bearer ${apiKey}` },
    },
    { ...(fetchImpl !== undefined ? { fetchImpl } : {}), ...(signal !== undefined ? { signal } : {}) }
  )
}
