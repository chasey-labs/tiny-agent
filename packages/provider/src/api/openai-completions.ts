// api/openai-completions.ts - OpenAI chat completions 方言：协议知识的唯一住所
// 本文件全是【协议】事实，不知道厂商是谁：
//   data-only 帧 + [DONE] 哨兵终界、choices[0].delta 增量、reasoning_content 思考、
//   tool_calls 按 index 拼接参数分片、finish_reason 词汇、usage 在 finish 帧同帧
// 与 anthropic 方言的结构性差异都在这里消化，对外归一成同一套 ModelEvent/ModelInput。
// 机械检验：本目录任何文件不得出现下游厂商名。
//
// ── 方言映射裁决（实测帧证据见本目录测试文件的样本注释）──
// stopReason 归一到统一词汇表（loop 只认一套，不许学各家方言）：
//   stop          → end_turn（正常答完）
//   tool_calls    → tool_use（要求执行工具）
//   length        → max_tokens（输出顶到上限）
//   content_filter → refusal（内容审核拒答）
// 消息结构转换（都是本文件的责任，组装层永远不需要知道）：
//   system 顶层字段       → 首条 role:system 消息
//   user 的 tool_result 块 → 独立的 role:tool 消息（tool_call_id 配对）
//   assistant 的 tool_use  → tool_calls 数组（arguments 重新序列化）
//   thinking 块            → 不上行。OpenAI 方言没有签名概念，且厂商官方指引
//                           多轮不回传 reasoning；丢弃是确定性行为，不破缓存纪律
import { SseParser } from '../sse.js'
import { isContextLimit, isContextLimitMessage } from '../overflow.js'
import type { Endpoint, StreamDeps } from './anthropic-messages.js'
import type { AssistantMessage, ContentBlock, ModelEvent, ModelInput, UserContentBlock } from '../types.js'

/** 协议或内容不自洽：据此归一出 error(kind=invalid) */
class ProtocolError extends Error {}

/** finish_reason → 统一 stopReason 词汇表 */
function normalizeStopReason(raw: string): string {
  switch (raw) {
    case 'stop':
      return 'end_turn'
    case 'tool_calls':
      return 'tool_use'
    case 'length':
      return 'max_tokens'
    case 'content_filter':
      return 'refusal'
    default:
      return raw // 未知原因原样透传，loop 会明确报错——不发明含义
  }
}

// ── 输入方向：ModelInput → OpenAI wire ──────────────────────────────

type WireMessage = Record<string, unknown>

/** assistant 内容块 → OpenAI 助理消息（content 文本 + tool_calls 数组；thinking 不上行） */
function assistantToWire(message: AssistantMessage): WireMessage {
  const text = message.content
    .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('')
  const toolUses = message.content.filter(
    (b): b is Extract<ContentBlock, { type: 'tool_use' }> => b.type === 'tool_use'
  )
  const wire: WireMessage = { role: 'assistant', content: text === '' ? null : text }
  if (toolUses.length > 0) {
    wire.tool_calls = toolUses.map((t) => ({
      id: t.id,
      type: 'function',
      function: { name: t.name, arguments: JSON.stringify(t.input ?? {}) },
    }))
  }
  return wire
}

/**
 * user 消息 → 一条或多条 wire 消息。
 * tool_result 块必须拆成独立的 role:tool 消息（OpenAI 的结构约束），
 * 其余文本块合并为一条 user 消息。纯文本 user 原样通过。
 */
function userToWire(content: string | UserContentBlock[]): WireMessage[] {
  if (typeof content === 'string') {return [{ role: 'user', content }]}
  const out: WireMessage[] = []
  const texts: string[] = []
  for (const block of content) {
    if (block.type === 'tool_result') {
      out.push({
        role: 'tool',
        tool_call_id: block.tool_use_id,
        content: block.content,
        // OpenAI 协议没有 is_error 字段——错误与否靠文本内容表达，
        // 这与 anthropic 方言的信息差是协议本身的，不发明字段弥补
      })
    } else {
      texts.push(block.text)
    }
  }
  if (texts.length > 0) {
    out.push({ role: 'user', content: texts.join('') })
  }
  return out
}

/** ModelInput → OpenAI wire messages：system 摆首条，其余逐条转换 */
export function toOpenAiWireMessages(input: ModelInput): WireMessage[] {
  const out: WireMessage[] = []
  if (input.system !== undefined) {
    out.push({ role: 'system', content: input.system })
  }
  for (const message of input.messages) {
    if (message.role === 'assistant') {
      out.push(assistantToWire(message))
    } else {
      out.push(...userToWire(message.content))
    }
  }
  return out
}

// ── 输出方向：chunk 流 → ModelEvent ────────────────────────────────

/** 进行中的工具调用：id/name 在首帧到达，arguments 分片按 index 拼接 */
type ToolCallState = { id: string; name: string; arguments: string }

/**
 * chunk 流的状态机：文本/思考增量即时上行，工具参数只拼不发，
 * finish_reason 到来时定稿并做自洽校验，[DONE] 是协议终界。
 */
class CompletionAssembler {
  private text = ''
  private thinking = ''
  private readonly toolCalls = new Map<number, ToolCallState>()
  private finishReason: string | undefined
  private usage: unknown

  /** 返回本 chunk 产生的事件；协议不自洽抛 ProtocolError */
  feed(chunk: Record<string, unknown>): ModelEvent[] {
    // OpenAI 流内错误形态：整个 chunk 就是错误对象
    if (typeof chunk.error === 'object' && chunk.error !== null) {
      const message = (chunk.error as { message?: unknown }).message
      const text = typeof message === 'string' ? message : JSON.stringify(chunk.error)
      return [{ type: 'error', kind: isContextLimitMessage(text) ? 'context_limit' : 'stream', message: text }]
    }

    if (chunk.usage !== undefined && chunk.usage !== null) {
      this.usage = chunk.usage // 累计语义：最后一帧为准（实测在 finish 帧同帧）
    }

    const choices = chunk.choices
    if (!Array.isArray(choices) || choices.length === 0) {return []}
    const choice = choices[0] as Record<string, unknown>
    if (typeof choice !== 'object' || choice === null) {return []}

    const delta = choice.delta as Record<string, unknown> | undefined
    const out: ModelEvent[] = []
    if (delta) {
      if (typeof delta.content === 'string' && delta.content !== '') {
        this.text += delta.content
        out.push({ type: 'text_delta', text: delta.content })
      }
      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content !== '') {
        this.thinking += delta.reasoning_content
        out.push({ type: 'thinking_delta', text: delta.reasoning_content })
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const fragment of delta.tool_calls) {
          this.toolCallFragment(fragment)
        }
      }
    }

    if (typeof choice.finish_reason === 'string' && choice.finish_reason !== null) {
      this.finishReason = choice.finish_reason
      out.push(...this.finish())
    }
    return out
  }

  private toolCallFragment(fragment: unknown): void {
    if (typeof fragment !== 'object' || fragment === null) {return}
    const f = fragment as Record<string, unknown>
    if (typeof f.index !== 'number') {throw new ProtocolError('tool_calls 分片缺少 index')}
    const state = this.toolCalls.get(f.index) ?? { id: '', name: '', arguments: '' }

    // 首帧带 id/type/function.name；后续帧只有 arguments 分片
    if (typeof f.id === 'string' && f.id !== '') {
      if (state.id !== '' && state.id !== f.id) {throw new ProtocolError('同一 index 的工具调用 id 变更')}
      state.id = f.id
    }
    const fn = f.function as Record<string, unknown> | undefined
    if (fn) {
      if (typeof fn.name === 'string' && fn.name !== '') {
        if (state.name !== '' && state.name !== fn.name) {throw new ProtocolError('同一 index 的工具名变更')}
        state.name = fn.name
      }
      if (typeof fn.arguments === 'string') {
        state.arguments += fn.arguments
      }
    }
    this.toolCalls.set(f.index, state)
  }

  /** finish_reason 到达：定稿校验并产出 finish。不等到 [DONE]——usage 已同帧到手 */
  private finish(): ModelEvent[] {
    const toolUses: ContentBlock[] = [...this.toolCalls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, state]) => {
        if (state.id === '') {throw new ProtocolError('工具调用缺少 id')}
        if (state.name === '') {throw new ProtocolError('工具调用缺少 name')}
        let input: unknown
        if (state.arguments === '') {
          input = {}
        } else {
          try {
            input = JSON.parse(state.arguments)
          } catch {
            throw new ProtocolError(`工具 ${state.name} 的参数不是合法 JSON`)
          }
        }
        return { type: 'tool_use' as const, id: state.id, name: state.name, input }
      })

    const ids = toolUses.map((t) => (t as Extract<ContentBlock, { type: 'tool_use' }>).id)
    if (new Set(ids).size !== ids.length) {throw new ProtocolError('工具调用 id 重复')}

    const stopReason = normalizeStopReason(this.finishReason ?? '')
    // 结束原因与内容自洽（与 anthropic 方言同一纪律）
    if (stopReason === 'end_turn' && toolUses.length > 0) {
      throw new ProtocolError('finish_reason 为 stop 但含工具调用')
    }
    if (stopReason === 'tool_use' && toolUses.length === 0) {
      throw new ProtocolError('finish_reason 为 tool_calls 但没有工具调用')
    }

    const content: ContentBlock[] = []
    if (this.thinking !== '') {content.push({ type: 'thinking', thinking: this.thinking })}
    if (this.text !== '') {content.push({ type: 'text', text: this.text })}
    content.push(...toolUses)

    const message: AssistantMessage = { role: 'assistant', content }
    const out: ModelEvent[] = []
    if (this.usage !== undefined) {out.push({ type: 'usage', usage: this.usage })}
    out.push({ type: 'finish', stopReason, message })
    return out
  }
}

/**
 * 工具声明的方言转换：内部规范形是 anthropic 风格 {name, description, input_schema}
 * （v1 工具都按它声明），OpenAI wire 要求 {type:'function', function:{…, parameters}}。
 * JSON Schema 本体是共享核心，差异只是包装——转换在这里而不是工具层，
 * 因为包装形状是协议知识。已是 OpenAI 形态的（带 type:function）原样通过。
 */
function toOpenAiWireTools(tools: unknown[]): unknown[] {
  return tools.map((tool) => {
    if (typeof tool !== 'object' || tool === null) {return tool}
    const t = tool as Record<string, unknown>
    if (t.type === 'function') {return tool}
    if (typeof t.name !== 'string') {return tool}
    return {
      type: 'function',
      function: {
        name: t.name,
        ...(typeof t.description === 'string' ? { description: t.description } : {}),
        parameters: t.input_schema ?? t.parameters ?? { type: 'object', properties: {} },
      },
    }
  })
}

/**
 * 发起一次 OpenAI chat completions 流式调用，逐 chunk 归一成 ModelEvent。
 * 终界是 [DONE] 哨兵；finish 在 finish_reason 帧产出（usage 同帧）。
 * 没收到 finish_reason 流就没了：不完整——哪怕工具参数已经收齐。
 */
export async function* streamOpenAiCompletions(
  input: ModelInput,
  endpoint: Endpoint,
  { fetchImpl = fetch, signal }: StreamDeps = {}
): AsyncGenerator<ModelEvent, void, void> {
  const wire = {
    ...input.options,
    model: input.model,
    messages: toOpenAiWireMessages(input),
    ...(input.tools.length > 0 ? { tools: toOpenAiWireTools(input.tools) } : {}),
    stream: true,
    stream_options: { include_usage: true },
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
    if (signal?.aborted) {return}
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
  const assembler = new CompletionAssembler()
  const reader = upstream.body.getReader()
  let finishSeen = false // finish 事件已产出（usage 同帧，产出即可收尾）
  try {
    for (;;) {
      const { done, value } = await reader.read()
      const frames = done ? [...parser.flush()] : [...parser.feed(value)]
      let doneSeen = false
      for (const frame of frames) {
        const data = frame.data.trim()
        if (data === '') {continue}
        if (data === '[DONE]') {
          doneSeen = true // 协议终界哨兵；finish 是否已产出单独判断
          break
        }
        let chunk: unknown
        try {
          chunk = JSON.parse(data)
        } catch {
          continue // 非 JSON 帧（注释/保活）：跳过
        }
        if (typeof chunk !== 'object' || chunk === null) {continue}
        let events: ModelEvent[]
        try {
          events = assembler.feed(chunk as Record<string, unknown>)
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
          if (event.type === 'finish') {finishSeen = true}
        }
        if (finishSeen) {break}
      }
      if (done || finishSeen || doneSeen) {break}
    }
  } catch (err) {
    if (signal?.aborted) {return}
    yield {
      type: 'error',
      kind: 'interrupted',
      message: err instanceof Error ? err.message : String(err),
    }
    return
  } finally {
    if (!finishSeen) {
      await reader.cancel().catch(() => undefined)
    }
    reader.releaseLock()
  }

  if (!finishSeen) {
    // 没收到 finish_reason 流就没了（含 [DONE] 提前出现）：不完整——哪怕工具参数已经收齐
    yield { type: 'error', kind: 'interrupted', message: '流在 finish 之前结束' }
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
