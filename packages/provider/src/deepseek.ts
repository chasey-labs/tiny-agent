// providers/deepseek.ts - DeepSeek 适配层：native SSE → ModelEvent
// 本文件是唯一允许出现 deepseek 私有协议知识的地方：
// 事件序列、ping/保活、签名收集、input_json 分片拼接、usage 累计语义、异常形态都在这里消化
import { SseParser } from './sse.js'
import type { AssistantMessage, ContentBlock, ModelEvent, ModelInput } from './types.js'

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

/** 协议或内容不自洽：适配层据此归一出 error(kind=invalid) */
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

/** 从上游错误体（JSON 或纯文本）提取错误消息 */
/**
 * 上下文超限的保守检测：只有上游明确说出 token/上下文溢出才算数。
 * 模式集参照 pi-ai utils/overflow.ts 的证据列表，只取与 anthropic 兼容端点
 * 相关的部分——不抄全表：其余 20 家 provider 的形态我们没有，抄来是死知识。
 *
 * 刻意不收宽模式（如裸 /too many tokens/）：pi 的证据里 Bedrock 限流错误
 * 「Too many tokens, please wait before trying again」是速率问题不是超窗，
 * 宽模式会把重试能解决的限流误报成绝症。误报的代价是用户被错误引导去开新会话。
 * 同为 400/422 的参数错误、输出顶到 max_tokens 同理不得误报。
 */
const OVERFLOW_PATTERNS = [
  /prompt (?:is )?too long/i, // Anthropic 协议系（本端点的协议族）
  /request_too_large/i, // Anthropic 字节超限错误码
  /exceeds the context window/i, // OpenAI 系通用形态
  /maximum context length/i, // OpenAI 兼容代理系
  /input token count.*exceeds the maximum/i, // Google 系
]

function isContextLimitMessage(message: string): boolean {
  return OVERFLOW_PATTERNS.some((pattern) => pattern.test(message))
}

/** HTTP 413 = 请求字节超限，与 token 超窗同族（pi 证据：多家 provider 字节限用 413） */
function isContextLimit(status: number, message: string): boolean {
  return status === 413 || isContextLimitMessage(message)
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
 * 发起 DeepSeek 流式请求并逐帧归一成 ModelEvent。
 * 正常路径以 finish 结束；上游死法归一成 http/network/stream/interrupted，
 * 内容与协议不自洽归一成 invalid。error 之后不再出事件。
 */
export async function* streamDeepSeek(
  input: ModelInput,
  { apiKey, upstreamOrigin = DEFAULT_UPSTREAM, fetchImpl = fetch, signal }: DeepSeekDeps
): AsyncGenerator<ModelEvent, void, void> {
  // 协议转换的全部内容：选项展开 + 强制 stream:true。
  // 「模型该看到什么」在组装层已决定，这里不增删任何内容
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
    upstream = await fetchImpl(`${upstreamOrigin}/anthropic/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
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
    // 没收到 message_stop 流就没了：不完整——哪怕工具参数已经收齐
    yield { type: 'error', kind: 'interrupted', message: '流在 finish 之前结束' }
  }
}
