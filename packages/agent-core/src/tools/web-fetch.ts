// tools/web-fetch.ts - web_fetch 工具：声明、校验、执行三位一体
// 调用 DeepSeek 独立抓取接口 POST /v1/tools/fetch（Bearer 鉴权，返回 {title, content}）
// 失败哲学：抓取失败是回传给模型的工具结果，不是 loop 错误——模型自己决定换词或放弃
import type { LoopTool } from '../agent/loop.js'

export type WebFetchDeps = {
  apiKey: string
  upstreamOrigin?: string
  fetchImpl?: typeof fetch
}

const DEFAULT_UPSTREAM = 'https://api.deepseek.com'
const FETCH_TIMEOUT_MS = 30_000

/** URL 校验（整批校验的一环）：http(s)、有主机、无账号密码、1–8192 字符。返回 null 表示通过 */
export function validateUrl(input: unknown): string | null {
  if (typeof input !== 'object' || input === null) {return '参数不是对象'}
  const url = (input as { url?: unknown }).url
  if (typeof url !== 'string') {return '缺少 url 字符串'}
  if (url.length < 1 || url.length > 8192) {return 'url 长度须在 1–8192 字符之间'}
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return 'url 无法解析'
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {return '只支持 http/https'}
  if (parsed.hostname === '') {return 'url 缺少主机名'}
  if (parsed.username !== '' || parsed.password !== '') {return 'url 不许含账号密码'}
  return null
}

export const webFetchSchema = {
  name: 'web_fetch',
  description: '抓取一个网页并返回 Markdown 正文。当用户给出网址或需要查看网页内容时使用。',
  input_schema: {
    type: 'object',
    properties: {
      url: { type: 'string', description: '要抓取的网页地址，http 或 https' },
    },
    required: ['url'],
  },
} as const

/** 从错误体提取消息（与适配层同款容错，但此处是 JSON 响应非流） */
async function readErrorMessage(res: Response): Promise<string> {
  const text = await res.text().catch(() => '')
  try {
    const body: unknown = JSON.parse(text)
    if (
      typeof body === 'object' &&
      body !== null &&
      'error' in body &&
      typeof (body as { error?: { message?: unknown } }).error?.message === 'string'
    ) {
      return (body as { error: { message: string } }).error.message
    }
  } catch {
    // 非 JSON 错误体，原文返回
  }
  return text || res.statusText
}

/** 构造 web_fetch 工具：loop 按 name 分发到 execute */
export function createWebFetchTool({
  apiKey,
  upstreamOrigin = DEFAULT_UPSTREAM,
  fetchImpl = fetch,
}: WebFetchDeps): LoopTool {
  return {
    name: 'web_fetch',
    schema: webFetchSchema,
    validate: validateUrl,
    async execute({ input }, signal) {
      const url = (input as { url: string }).url // loop 已整批校验过
      // signal 来自 loop 的逐次执行传递（本轮取消信号），不在构造时捕获——
      // 取消通道的唯一真相源是 execute 参数，构造期无信号可捕
      const combined = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)])
        : AbortSignal.timeout(FETCH_TIMEOUT_MS)
      let res: Response
      try {
        res = await fetchImpl(`${upstreamOrigin}/v1/tools/fetch`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({ url }),
          signal: combined,
        })
      } catch (err) {
        if (signal?.aborted) {throw err} // 整轮取消不是工具失败，向上传
        return { content: `抓取请求失败：${err instanceof Error ? err.message : String(err)}`, isError: true }
      }
      if (!res.ok) {
        return { content: `抓取失败（HTTP ${res.status}）：${await readErrorMessage(res)}`, isError: true }
      }
      let body: unknown
      try {
        body = await res.json()
      } catch {
        return { content: '抓取响应不是合法 JSON', isError: true }
      }
      const content = (body as { content?: unknown }).content
      if (typeof content !== 'string') {return { content: '抓取响应缺少 content', isError: true }}
      const title = (body as { title?: unknown }).title
      return { content: typeof title === 'string' && title !== '' ? `# ${title}\n\n${content}` : content }
    },
  }
}
