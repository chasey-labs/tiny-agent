// providers/deepseek.ts - DeepSeek 适配层：native SSE → ModelEvent
// 本文件是唯一允许出现 deepseek 私有协议知识的地方：
// 事件序列、ping/保活、signature_delta、usage 累计语义、异常三形态都在这里消化
import { SseParser } from './sse.js'
import type { ModelEvent } from './types.js'

export type DeepSeekDeps = {
  apiKey: string
  upstreamOrigin?: string
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}

const DEFAULT_UPSTREAM = 'https://api.deepseek.com'

/** 从上游错误体（JSON 或纯文本）提取错误消息 */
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

/**
 * 发起 DeepSeek 流式请求并逐帧归一成 ModelEvent。
 * 正常路径以 finish 结束；三种上游死法各自归一成对应 kind 的 error，且 error 之后不再出事件。
 */
export async function* streamDeepSeek(
  body: Record<string, unknown>,
  { apiKey, upstreamOrigin = DEFAULT_UPSTREAM, fetchImpl = fetch, signal }: DeepSeekDeps
): AsyncGenerator<ModelEvent, void, void> {
  let upstream: Response
  try {
    upstream = await fetchImpl(`${upstreamOrigin}/anthropic/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
      body: JSON.stringify({ ...body, stream: true }),
      signal,
    })
  } catch (err) {
    if (signal?.aborted) {return} // 下游主动取消，不算错误
    yield { type: 'error', kind: 'network', message: err instanceof Error ? err.message : String(err) }
    return
  }

  if (!upstream.ok) {
    yield {
      type: 'error',
      kind: 'http',
      status: upstream.status,
      message: await readErrorMessage(upstream),
    }
    return
  }
  if (!upstream.body) {
    yield { type: 'error', kind: 'interrupted', message: '上游响应没有 body' }
    return
  }

  const parser = new SseParser()
  const reader = upstream.body.getReader()
  let finished = false
  let usage: unknown
  try {
    for (;;) {
      const { done, value } = await reader.read()
      const frames = done ? [...parser.flush()] : [...parser.feed(value)]
      for (const frame of frames) {
        const event = translateFrame(frame.event, frame.data)
        if (!event) {continue}
        if (event.type === 'error') {
          yield event
          return
        }
        if (event.type === 'usage') {
          usage = event.usage
          continue // usage 暂存，finish 前统一发（累计语义）
        }
        if (event.type === 'finish') {
          finished = true
          if (usage !== undefined) {yield { type: 'usage', usage }}
          yield { type: 'finish' }
          return
        }
        yield event
      }
      if (done) {break}
    }
  } catch (err) {
    if (signal?.aborted) {return}
    // 流式开始后的错误可能直接断连（官方文档）：按 interrupted 归一
    yield {
      type: 'error',
      kind: 'interrupted',
      message: err instanceof Error ? err.message : String(err),
    }
    return
  } finally {
    if (!finished) {
      // 提前退出（下游取消级联 / 出错）：中止上游，停止计费
      await reader.cancel().catch(() => undefined)
    }
    reader.releaseLock()
  }

  if (!finished) {
    // 没收到 message_stop 流就没了：不完整
    yield { type: 'error', kind: 'interrupted', message: '流在 finish 之前结束' }
  }
}

type Delta = { type: string; text?: string; thinking?: string }

/** 单帧翻译；返回 null 表示该帧不进 ModelEvent（ping/保活/签名/其他未订阅事件） */
function translateFrame(event: string | null, data: string): ModelEvent | null {
  let payload: unknown
  try {
    payload = JSON.parse(data)
  } catch {
    return null
  }
  if (typeof payload !== 'object' || payload === null) {return null}
  const p = payload as Record<string, unknown>

  // 无名 error data 帧（上游超时形态）：data 里直接是 error 对象
  if (event === null && typeof p.error === 'object' && p.error !== null) {
    const message = (p.error as { message?: unknown }).message
    return {
      type: 'error',
      kind: 'stream',
      message: typeof message === 'string' ? message : data,
    }
  }

  switch (event) {
    case 'content_block_delta': {
      const delta = p.delta as Delta | undefined
      if (!delta) {return null}
      if (delta.type === 'text_delta' && typeof delta.text === 'string') {
        return { type: 'text_delta', text: delta.text }
      }
      if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
        return { type: 'thinking_delta', text: delta.thinking }
      }
      // signature_delta / input_json_delta 等：不进 ModelEvent
      return null
    }
    case 'message_delta': {
      const usage = (p as { usage?: unknown }).usage
      return usage !== undefined ? { type: 'usage', usage } : null
    }
    case 'message_stop':
      return { type: 'finish' }
    default:
      // message_start / content_block_start/stop / ping 及其他：不进 ModelEvent
      return null
  }
}
