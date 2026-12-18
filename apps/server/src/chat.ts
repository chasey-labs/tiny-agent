// chat.ts - POST /api/chat：校验 → loop → AgentEvent SSE 出口
// streaming-only：server 永远以 stream:true 请求上游（适配层负责），请求体不含 stream 字段
import type { Context } from 'hono'
import { isChatRequest, type AgentEvent, type ApiErrorBody } from '@tiny-agent/shared'
import { runLoop } from '@tiny-agent/agent-core/agent/loop'
import { streamDeepSeekAnthropic, streamDeepSeekOpenAi } from '@tiny-agent/provider/deepseek'
import { createWebFetchTool } from '@tiny-agent/agent-core/tools/web-fetch'
import { encodeSse, pumpEvents } from './stream/pump.js'

export type ChatDeps = {
  /** 每次请求时取 Key（未来用户配置热更新时不用重启） */
  getApiKey: () => string | undefined
  /** 模型方言：DeepSeek 两种端点平等，用哪个是部署决策。缺省 openai（DeepSeek 原生协议） */
  dialect?: 'anthropic' | 'openai'
  /** 上游地址，测试时可替换 */
  upstreamOrigin?: string
  /** 测试时替换 fetch */
  fetchImpl?: typeof fetch
}

const errorJson = (message: string): ApiErrorBody => ({ error: { message } })

const SSE_HEADERS = {
  'content-type': 'text/event-stream',
  'cache-control': 'no-cache',
}

export const chatProxy =
  ({ getApiKey, dialect = 'openai', upstreamOrigin, fetchImpl }: ChatDeps) =>
  async (c: Context): Promise<Response> => {
    const apiKey = getApiKey()
    if (!apiKey) {
      return c.json(errorJson('server 未配置 DEEPSEEK_API_KEY'), 503)
    }

    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return c.json(errorJson('请求体不是合法 JSON'), 400)
    }
    if (!isChatRequest(body)) {
      return c.json(errorJson('请求体缺少 model 或 messages 字段'), 400)
    }

    // 客户端断开 → abort 级联：适配层 fetch 中止 + generator 提前退出时 cancel 上游 reader
    const controller = new AbortController()
    c.req.raw.signal.addEventListener('abort', () => controller.abort())

    const deps = {
      apiKey,
      signal: controller.signal,
      ...(upstreamOrigin !== undefined ? { upstreamOrigin } : {}),
      ...(fetchImpl !== undefined ? { fetchImpl } : {}),
    }
    // 方言选择在部署配置层落地：loop 对下方说的是哪种方言无感，
    // 这正是归一化的结构意义——换方言不改 loop 一个字符
    const streamDialect = dialect === 'anthropic' ? streamDeepSeekAnthropic : streamDeepSeekOpenAi
    const agentEvents: AsyncGenerator<AgentEvent, void, void> = runLoop({
      request: body,
      callModel: (requestBody, signal) =>
        streamDialect(requestBody, { ...deps, ...(signal !== undefined ? { signal } : {}) }),
      tools: [createWebFetchTool(deps)],
      signal: controller.signal,
    })

    const stream = pumpEvents(agentEvents, encodeSse, () => controller.abort())
    return new Response(stream, { status: 200, headers: SSE_HEADERS })
  }
