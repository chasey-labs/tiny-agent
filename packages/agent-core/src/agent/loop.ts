// agent/loop.ts - Agent loop：多步驱动器 + 会话事件落账
// 一步 = 一次模型请求 + 它引发的工具调用；一轮 = 用户输入到 done 全程。
// model-visible ⟺ logged：发给模型的一切（含校验失败的回传）必须能从日志重建。
// 本文件（乃至整个 agent/ 目录）不许出现任何 provider 名：归一化方向的机械检验。
//
// ── 文件结构导览 ────────────────────────────────────────────────
// LoopTool 类型        工具的三位一体契约（schema/validate/execute），
//                      本体实现在 tools/ 目录，这里只面向接口驱动
// runLoop              一轮的驱动循环（本文件主体）：
//                        每步 = 发请求（注入工具 schema）→ 翻译模型事件流
//                        → 按 stopReason 裁决 → tool_use 则 executeBatch
//                        执行 → tool_result 回传 → 下一步
// executeBatch         工具批执行器（文件底部）：整批校验全有或全无，
//                      通过后逐项串行执行；两种失败语义对比见函数注释
// ────────────────────────────────────────────────────────────────
// 注意：loop 不「决定」调不调工具——决策权在模型。loop 的职责是
// 把工具的存在告知模型（schema 注入）、诚实执行模型的调用请求、
// 把结果原样回传。这是 agent 与 chatbot 的分界线。
import type { AgentEvent } from '@tiny-agent/shared'
import type { ContentBlock, ModelEvent } from '../providers/types.js'
import { isValidId } from '../session/events.js'
import { createMemoryLog, type SessionLog } from '../session/memory.js'

export type ToolCall = { id: string; name: string; input: unknown }
export type ToolResult = { content: string; isError?: boolean }

/**
 * 工具的三位一体契约：schema（告诉模型「有我、怎么调我」）、
 * validate（执行前的参数把关）、execute（真正干活）。
 * 三者必须同源——schema 承诺的参数形态就是 validate 验收的、execute 消费的。
 * 工具本体在 tools/ 目录实现（如 web-fetch.ts），由壳（server/CLI）注册注入；
 * 注册表抽象等第二个工具出现再抽（现在抽是投机）。
 */
export type LoopTool = {
  name: string
  /** 发给模型的工具声明（provider 协议的工具格式由适配层转换，这里存原始形态） */
  schema: unknown
  /** 执行前校验参数：返回 null 表示有效，否则为原因——原因会回传给模型让它自我修正 */
  validate: (input: unknown) => string | null
  /** 真正执行。抛异常不外泄：loop 捕获后归一为工具失败结果回传（取消除外） */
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
  /** 会话号与轮次号：UUID v4（调用方生成）。缺省时核心自配——HTTP 接线（C 组）落地前的过渡形态 */
  sessionId?: string
  turnId?: string
  /** 会话日志：多轮连续性由调用方持有同一实例达成。缺省时每轮自配（事件仍落账但不可取回） */
  log?: SessionLog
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

/** 本轮问题：最后一条用户消息的文本（字符串或文本块拼接）。#36 会按快照重建，这里是 v1 直取 */
function extractQuestion(messages: unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (typeof m !== 'object' || m === null) {continue}
    if ((m as { role?: unknown }).role !== 'user') {continue}
    const content = (m as { content?: unknown }).content
    if (typeof content === 'string') {return content}
    if (Array.isArray(content)) {
      return content
        .filter((b) => typeof b === 'object' && b !== null && (b as { type?: unknown }).type === 'text')
        .map((b) => ((b as { text?: string }).text ?? ''))
        .join('')
    }
  }
  return ''
}

const textOfMessage = (content: ContentBlock[]): string =>
  content
    .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('')

/**
 * 驱动一轮：重复「请求模型 → 翻译事件 → 按 stopReason 裁决」，直到 done 或出错。
 * 全程把事实写进会话日志：turn/start → (step/start → assistant/message → tool/*) ×n → turn/end。
 */
export async function* runLoop({
  request,
  callModel,
  tools,
  signal,
  maxSteps = DEFAULT_MAX_STEPS,
  sessionId,
  turnId,
  log,
}: LoopDeps): AsyncGenerator<AgentEvent, void, void> {
  const sid = sessionId ?? crypto.randomUUID()
  const tid = turnId ?? crypto.randomUUID()
  if (!isValidId(sid) || !isValidId(tid)) {
    yield invalid('sessionId/turnId 须为带连字符的小写 UUID v4')
    return
  }
  const theLog = log ?? createMemoryLog()

  const initialMessages = Array.isArray(request.messages) ? request.messages : []
  const messages: unknown[] = [...initialMessages]
  const schemas = tools.map((t) => t.schema)
  const options = Object.fromEntries(
    Object.entries(request).filter(([k]) => k !== 'messages' && k !== 'tools' && k !== 'stream')
  )

  theLog.append({ type: 'turn/start', sessionId: sid, turnId: tid, input: extractQuestion(initialMessages) })

  const usageTotal: Record<string, number> = {}
  let usageSteps = 0
  let usageMissing = false

  /** 整轮失败收官：先落账再发事件 */
  const failTurn = (kind: string, message: string): void => {
    theLog.append({ type: 'turn/end', sessionId: sid, turnId: tid, status: 'failed', error: { kind, message } })
  }

  for (let step = 1; step <= maxSteps; step++) {
    theLog.append({
      type: 'step/start',
      sessionId: sid,
      turnId: tid,
      stepId: step,
      historyCutoffSeq: theLog.lastSeq,
      model: typeof request.model === 'string' ? request.model : '',
      ...(request.system !== undefined ? { system: request.system } : {}),
      tools: schemas,
      options,
    })

    // 工具在这里「进入」模型的世界：schema 随每次请求上行，
    // 模型据此决定是否发起 tool_use。messages 每步都在变（工具结果追加），所以逐步重建
    const body = { ...request, messages, tools: schemas }
    const stepStart = performance.now()
    let firstTextMs: number | null = null
    let finish: Extract<ModelEvent, { type: 'finish' }> | undefined
    let stepUsage: unknown
    let failed = false

    // ── 阶段一：消费本步模型事件流 ──
    // 文本/思考增量实时透传给 UI（不攒批——滴速是产品价值）；
    // usage 只记最后一次（步内累计语义）；finish 到来即步终。
    // 注意此时还不能执行任何工具：参数流式分片，finish 之前不完整
    for await (const event of callModel(body)) {
      switch (event.type) {
        case 'text_delta':
          if (firstTextMs === null && event.text !== '') {
            firstTextMs = performance.now() - stepStart
          }
          yield { type: 'text', text: event.text }
          break
        case 'thinking_delta':
          yield { type: 'thinking', text: event.text }
          break
        case 'usage':
          stepUsage = event.usage // 步内累计语义：只取最后一次
          break
        case 'error': {
          failTurn(event.kind, event.message)
          yield {
            type: 'error',
            kind: event.kind,
            message: event.message,
            ...(event.status !== undefined ? { status: event.status } : {}),
          }
          failed = true
          break
        }
        case 'finish':
          finish = event
          break
      }
      if (failed || finish) {break}
    }
    if (failed) {return}
    if (!finish) {
      const message = '模型事件流不完整结束'
      failTurn('interrupted', message)
      yield { type: 'error', kind: 'interrupted', message }
      return
    }

    theLog.append({
      type: 'assistant/message',
      sessionId: sid,
      turnId: tid,
      stepId: step,
      message: finish.message,
      stopReason: finish.stopReason,
      ...(stepUsage !== undefined ? { usage: stepUsage } : {}),
      durationMs: performance.now() - stepStart,
      firstTextMs,
    })

    if (stepUsage !== undefined) {
      addUsage(usageTotal, stepUsage)
      usageSteps++
    } else {
      usageMissing = true
    }

    // ── 阶段二：按 stopReason 裁决这一步怎么收官 ──
    // end_turn=任务完成发 done；tool_use=进入工具执行（下面）；
    // max_tokens/refusal/未知=明确失败。「模型结束 ≠ 任务完成」是这里的核心戒律
    const stopReason = finish.stopReason
    if (stopReason === 'end_turn') {
      theLog.append({
        type: 'turn/end',
        sessionId: sid,
        turnId: tid,
        status: 'completed',
        answer: textOfMessage(finish.message.content),
      })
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
      const message =
        stopReason === 'max_tokens'
          ? '回复达到长度上限'
          : stopReason === 'refusal'
            ? '模型拒绝回答'
            : `未知结束原因：${stopReason}`
      failTurn('invalid', message)
      yield invalid(message)
      return
    }

    // ── 走到这里 stopReason === 'tool_use'：模型请求调工具，闭环的咽喉 ──
    // 步数已尽则不执行该批（防止无限循环烧钱），明确报错收官
    if (step === maxSteps) {
      const message = `一轮内模型请求达到上限（${maxSteps} 次）`
      failTurn('step_limit', message)
      yield { type: 'error', kind: 'step_limit', message }
      return
    }

    // 从完整助手消息中提取本批调用（tool_use.id 即 callId，与结果配对全靠它）
    const calls = finish.message.content.filter((b): b is ToolUseBlock => b.type === 'tool_use')
    const results = yield* executeBatch(calls, tools, signal, { log: theLog, sessionId: sid, turnId: tid, stepId: step })
    // 闭环合拢：助手消息原样入史（含思考签名，协议要求），
    // 工具结果按调用顺序以 user 角色的 tool_result 块回传——模型下一步据此继续
    messages.push(finish.message, { role: 'user', content: results })
    if (signal?.aborted) {return} // 取消不收尾为成功或失败——B3 会完善中断记录
  }
}

type ToolResultBlock = {
  type: 'tool_result'
  tool_use_id: string
  content: string
  is_error?: boolean
}

type BatchContext = {
  log: SessionLog
  sessionId: string
  turnId: string
  stepId: number
}

/**
 * 整批校验 + 串行执行。
 * 校验是全有或全无：任一项无效则整批执行 0 次，各项按序标错回传（模型可据此修正）。
 * 执行是逐项 resilient：第一项失败不阻止第二项，失败项标错。
 * 两种失败都是回传给模型的工具结果——对模型可见，所以都必须落账。
 */
async function* executeBatch(
  calls: ToolUseBlock[],
  tools: LoopTool[],
  signal: AbortSignal | undefined,
  ctx: BatchContext
): AsyncGenerator<AgentEvent, ToolResultBlock[], void> {
  const { log, sessionId, turnId, stepId } = ctx

  // ── 第一道工序：整批校验（全有或全无）──
  // 逐项过 validate，但任一失败则整批不执行——执行一半回传一半会让模型
  // 难以分辨哪些副作用真实发生过。失败原因回传，模型下一步可自我修正
  const reasons = calls.map((call) => {
    const tool = tools.find((t) => t.name === call.name)
    if (!tool) {return `未知工具：${call.name}`}
    return tool.validate(call.input)
  })

  if (reasons.some((r) => r !== null)) {
    return calls.map((call, i) => {
      const content = reasons[i] ?? '同批其他调用参数无效，本调用未执行'
      // 未执行所以无 tool/start；但回传文本对模型可见，必须落账
      log.append({
        type: 'tool/result',
        sessionId,
        turnId,
        stepId,
        callId: call.id,
        name: call.name,
        content,
        isError: true,
        durationMs: 0,
      })
      return { type: 'tool_result' as const, tool_use_id: call.id, content, is_error: true }
    })
  }

  // ── 第二道工序：逐项串行执行（resilient）──
  // 与校验相反：单项失败不阻止后续项——每项调用是独立请求，模型要知道
  // 每一项的真实结局。串行而非并行：v1 工具少且有副作用，保序执行让
  // 事件日志与现实严格一致；并行是 D 组性能票的事
  const results: ToolResultBlock[] = []
  for (const call of calls) {
    const tool = tools.find((t) => t.name === call.name)
    if (!tool) {continue} // 整批校验已保证存在
    log.append({
      type: 'tool/start',
      sessionId,
      turnId,
      stepId,
      callId: call.id,
      name: call.name,
      input: call.input,
    })
    yield { type: 'tool_started', callId: call.id, name: call.name, input: call.input }
    const toolStart = performance.now()
    let result: ToolResult
    try {
      result = await tool.execute({ id: call.id, name: call.name, input: call.input })
    } catch (err) {
      if (signal?.aborted) {throw err} // 整轮取消不是工具失败，向上传
      result = { content: `工具执行异常：${err instanceof Error ? err.message : String(err)}`, isError: true }
    }
    const durationMs = performance.now() - toolStart
    log.append({
      type: 'tool/result',
      sessionId,
      turnId,
      stepId,
      callId: call.id,
      name: call.name,
      content: result.content,
      isError: result.isError === true,
      durationMs,
    })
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
