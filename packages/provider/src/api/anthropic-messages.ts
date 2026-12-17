// api/anthropic-messages.ts - anthropic messages 方言：协议知识的唯一住所
// 本文件出现的全是【协议】事实，不是任何厂商的事实：
//   SSE 帧类型（message_start/content_block_*/message_delta/message_stop/ping）、
//   块按 index 开闭、input_json_delta 分片拼接、stop_reason 自洽校验、
//   思考签名收集、usage 累计语义、请求体形状（messages/system/tools/stream）
// 厂商是谁、URL 是什么、怎么鉴权——本文件一概不知，由调用方通过 endpoint 注入。
// 接 Anthropic 本体或任何 anthropic 兼容厂商时本文件零改动。
// 机械检验：本目录任何文件不得出现下游厂商名。
import { SseParser } from '../sse.js'
import { isContextLimit, isContextLimitMessage } from '../overflow.js'
import type { AssistantMessage, ContentBlock, ModelEvent, ModelInput } from '../types.js'

/** 方言无关的流式调用依赖 */
export type StreamDeps = {
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}

/** 会话端点：厂商层把「往哪发、怎么鉴权」封装成这两个字段注入 */
export type Endpoint = {
  url: string
  headers: Record<string, string>
}

/** 协议或内容不自洽：据此归一出 error(kind=invalid) */
class ProtocolError extends Error {}

type BlockState =
  | { kind: 'text'; text: string }
  | { kind: 'thinking'; thinking: string; signature: string }
  | { kind: 'tool_use'; id: string; name: string; json: string }
  | { kind: 'ignore' }

/**
 * 单条助手消息的增量拼装器。
 * 块按 index 开闭：text/thinking 增量即时上行（UI 打字机），input_json 只拼不发；
 * 块关闭时定稿（tool_use 此刻解析 JSON）；message_stop 时统一校验并产出 finish。
 */
class MessageAssembler {
  private readonly open = new Map<number, BlockState>()
  private readonly closed = new Map<number, ContentBlock>()
  private stopReason: string | undefined
  private usage: unknown

  /** 返回本帧产生的事件；协议不自洽抛 ProtocolError */
  feed(event: string | null, data: string): ModelEvent[] {
    let payload: unknown
    try {
      payload = JSON.parse(data)
    } catch {
      return []
    }
    if (typeof payload !== 'object' || payload === null) {return []}
    const p = payload as Record<string, unknown>

    // 无名 error data 帧（上游超时形态）：data 里直接是 error 对象
    if (event === null && typeof p.error === 'object' && p.error !== null) {
      const message = (p.error as { message?: unknown }).message
      const text = typeof message === 'string' ? message : data
      return [
        {
          type: 'error',
          kind: isContextLimitMessage(text) ? 'context_limit' : 'stream',
          message: text,
        },
      ]
    }

    switch (event) {
      case 'content_block_start':
        return this.blockStart(p)
      case 'content_block_delta':
        return this.blockDelta(p)
      case 'content_block_stop':
        return this.blockStop(p)
      case 'message_delta':
        return this.messageDelta(p)
      case 'message_stop':
        return this.messageStop()
      default:
        // message_start / ping 及其他未订阅事件：不进 ModelEvent
        return []
    }
  }

  private index(p: Record<string, unknown>): number {
    if (typeof p.index !== 'number') {throw new ProtocolError('块事件缺少 index')}
    return p.index
  }

  private blockStart(p: Record<string, unknown>): ModelEvent[] {
    const index = this.index(p)
    const block: Record<string, unknown> =
      typeof p.content_block === 'object' && p.content_block !== null
        ? (p.content_block as Record<string, unknown>)
        : {}
    const type = block.type
    if (type === 'text') {
      this.open.set(index, { kind: 'text', text: '' })
    } else if (type === 'thinking') {
      this.open.set(index, { kind: 'thinking', thinking: '', signature: '' })
    } else if (type === 'tool_use') {
      this.open.set(index, {
        kind: 'tool_use',
        id: typeof block.id === 'string' ? block.id : '',
        name: typeof block.name === 'string' ? block.name : '',
        json: '',
      })
    } else {
      // 未识别的块类型（如 redacted_thinking）：增量忽略，不进最终消息
      this.open.set(index, { kind: 'ignore' })
    }
    return []
  }

  private blockDelta(p: Record<string, unknown>): ModelEvent[] {
    const index = this.index(p)
    const block = this.open.get(index)
    if (!block) {throw new ProtocolError(`收到未开启块的增量：index ${index}`)}
    const delta = p.delta as Record<string, unknown> | undefined
    if (!delta) {return []}

    if (delta.type === 'text_delta' && typeof delta.text === 'string') {
      if (block.kind !== 'text') {throw new ProtocolError('text_delta 落在非文本块')}
      block.text += delta.text
      return [{ type: 'text_delta', text: delta.text }]
    }
    if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
      if (block.kind !== 'thinking') {throw new ProtocolError('thinking_delta 落在非思考块')}
      block.thinking += delta.thinking
      return [{ type: 'thinking_delta', text: delta.thinking }]
    }
    if (delta.type === 'signature_delta' && typeof delta.signature === 'string') {
      if (block.kind !== 'thinking') {throw new ProtocolError('signature_delta 落在非思考块')}
      block.signature += delta.signature
      return [] // 签名只收集供回传，永不上行
    }
    if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
      if (block.kind !== 'tool_use') {throw new ProtocolError('input_json_delta 落在非工具块')}
      block.json += delta.partial_json
      return [] // 参数只拼不发：齐了也不能执行
    }
    return []
  }

  private blockStop(p: Record<string, unknown>): ModelEvent[] {
    const index = this.index(p)
    const block = this.open.get(index)
    if (!block) {throw new ProtocolError(`关闭未开启的块：index ${index}`)}
    this.open.delete(index)

    if (block.kind === 'text') {
      this.closed.set(index, { type: 'text', text: block.text })
    } else if (block.kind === 'thinking') {
      this.closed.set(index, {
        type: 'thinking',
        thinking: block.thinking,
        ...(block.signature !== '' ? { signature: block.signature } : {}),
      })
    } else if (block.kind === 'tool_use') {
      let input: unknown
      if (block.json === '') {
        input = {}
      } else {
        try {
          input = JSON.parse(block.json)
        } catch {
          throw new ProtocolError(`工具 ${block.name} 的参数不是合法 JSON`)
        }
      }
      this.closed.set(index, { type: 'tool_use', id: block.id, name: block.name, input })
    }
    // ignore 块不进最终消息
    return []
  }

  private messageDelta(p: Record<string, unknown>): ModelEvent[] {
    const delta = p.delta as Record<string, unknown> | undefined
    if (delta && typeof delta.stop_reason === 'string') {
      this.stopReason = delta.stop_reason
    }
    if (p.usage !== undefined) {this.usage = p.usage}
    return []
  }

  private messageStop(): ModelEvent[] {
    if (this.open.size > 0) {
      throw new ProtocolError('message_stop 时仍有未关闭的块')
    }
    if (this.stopReason === undefined) {
      throw new ProtocolError('缺失 stop_reason')
    }
    const content = [...this.closed.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, block]) => block)
    const toolUses = content.filter((b): b is Extract<ContentBlock, { type: 'tool_use' }> => b.type === 'tool_use')

    // 结束原因与内容的自洽性：end_turn 不许带工具调用，tool_use 必须至少有一个调用
    if (this.stopReason === 'end_turn' && toolUses.length > 0) {
      throw new ProtocolError('stop_reason 为 end_turn 但含工具调用')
    }
    if (this.stopReason === 'tool_use' && toolUses.length === 0) {
      throw new ProtocolError('stop_reason 为 tool_use 但没有工具调用')
    }
    const ids = toolUses.map((t) => t.id)
    if (ids.some((id) => id === '')) {
      throw new ProtocolError('工具调用缺少 id')
    }
    if (new Set(ids).size !== ids.length) {
      throw new ProtocolError('工具调用 id 重复')
    }

    const message: AssistantMessage = { role: 'assistant', content }
    const out: ModelEvent[] = []
    if (this.usage !== undefined) {out.push({ type: 'usage', usage: this.usage })}
    out.push({ type: 'finish', stopReason: this.stopReason, message })
    return out
  }
}

async function readErrorDetail(res: Response): Promise<{ type?: string; message: string }> {
  const text = await res.text().catch(() => '')
  try {
    const body: unknown = JSON.parse(text)
    if (typeof body === 'object' && body !== null && 'error' in body) {
      const err = (body as { error?: { message?: unknown; type?: unknown } }).error
      if (typeof err?.message === 'string') {
        return {
          ...(typeof err.type === 'string' ? { type: err.type } : {}),
          message: err.message,
        }
      }
    }
  } catch {
    // 非 JSON 错误体，原文返回
  }
  return { message: text || res.statusText }
}

/**
 * 发起一次 anthropic messages 流式调用，逐帧归一成 ModelEvent。
 * 正常路径以 finish 结束；上游死法归一成 http/network/stream/interrupted，
 * 内容与协议不自洽归一成 invalid。error 之后不再出事件。
 *
 * @param input 组装好的 provider 无关输入；协议转换的全部内容是选项展开 + 强制 stream:true
 * @param endpoint 往哪发、怎么鉴权——厂商层的全部职责就浓缩在这两个字段
 */
export async function* streamAnthropicMessages(
  input: ModelInput,
  endpoint: Endpoint,
  { fetchImpl = fetch, signal }: StreamDeps = {}
): AsyncGenerator<ModelEvent, void, void> {
  // 「模型该看到什么」在组装层已决定，这里只做协议摆位不增删内容
  const wire = {
    ...input.options,
    model: input.model,
    messages: input.messages,
    ...(input.system !== undefined ? { system: input.system } : {}),
    tools: input.tools,
    stream: true,
  }
  let upstream: Response
  try {
    upstream = await fetchImpl(endpoint.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...endpoint.headers },
      body: JSON.stringify(wire),
      signal,
    })
  } catch (err) {
    if (signal?.aborted) {return} // 下游主动取消，不算错误
    yield { type: 'error', kind: 'network', message: err instanceof Error ? err.message : String(err) }
    return
  }

  if (!upstream.ok) {
    const detail = await readErrorDetail(upstream)
    yield {
      type: 'error',
      kind: isContextLimit(upstream.status, detail.message) ? 'context_limit' : 'http',
      status: upstream.status,
      message: detail.message,
    }
    return
  }
  if (!upstream.body) {
    yield { type: 'error', kind: 'interrupted', message: '上游响应没有 body' }
    return
  }

  const parser = new SseParser()
  const assembler = new MessageAssembler()
  const reader = upstream.body.getReader()
  let finished = false
  try {
    for (;;) {
      const { done, value } = await reader.read()
      const frames = done ? [...parser.flush()] : [...parser.feed(value)]
      for (const frame of frames) {
        let events: ModelEvent[]
        try {
          events = assembler.feed(frame.event, frame.data)
        } catch (err) {
          if (err instanceof ProtocolError) {
            yield { type: 'error', kind: 'invalid', message: err.message }
            return
          }
          throw err
        }
        for (const event of events) {
          yield event
          if (event.type === 'error') {return}
          if (event.type === 'finish') {
            finished = true
            return
          }
        }
      }
      if (done) {break}
    }
  } catch (err) {
    if (signal?.aborted) {return}
    // 流式开始后的错误可能直接断连：按 interrupted 归一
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
    // 没收到 message_stop 流就没了：不完整——哪怕工具参数已经收齐
    yield { type: 'error', kind: 'interrupted', message: '流在 finish 之前结束' }
  }
}
