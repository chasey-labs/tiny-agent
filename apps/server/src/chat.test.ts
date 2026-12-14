import { describe, expect, it, vi } from 'vitest'
import { createApp } from './app.js'

const VALID_BODY = {
  model: 'deepseek-flash',
  messages: [{ role: 'user', content: '你好' }],
  max_tokens: 100,
}

const postChat = (
  app: ReturnType<typeof createApp>,
  body: unknown = VALID_BODY,
  rawText?: string
) =>
  app.request('/api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: rawText ?? JSON.stringify(body),
  })

/** 造一个替换 fetch 的 mock，返回指定状态码和响应体，并记录调用参数 */
const mockFetch = (status: number, responseBody: string) => {
  const fn = vi.fn(async () => new Response(responseBody, { status }))
  return fn as unknown as typeof fetch & ReturnType<typeof vi.fn>
}

describe('POST /api/chat', () => {
  it('带上 x-api-key 转发到上游，请求体不变', async () => {
    const upstream = mockFetch(200, '{"id":"msg_1"}')
    const app = createApp({ getApiKey: () => 'sk-test-key', fetchImpl: upstream })

    const res = await postChat(app)

    expect(res.status).toBe(200)
    expect(upstream).toHaveBeenCalledOnce()
    const [url, init] = upstream.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.deepseek.com/anthropic/v1/messages')
    const headers = init.headers as Record<string, string>
    expect(headers['x-api-key']).toBe('sk-test-key')
    expect(JSON.parse(init.body as string)).toEqual(VALID_BODY)
  })

  it('上游返回 401 时，状态码和错误体原样透传', async () => {
    const errorBody = '{"error":{"message":"invalid api key"}}'
    const upstream = mockFetch(401, errorBody)
    const app = createApp({ getApiKey: () => 'sk-bad', fetchImpl: upstream })

    const res = await postChat(app)

    expect(res.status).toBe(401)
    expect(await res.text()).toBe(errorBody)
  })

  it('缺少 model / messages 时返回 400，不调上游', async () => {
    const upstream = mockFetch(200, '{}')
    const app = createApp({ getApiKey: () => 'sk-test', fetchImpl: upstream })

    for (const bad of [{}, { model: 'x' }, { messages: [] }, { model: '', messages: [] }]) {
      const res = await postChat(app, bad)
      expect(res.status).toBe(400)
    }
    expect(upstream).not.toHaveBeenCalled()
  })

  it('请求体不是 JSON 时返回 400', async () => {
    const app = createApp({ getApiKey: () => 'sk-test', fetchImpl: mockFetch(200, '{}') })

    const res = await postChat(app, undefined, 'not-json{{{')

    expect(res.status).toBe(400)
  })

  it('上游网络失败时返回 502', async () => {
    const broken = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED')
    }) as unknown as typeof fetch
    const app = createApp({ getApiKey: () => 'sk-test', fetchImpl: broken })

    const res = await postChat(app)

    expect(res.status).toBe(502)
    const body: unknown = await res.json()
    expect(body).toMatchObject({ error: { message: expect.stringContaining('ECONNREFUSED') } })
  })

  it('未配置 Key 时返回 503，不调上游', async () => {
    const upstream = mockFetch(200, '{}')
    const app = createApp({ getApiKey: () => undefined, fetchImpl: upstream })

    const res = await postChat(app)

    expect(res.status).toBe(503)
    expect(upstream).not.toHaveBeenCalled()
  })
})
