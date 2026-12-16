// web-fetch.test.ts - URL 校验表 + 执行器行为（假 fetch，契约按真实 API 探测对齐）
import { describe, expect, it, vi } from 'vitest'
import { createWebFetchTool, validateUrl } from './web-fetch.js'

describe('validateUrl 校验表', () => {
  it.each([
    ['https://example.com', null],
    ['http://example.com/path?q=1#frag', null],
  ])('有效：%s', (url, expected) => {
    expect(validateUrl({ url })).toBe(expected)
  })

  it.each([
    ['缺少 url', {}, '缺少 url'],
    ['url 非字符串', { url: 42 }, '缺少 url'],
    ['非对象参数', 'https://example.com', '不是对象'],
    ['ftp 协议', { url: 'ftp://example.com' }, 'http/https'],
    ['无协议', { url: 'example.com' }, '无法解析'],
    ['含账号密码', { url: 'https://user:pw@example.com' }, '账号密码'],
    ['空串', { url: '' }, '长度'],
    ['超长', { url: `https://example.com/${'x'.repeat(8192)}` }, '长度'],
  ])('无效：%s', (_label, input, match) => {
    expect(validateUrl(input)).toMatch(match)
  })
})

describe('execute 行为', () => {
  const makeTool = (fetchImpl: typeof fetch) =>
    createWebFetchTool({ apiKey: 'sk-test', fetchImpl })

  it('成功：title 与 content 合并为 Markdown；请求用 Bearer 与正确路径', async () => {
    const spy = vi.fn(async () =>
      new Response(JSON.stringify({ title: 'Example Domain', content: '正文内容' }), { status: 200 })
    ) as unknown as typeof fetch & ReturnType<typeof vi.fn>
    const tool = makeTool(spy)

    const result = await tool.execute({ id: 'C1', name: 'web_fetch', input: { url: 'https://example.com' } })

    expect(result).toEqual({ content: '# Example Domain\n\n正文内容' })
    expect(result.isError).toBeUndefined()
    const [url, init] = spy.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.deepseek.com/v1/tools/fetch')
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer sk-test')
    expect(JSON.parse(init.body as string)).toEqual({ url: 'https://example.com' })
  })

  it('无 title：content 原样返回', async () => {
    const fetchImpl = async () => new Response(JSON.stringify({ content: '只有正文' }), { status: 200 })
    const result = await makeTool(fetchImpl as typeof fetch).execute({
      id: 'C1',
      name: 'web_fetch',
      input: { url: 'https://example.com' },
    })
    expect(result.content).toBe('只有正文')
  })

  it('HTTP 404（抓取失败）：错误归一为工具结果而非异常', async () => {
    const fetchImpl = async () =>
      new Response(JSON.stringify({ error: { message: 'failed to fetch URL' } }), { status: 404 })
    const result = await makeTool(fetchImpl as typeof fetch).execute({
      id: 'C1',
      name: 'web_fetch',
      input: { url: 'https://gone.example' },
    })
    expect(result.isError).toBe(true)
    expect(result.content).toContain('404')
    expect(result.content).toContain('failed to fetch URL')
  })

  it('网络异常：归一为失败结果', async () => {
    const fetchImpl = async () => {
      throw new Error('connect ECONNREFUSED')
    }
    const result = await makeTool(fetchImpl as typeof fetch).execute({
      id: 'C1',
      name: 'web_fetch',
      input: { url: 'https://example.com' },
    })
    expect(result.isError).toBe(true)
    expect(result.content).toContain('ECONNREFUSED')
  })

  it('响应缺 content：归一为失败结果', async () => {
    const fetchImpl = async () => new Response(JSON.stringify({ title: 'x' }), { status: 200 })
    const result = await makeTool(fetchImpl as typeof fetch).execute({
      id: 'C1',
      name: 'web_fetch',
      input: { url: 'https://example.com' },
    })
    expect(result.isError).toBe(true)
  })
})
