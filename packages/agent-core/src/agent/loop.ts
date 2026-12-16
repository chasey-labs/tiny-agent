// agent/loop.ts - Agent loop：多步驱动器
// 一步 = 一次模型请求 + 它引发的工具调用；一轮 = 用户输入到 done 全程。
// finish(tool_use) 不再报错——整批校验、串行执行、结果合在一条消息回传，再请求下一步。
// 本文件（乃至整个 agent/ 目录）不许出现任何 provider 名：归一化方向的机械检验。
import type { AgentEvent } from '@tiny-agent/shared'
import type { ContentBlock, ModelEvent } from '../providers/types.js'

export type ToolCall = { id: string; name: string; input: unknown }
export type ToolResult = { content: string; isError?: boolean }

/** 工具的三位一体：给模型的声明、整批校验、执行。注册表等第二个工具出现再抽 */
export type LoopTool = {
  name: string
  schema: unknown
  /** 返回 null 表示参数有效，否则为原因（回传给模型） */
  validate: (input: unknown) => string | null
  execute: (call: ToolCall) => Promise<ToolResult>
}

export type ModelCaller = (body: Record<string, unknown>) => AsyncGenerator<ModelEvent, void, void>

export type LoopDeps = {
  /** 原始请求体（model/messages/max_tokens/…）。tools 字段被核心覆盖——不接受调用方替换工具定义 */
  request: Record<string, unknown>
  callModel: ModelCaller
  tools: LoopTool[]
  signal?: AbortSignal
  /** 一轮内最多请求模型次数，含首次。默认 10 */
  maxSteps?: number
}

const DEFAULT_MAX_STEPS = 10

const invalid = (message: string): AgentEvent => ({ type: 'error', kind: 'invalid', message })

/** usage 跨步相加：数值键求和，其余键舍弃（明细类嵌套对象不是总量语义） */
function addUsage(acc: Record<string, number>, stepUsage: unknown): void {
  if (typeof stepUsage !== 'object' || stepUsage === null) {return}
  for (const [key, value] of Object.entries(stepUsage)) {
    if (typeof value === 'number') {
      acc[key] = (acc[key] ?? 0) + value
    }
  }
}

type ToolUseBlock = Extract<ContentBlock, { type: 'tool_use' }>

/**
 * 驱动一轮：重复「请求模型 → 翻译事件 → 按 stopReason 裁决」，直到 done 或出错。
 * 工具调用不发明独立流事件——调用列表取自 finish.message（单源，无发散）。
 */
export async function* runLoop({
  request,
  callModel,
  tools,
  signal,
  maxSteps = DEFAULT_MAX_STEPS,
}: LoopDeps): AsyncGenerator<AgentEvent, void, void> {
  const initialMessages = Array.isArray(request.messages) ? request.messages : []
  const messages: unknown[] = [...initialMessages]
  const schemas = tools.map((t) => t.schema)

  const usageTotal: Record<string, number> = {}
  let usageSteps = 0
  let usageMissing = false

  for (let step = 1; step <= maxSteps; step++) {
    const body = { ...request, messages, tools: schemas }
    let finish: Extract<ModelEvent, { type: 'finish' }> | undefined
    let stepUsage: unknown
    let failed = false

    for await (const event of callModel(body)) {
      switch (event.type) {
        case 'text_delta':
          yield { type: 'text', text: event.text }
          break
        case 'thinking_delta':
          yield { type: 'thinking', text: event.text }
          break
        case 'usage':
          stepUsage = event.usage // 步内累计语义：只取最后一次
          break
        case 'error':
          yield {
            type: 'error',
            kind: event.kind,
            message: event.message,
            ...(event.status !== undefined ? { status: event.status } : {}),
          }
          failed = true
          break
        case 'finish':
          finish = event
          break
      }
      if (failed || finish) {break}
    }
    if (failed) {return}
    if (!finish) {
      // 适配层契约：每步必以 finish 或 error 终。走到这里说明契约被破坏
      yield { type: 'error', kind: 'interrupted', message: '模型事件流不完整结束' }
      return
    }

    if (stepUsage !== undefined) {
      addUsage(usageTotal, stepUsage)
      usageSteps++
    } else {
      usageMissing = true
    }

    const stopReason = finish.stopReason
    if (stopReason === 'end_turn') {
      if (usageSteps > 0) {
        yield {
          type: 'usage',
          usage: usageTotal,
          ...(usageMissing ? { incomplete: true } : {}),
        }
      }
      yield { type: 'done' }
      return
    }
    if (stopReason !== 'tool_use') {
      yield* judgeFailure(stopReason)
      return
    }

    // finish(tool_use)：步数已尽则不执行该批
    if (step === maxSteps) {
      yield { type: 'error', kind: 'step_limit', message: `一轮内模型请求达到上限（${maxSteps} 次）` }
      return
    }

    const calls = finish.message.content.filter((b): b is ToolUseBlock => b.type === 'tool_use')
    const results = yield* executeBatch(calls, tools, signal)
    messages.push(finish.message, { role: 'user', content: results })
    if (signal?.aborted) {return} // 取消不收尾为成功或失败——B2 会完善中断记录
  }
}

/** 非成功结束原因的统一裁决：max_tokens/refusal/未知 → invalid */
function* judgeFailure(stopReason: string): Generator<AgentEvent, void, void> {
  switch (stopReason) {
    case 'max_tokens':
      yield invalid('回复达到长度上限')
      return
    case 'refusal':
      yield invalid('模型拒绝回答')
      return
    default:
      yield invalid(`未知结束原因：${stopReason}`)
      return
  }
}

type ToolResultBlock = {
  type: 'tool_result'
  tool_use_id: string
  content: string
  is_error?: boolean
}

/**
 * 整批校验 + 串行执行。
 * 校验是全有或全无：任一项无效则整批执行 0 次，各项按序标错回传（模型可据此修正）。
 * 执行是逐项 resilient：第一项失败不阻止第二项，失败项标错。
 * 两种失败都是回传给模型的工具结果，不是 loop 错误。
 */
async function* executeBatch(
  calls: ToolUseBlock[],
  tools: LoopTool[],
  signal: AbortSignal | undefined
): AsyncGenerator<AgentEvent, ToolResultBlock[], void> {
  const reasons = calls.map((call) => {
    const tool = tools.find((t) => t.name === call.name)
    if (!tool) {return `未知工具：${call.name}`}
    return tool.validate(call.input)
  })

  if (reasons.some((r) => r !== null)) {
    return calls.map((call, i) => ({
      type: 'tool_result' as const,
      tool_use_id: call.id,
      content: reasons[i] ?? '同批其他调用参数无效，本调用未执行',
      is_error: true,
    }))
  }

  const results: ToolResultBlock[] = []
  for (const call of calls) {
    const tool = tools.find((t) => t.name === call.name)
    if (!tool) {continue} // 整批校验已保证存在
    yield { type: 'tool_started', callId: call.id, name: call.name, input: call.input }
    let result: ToolResult
    try {
      result = await tool.execute({ id: call.id, name: call.name, input: call.input })
    } catch (err) {
      if (signal?.aborted) {throw err} // 整轮取消不是工具失败，向上传
      result = { content: `工具执行异常：${err instanceof Error ? err.message : String(err)}`, isError: true }
    }
    yield { type: 'tool_output', callId: call.id, output: result.content }
    yield { type: 'tool_finished', callId: call.id, isError: result.isError === true }
    results.push({
      type: 'tool_result',
      tool_use_id: call.id,
      content: result.content,
      ...(result.isError === true ? { is_error: true } : {}),
    })
  }
  return results
}
