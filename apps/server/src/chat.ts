// chat.ts - POST /api/chat：带 Key 透明转发到 DeepSeek Anthropic 兼容接口
import type { Context } from 'hono'
import { isChatRequest, type ApiErrorBody } from '@tiny-agent/shared'

export type ChatDeps = {
  /** 每次请求时取 Key（未来用户配置热更新时不用重启） */
  getApiKey: () => string | undefined
  /** 上游地址，测试时可替换 */
  upstreamOrigin?: string
  /** 测试时替换 fetch */
  fetchImpl?: typeof fetch
}

const DEFAULT_UPSTREAM = 'https://api.deepseek.com'

const errorJson = (message: string): ApiErrorBody => ({ error: { message } })

export const chatProxy =
  ({ getApiKey, upstreamOrigin = DEFAULT_UPSTREAM, fetchImpl = fetch }: ChatDeps) =>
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

    let upstream: Response
    try {
      upstream = await fetchImpl(`${upstreamOrigin}/anthropic/v1/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey,
        },
        body: JSON.stringify(body),
        signal: c.req.raw.signal,
      })
    } catch (err) {
      if (c.req.raw.signal.aborted) {
        throw err
      }
      const message = err instanceof Error ? err.message : String(err)
      return c.json(errorJson(`上游请求失败：${message}`), 502)
    }

    // 状态码和响应体（含上游错误体）原样透传，只保留 content-type
    return new Response(upstream.body, {
      status: upstream.status,
      headers: { 'content-type': upstream.headers.get('content-type') ?? 'application/json' },
    })
  }
