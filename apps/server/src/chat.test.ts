import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { AgentEvent } from '@tiny-agent/shared'
import { runLoop } from '@tiny-agent/agent-core/agent/loop'
import { streamDeepSeekAnthropic } from '@tiny-agent/provider/deepseek'
import { createWebFetchTool } from '@tiny-agent/agent-core/tools/web-fetch'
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
  'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"","signature":""}}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"嗯"}}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig"}}\n\n',
  'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
  'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"你好"}}\n\n',
  'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
  'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"input_tokens":5,"output_tokens":10}}\n\n',
  'event: message_stop\ndata: {"type":"message_stop"}\n\n',
]

const mockFetchWith = (res: Response) =>
  vi.fn(async () => res) as unknown as typeof fetch & ReturnType<typeof vi.fn>

describe('POST /api/chat 流式架构', () => {
  it('完整流：归一化为 AgentEvent 序列，usage 在 done 前，ping/保活/签名被过滤', async () => {
    const app = createApp({ dialect: 'anthropic',
    getApiKey: () => 'sk-test', fetchImpl: mockFetchWith(sseResponse(SSE_OK)) })

    const res = await postChat(app)

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/event-stream')
    const events = await readEvents(res)
    expect(events).toEqual([
      { type: 'thinking', text: '嗯' },
      { type: 'text', text: '你好' },
      { type: 'usage', usage: { input_tokens: 5, output_tokens: 10 } },
      { type: 'done' },
    ])
  })

  it('上游请求强制 stream:true，带 x-api-key，消息体其余不变', async () => {
    const upstream = mockFetchWith(sseResponse(SSE_OK))
    const app = createApp({ dialect: 'anthropic',
    getApiKey: () => 'sk-key', fetchImpl: upstream })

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
      dialect: 'anthropic',
    getApiKey: () => 'sk-bad',
      fetchImpl: mockFetchWith(new Response(body, { status: 401 })),
    })

    const events = await readEvents(await postChat(app))

    expect(events).toEqual([{ type: 'error', kind: 'http', status: 401, message: 'invalid api key' }])
  })

  it('上游无名 error 帧（超时形态）：归一成 error(kind=stream)', async () => {
    const frames = [
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"半"}}\n\n',
      'data: {"error":{"message":"upstream timeout"}}\n\n',
    ]
    const app = createApp({ dialect: 'anthropic',
    getApiKey: () => 'sk-test', fetchImpl: mockFetchWith(sseResponse(frames)) })

    const events = await readEvents(await postChat(app))

    expect(events).toEqual([
      { type: 'text', text: '半' },
      { type: 'error', kind: 'stream', message: 'upstream timeout' },
    ])
  })

  it('上游中途断连（无 message_stop）：归一成 error(kind=interrupted)', async () => {
    const frames = [
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"半句"}}\n\n',
    ]
    const app = createApp({ dialect: 'anthropic',
    getApiKey: () => 'sk-test', fetchImpl: mockFetchWith(sseResponse(frames)) })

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
    const app = createApp({ dialect: 'anthropic',
    getApiKey: () => 'sk-test', fetchImpl: broken })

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
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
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
    const app = createApp({ dialect: 'anthropic',
    getApiKey: () => 'sk-test', fetchImpl })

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
      dialect: 'anthropic',
    getApiKey: () => 'sk-test',
      fetchImpl: mockFetchWith(new Response(upstreamBody, { status: 200 })),
    })

    const events = await readEvents(await postChat(app))

    expect(events).toEqual([{ type: 'error', kind: 'stream', message: 'upstream timeout' }])
    expect(cancelSpy).toHaveBeenCalled()
  })

  it('直调核心与经 /api/chat 消费：AgentEvent 内容与顺序一致，直调不需要端口和真 Key', async () => {
    // 直调核心：同一个假上游、假 Key，不经过任何 HTTP 层（接线方式与 chat.ts 相同）
    const directDeps = { apiKey: 'sk-fake', fetchImpl: mockFetchWith(sseResponse(SSE_OK)) }
    const direct: AgentEvent[] = []
    const gen = runLoop({
      request: VALID_BODY,
      callModel: (body) => streamDeepSeekAnthropic(body, directDeps),
      tools: [createWebFetchTool(directDeps)],
    })
    for await (const event of gen) {direct.push(event)}

    const app = createApp({ dialect: 'anthropic',
    getApiKey: () => 'sk-test', fetchImpl: mockFetchWith(sseResponse(SSE_OK)) })
    const viaHttp = await readEvents(await postChat(app))

    expect(direct.length).toBeGreaterThan(0)
    expect(viaHttp).toEqual(direct)
  })

  it('暂停假上游最后一帧：放行前消费者已收到首段文字，全程只发一次 done', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const encode = (s: string) => new TextEncoder().encode(s)
    const upstreamBody = new ReadableStream<Uint8Array>({
      async start(c) {
        c.enqueue(encode(SSE_OK.slice(0, -1).join(''))) // 最后一帧 message_stop 扣住
        await gate
        c.enqueue(encode(SSE_OK[SSE_OK.length - 1] as string))
        c.close()
      },
    })
    const app = createApp({
      dialect: 'anthropic',
    getApiKey: () => 'sk-test',
      fetchImpl: mockFetchWith(new Response(upstreamBody, { status: 200 })),
    })

    const res = await postChat(app)
    if (!res.body) {throw new Error('响应没有 body')}
    const reader = res.body.getReader()

    // 最后一帧还没放行，消费者已经读到首段文字
    const first = await reader.read()
    expect(first.done).toBe(false)
    const firstText = new TextDecoder().decode(first.value)
    expect(firstText).toContain('"type":"thinking"')

    release()
    let rest = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {break}
      rest += new TextDecoder().decode(value)
    }
    expect((rest.match(/event: done/g) ?? []).length).toBe(1)
    expect(rest.indexOf('event: usage')).toBeLessThan(rest.indexOf('event: done'))
  })

  it('请求体校验：缺 model/messages 400，非 JSON 400，未配置 Key 503', async () => {
    const upstream = mockFetchWith(sseResponse(SSE_OK))
    const app = createApp({ dialect: 'anthropic',
    getApiKey: () => 'sk-test', fetchImpl: upstream })

    for (const bad of [{}, { model: 'x' }, { messages: [] }]) {
      expect((await postChat(app, bad)).status).toBe(400)
    }
    expect(upstream).not.toHaveBeenCalled()

    const noKey = createApp({ dialect: 'anthropic',
    getApiKey: () => undefined, fetchImpl: upstream })
    expect((await postChat(noKey)).status).toBe(503)
  })
})

describe('POST /api/chat 工具闭环（tracer bullet）', () => {
  const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`

  // 第一步：模型要求抓取 example.com；第二步：读到结果后回答
  const STEP1 = [
    frame('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }),
    frame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '我去看看' } }),
    frame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-1' } }),
    frame('content_block_stop', { type: 'content_block_stop', index: 0 }),
    frame('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'C1', name: 'web_fetch', input: {} } }),
    frame('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"url":"https://exam' } }),
    frame('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: 'ple.com"}' } }),
    frame('content_block_stop', { type: 'content_block_stop', index: 1 }),
    frame('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { input_tokens: 10, output_tokens: 5 } }),
    frame('message_stop', { type: 'message_stop' }),
  ]
  const STEP2 = [
    frame('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    frame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '这是示例域名' } }),
    frame('content_block_stop', { type: 'content_block_stop', index: 0 }),
    frame('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { input_tokens: 30, output_tokens: 8 } }),
    frame('message_stop', { type: 'message_stop' }),
  ]

  it('一次提问、两次模型请求、一次抓取：tool_result 配对回传，done 一次', async () => {
    const modelCalls: string[] = []
    const fetchCalls: string[] = []
    const smartFetch = vi.fn(async (url: unknown) => {
      const u = String(url)
      if (u.includes('/anthropic/v1/messages')) {
        modelCalls.push(u)
        const frames = modelCalls.length === 1 ? STEP1 : STEP2
        return new Response(new TextEncoder().encode(frames.join('')), { status: 200 })
      }
      if (u.includes('/v1/tools/fetch')) {
        fetchCalls.push(u)
        return new Response(JSON.stringify({ title: 'Example Domain', content: '示例正文' }), { status: 200 })
      }
      throw new Error(`未预期的请求：${u}`)
    }) as unknown as typeof fetch & ReturnType<typeof vi.fn>

    const app = createApp({ dialect: 'anthropic',
    getApiKey: () => 'sk-test', fetchImpl: smartFetch })
    const events = await readEvents(await postChat(app))

    expect(modelCalls).toHaveLength(2)
    expect(fetchCalls).toHaveLength(1)
    expect(events.map((e) => e.type)).toEqual([
      'thinking',
      'tool_started',
      'tool_output',
      'tool_finished',
      'text',
      'usage',
      'done',
    ])
    expect(events.find((e) => e.type === 'tool_started')).toMatchObject({ callId: 'C1', name: 'web_fetch' })
    expect(events.find((e) => e.type === 'tool_output')).toMatchObject({
      callId: 'C1',
      output: '# Example Domain\n\n示例正文',
    })
    expect(events.find((e) => e.type === 'usage')).toMatchObject({
      usage: { input_tokens: 40, output_tokens: 13 },
    })
  })
})

describe('库壳分离机械检验', () => {
  // import.meta.dirname = apps/server/src，向上三级到仓库根
  const coreSrc = join(import.meta.dirname, '../../../packages/agent-core/src')
  const tsFiles = (dir: string): string[] =>
    readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter(
      (f) => f.endsWith('.ts') && !f.endsWith('.test.ts')
    )

  it('core 的 agent/ 目录不出现 provider 名', () => {
    const dir = join(coreSrc, 'agent')
    const files = tsFiles(dir)
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) {
      const src = readFileSync(join(dir, file), 'utf8').toLowerCase()
      expect(src).not.toContain('deepseek')
    }
  })

  it('core 全部源码不出现 Hono（核心不依赖 server 壳）', () => {
    const files = tsFiles(coreSrc)
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) {
      const src = readFileSync(join(coreSrc, file), 'utf8').toLowerCase()
      expect(src).not.toContain('hono')
    }
  })

  it('core 只依赖 provider 的类型，不 import 任何厂商实现', () => {
    const files = tsFiles(coreSrc)
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) {
      const src = readFileSync(join(coreSrc, file), 'utf8')
      // types 是契约可以共享；deepseek 等实现路径出现即越界
      expect(src).not.toMatch(/@tiny-agent\/provider\/(?!types)\w/)
    }
  })
  it('方言缺省为 openai：缺省配置下 openai 帧格式走通（选择逻辑的可执行证据）', async () => {
    // openai 方言帧形态：data-only、delta 增量、finish 同帧 usage、[DONE] 终界
    const openAiFrames = [
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '你好' }, finish_reason: null }], usage: null })}\n\n`,
      `data: ${JSON.stringify({
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
      })}\n\n`,
      'data: [DONE]\n\n',
    ]
    let capturedBody = ''
    const upstream = vi.fn(async (_url: unknown, init?: { body?: unknown; headers?: unknown }) => {
      capturedBody = String(init?.body ?? '')
      return sseResponse(openAiFrames)
    }) as unknown as typeof fetch
    const app = createApp({ getApiKey: () => 'sk-test', fetchImpl: upstream })

    const events = await readEvents(await postChat(app))

    // 文本流出 + done 收尾；且请求体是 openai wire（stream_options 是 openai 方言独有）
    expect(events.some((e) => e.type === 'text' && e.text === '你好')).toBe(true)
    expect(events.at(-1)).toMatchObject({ type: 'done' })
    expect(capturedBody).toContain('stream_options')
  })
})

