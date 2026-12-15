import { describe, expect, it, vi } from 'vitest'
import type { AgentEvent } from '@tiny-agent/shared'
import { createApp } from './app.js'

const VALID_BODY = {
  model: 'deepseek-flash',
  messages: [{ role: 'user', content: '你好' }],
}

const postChat = (app: ReturnType<typeof createApp>, body: unknown = VALID_BODY) =>
  app.request('/api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

/** 把 SSE 文本切成一次性可读或可控制滴速的 Response */
const sseResponse = (frames: string[], status = 200): Response =>
  new Response(new TextEncoder().encode(frames.join('')), { status })

/** 从 /api/chat 的 SSE 响应读出全部 AgentEvent */
async function readEvents(res: Response): Promise<AgentEvent[]> {
  const text = await res.text()
  const events: AgentEvent[] = []
  for (const block of text.split('\n\n')) {
    const dataLine = block.split('\n').find((l) => l.startsWith('data: '))
    if (dataLine) {events.push(JSON.parse(dataLine.slice(6)) as AgentEvent)}
  }
  return events
}

const SSE_OK = [
  'event: message_start\ndata: {"type":"message_start"}\n\n',
  ':keep-alive\n\n',
  'event: ping\ndata: {"type":"ping"}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"嗯"}}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"你好"}}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig"}}\n\n',
  'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":10}}\n\n',
  'event: message_stop\ndata: {"type":"message_stop"}\n\n',
]

const mockFetchWith = (res: Response) =>
  vi.fn(async () => res) as unknown as typeof fetch & ReturnType<typeof vi.fn>

describe('POST /api/chat 流式架构', () => {
  it('完整流：归一化为 AgentEvent 序列，usage 在 done 前，ping/保活/签名被过滤', async () => {
    const app = createApp({ getApiKey: () => 'sk-test', fetchImpl: mockFetchWith(sseResponse(SSE_OK)) })

    const res = await postChat(app)

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/event-stream')
    const events = await readEvents(res)
    expect(events).toEqual([
      { type: 'thinking', text: '嗯' },
      { type: 'text', text: '你好' },
      { type: 'usage', usage: { output_tokens: 10 } },
      { type: 'done' },
    ])
  })

  it('上游请求强制 stream:true，带 x-api-key，消息体其余不变', async () => {
    const upstream = mockFetchWith(sseResponse(SSE_OK))
    const app = createApp({ getApiKey: () => 'sk-key', fetchImpl: upstream })

    await postChat(app)

    const [url, init] = upstream.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.deepseek.com/anthropic/v1/messages')
    expect((init.headers as Record<string, string>)['x-api-key']).toBe('sk-key')
    const sent = JSON.parse(init.body as string) as Record<string, unknown>
    expect(sent.stream).toBe(true)
    expect(sent.model).toBe('deepseek-flash')
    expect(sent.messages).toEqual(VALID_BODY.messages)
  })

  it('上游非 200：归一成 error(kind=http) 带状态码，且没有 done', async () => {
    const body = JSON.stringify({ error: { message: 'invalid api key' } })
    const app = createApp({
      getApiKey: () => 'sk-bad',
      fetchImpl: mockFetchWith(new Response(body, { status: 401 })),
    })

    const events = await readEvents(await postChat(app))

    expect(events).toEqual([{ type: 'error', kind: 'http', status: 401, message: 'invalid api key' }])
  })

  it('上游无名 error 帧（超时形态）：归一成 error(kind=stream)', async () => {
    const frames = [
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"半"}}\n\n',
      'data: {"error":{"message":"upstream timeout"}}\n\n',
    ]
    const app = createApp({ getApiKey: () => 'sk-test', fetchImpl: mockFetchWith(sseResponse(frames)) })

    const events = await readEvents(await postChat(app))

    expect(events).toEqual([
      { type: 'text', text: '半' },
      { type: 'error', kind: 'stream', message: 'upstream timeout' },
    ])
  })

  it('上游中途断连（无 message_stop）：归一成 error(kind=interrupted)', async () => {
    const frames = [
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"半句"}}\n\n',
    ]
    const app = createApp({ getApiKey: () => 'sk-test', fetchImpl: mockFetchWith(sseResponse(frames)) })

    const events = await readEvents(await postChat(app))

    expect(events).toEqual([
      { type: 'text', text: '半句' },
      { type: 'error', kind: 'interrupted', message: '流在 finish 之前结束' },
    ])
  })

  it('上游网络不可达：归一成 error(kind=network)', async () => {
    const broken = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED')
    }) as unknown as typeof fetch
    const app = createApp({ getApiKey: () => 'sk-test', fetchImpl: broken })

    const events = await readEvents(await postChat(app))

    expect(events[0]?.type).toBe('error')
    expect(events[0]).toMatchObject({ kind: 'network' })
  })

  it('客户端中途取消：上游 fetch 的 signal 被 abort（停止计费的机制）', async () => {
    // 模拟真实 fetch：abort signal 触发时 body 流出错终止
    let streamCtrl: ReadableStreamDefaultController<Uint8Array> | null = null
    const abortSpy = vi.fn()
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(c) {
        streamCtrl = c
        c.enqueue(
          new TextEncoder().encode(
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"滴"}}\n\n'
          )
        )
      },
    })
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
      init?.signal?.addEventListener('abort', () => {
        abortSpy()
        streamCtrl?.error(new Error('The operation was aborted'))
      })
      return new Response(upstreamBody, { status: 200 })
    }) as unknown as typeof fetch
    const app = createApp({ getApiKey: () => 'sk-test', fetchImpl })

    const res = await postChat(app)
    if (!res.body) {throw new Error('响应没有 body')}
    const reader = res.body.getReader()
    const first = await reader.read() // 读到第一滴 AgentEvent
    expect(first.done).toBe(false)
    await reader.cancel()
    await new Promise((r) => setTimeout(r, 50))

    expect(abortSpy).toHaveBeenCalled()
  })

  it('适配层收到 error 帧提前终结：仍开着的上游 reader 被 cancel', async () => {
    // error 帧到达后适配层 return，此时上游流还开着——finally 里的 reader.cancel 必须关掉它
    const cancelSpy = vi.fn()
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('data: {"error":{"message":"upstream timeout"}}\n\n'))
        // 之后挂起不关流，模拟上游超时后连接未释放
      },
      cancel() {
        cancelSpy()
      },
    })
    const app = createApp({
      getApiKey: () => 'sk-test',
      fetchImpl: mockFetchWith(new Response(upstreamBody, { status: 200 })),
    })

    const events = await readEvents(await postChat(app))

    expect(events).toEqual([{ type: 'error', kind: 'stream', message: 'upstream timeout' }])
    expect(cancelSpy).toHaveBeenCalled()
  })

  it('请求体校验：缺 model/messages 400，非 JSON 400，未配置 Key 503', async () => {
    const upstream = mockFetchWith(sseResponse(SSE_OK))
    const app = createApp({ getApiKey: () => 'sk-test', fetchImpl: upstream })

    for (const bad of [{}, { model: 'x' }, { messages: [] }]) {
      expect((await postChat(app, bad)).status).toBe(400)
    }
    expect(upstream).not.toHaveBeenCalled()

    const noKey = createApp({ getApiKey: () => undefined, fetchImpl: upstream })
    expect((await postChat(noKey)).status).toBe(503)
  })
})

describe('归一化方向机械检验', () => {
  it('agent/ 目录代码不出现 provider 名', async () => {
    const { readFileSync, readdirSync } = await import('node:fs')
    const { join } = await import('node:path')
    const dir = join(import.meta.dirname, 'agent')
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.ts') || file.endsWith('.test.ts')) {continue}
      const src = readFileSync(join(dir, file), 'utf8').toLowerCase()
      expect(src).not.toContain('deepseek')
    }
  })
})
