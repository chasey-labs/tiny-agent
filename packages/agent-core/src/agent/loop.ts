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
//
// ── 持久化先于进度（#25）────────────────────────────────────
// 每个前进点都门控在 sync() 上：记录没落盘，世界不许变——
//   step/start 已同步   → 才能请求模型
//   tool/start 已同步   → 才能执行工具
//   tool/result 已同步  → 才能发 tool_finished 或追问
//   turn/end 已同步     → 才能发 done
// 磁盘上的日志永远领先于现实世界：崩溃恢复（#27）时，
// 「记了没做」可以谨慎重试，「做了没记」只能是 unknown。
// sync 失败即停写停调用：报 storage_error（含最后确认 seq），
// 不补写虚假的成功或中断记录——写盘坏了还拿写盘报告就滑稽了。
import type { AgentEvent } from '@tiny-agent/shared'
import { buildContext } from '../context/build.js'
import type { ContentBlock, ModelEvent, ModelInput } from '@tiny-agent/provider/types'
import { isValidId } from '../session/events.js'
import { createMemoryLog, StorageError, type SessionLog } from '../session/memory.js'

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
  /** 真正执行。抛异常不外泄：loop 捕获后归一为工具失败结果回传（取消除外）。
      signal 是本轮的取消信号：执行中应感知它并尽快退出——被取消不是工具失败 */
  execute: (call: ToolCall, signal?: AbortSignal) => Promise<ToolResult>
}

/** 模型调用入口：吃组装好的 provider 无关输入。适配层只做协议转换，没有内容裁量权。
    signal 由 loop 逐次传递（本轮取消信号）：取消必须能中止在飞请求——
    壳在闭包里捕获自己的信号是巧合正确，turn 拥有取消时只有逐次传递才必然正确 */
export type ModelCaller = (input: ModelInput, signal?: AbortSignal) => AsyncGenerator<ModelEvent, void, void>

/**
 * 阶段通报：loop 在【发起】风险操作前同步调用——不是事后通知。
 * model_request=即将请求模型；tool_exec=即将执行该调用。
 * 消费者是 runTurn 的内存快照：取消期间能定位到具体的步与调用号
 */
export type LoopPhase =
  | { kind: 'model_request'; stepId: number }
  | { kind: 'tool_exec'; stepId: number; callId: string }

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
  /** 阶段通报钩子（可选）：runTurn 用来维护内存快照，见 LoopPhase */
  onPhase?: (phase: LoopPhase) => void
  /** 接收通报（可选，#26）：首次 sync 成功后同步调用一次——
      此时 turn/start 已确认持久，本轮「被系统接收」成为跨死亡有效的事实。
      接收是持久化事实而非注册表事实，所以这个钩子只能长在首次 sync 的位置 */
  onAccepted?: () => void
}

const DEFAULT_MAX_STEPS = 10

const invalid = (message: string): AgentEvent => ({ type: 'error', kind: 'invalid', message })

const cancelled = (message: string): AgentEvent => ({ type: 'error', kind: 'cancelled', message })

/**
 * 取消配平：本轮 assistant/message 声明的每个 tool_use 都必须有结果。
 * 取消让执行中途停摆，留下的缺口不补会让下一轮 buildContext 以配对腐败
 * 永远拒绝请求——这不是记录整洁，是恢复能力的组成部分：
 *   有 tool/start 无 result → unknown：副作用可能已发生，结局不明，禁止盲目重跑
 *   连 start 都没有          → not_started：从未执行，无副作用
 * 回传文本是写给未来的模型的（下一轮会从日志重建它），必须自描述。
 */
function reconcileToolPairing(log: SessionLog, sessionId: string, turnId: string): void {
  const turnEvents = log.events.filter((e) => e.turnId === turnId)
  const toolUses: { stepId: number; callId: string; name: string }[] = []
  for (const e of turnEvents) {
    if (e.type !== 'assistant/message') {continue}
    for (const block of e.message.content) {
      if (block.type === 'tool_use') {
        toolUses.push({ stepId: e.stepId, callId: block.id, name: block.name })
      }
    }
  }
  for (const use of toolUses) {
    const hasResult = turnEvents.some((e) => e.type === 'tool/result' && e.callId === use.callId)
    if (hasResult) {continue}
    const hasStart = turnEvents.some((e) => e.type === 'tool/start' && e.callId === use.callId)
    log.append({
      type: 'tool/result',
      sessionId,
      turnId,
      stepId: use.stepId,
      callId: use.callId,
      name: use.name,
      content: hasStart
        ? '工具结局不明：执行途中本轮被取消。副作用可能已发生，重跑前必须先核对'
        : '工具未执行：本轮在它开始前已取消，没有任何副作用',
      isError: true,
      durationMs: 0,
      state: hasStart ? 'unknown' : 'not_started',
    })
  }
}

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
  onPhase,
  onAccepted,
}: LoopDeps): AsyncGenerator<AgentEvent, void, void> {
  const sid = sessionId ?? crypto.randomUUID()
  const tid = turnId ?? crypto.randomUUID()
  if (!isValidId(sid) || !isValidId(tid)) {
    yield invalid('sessionId/turnId 须为带连字符的小写 UUID v4')
    return
  }
  const theLog = log ?? createMemoryLog()

  const initialMessages = Array.isArray(request.messages) ? request.messages : []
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

  // ── 取消收官：恰好一次，不发 done ──
  // 配平（补 not_started/unknown）先于 turn/end——它们是同一轮记录的一部分。
  // 收尾不使用已取消的信号：这些落账是内存写，未来的 fsync（#25）也不得走被取消的通道
  const CANCEL_MESSAGE = '本轮已被停止'
  const finalizeCancel = (): void => {
    reconcileToolPairing(theLog, sid, tid)
    theLog.append({
      type: 'turn/end',
      sessionId: sid,
      turnId: tid,
      status: 'interrupted',
      error: { kind: 'cancelled', message: CANCEL_MESSAGE },
    })
  }
  // ── 持久化门（#25 的进度闸）──
  // 返回 null=已确认持久；非 null=storage_error 事件（调用方 yield 后立即 return）。
  // 失败只报一次：首次失败后 loop 立即停，后续闸门不会再被走到
  let storageBroken = false
  let acceptanceFired = false
  const syncOrReport = async (): Promise<AgentEvent | null> => {
    if (storageBroken) {
      return { type: 'error', kind: 'storage_error', message: '保存失败：存储已处于失败态' }
    }
    try {
      await theLog.sync()
      if (!acceptanceFired) {
        // 首次 sync 成功 ⟺ turn/start 确认持久——接收点与闸门位置天然同一（#25 门控
        // 保证此时模型零调用、工具零执行：未接收 ⟹ 世界上不存在本轮任何副作用）
        acceptanceFired = true
        onAccepted?.()
      }
      return null
    } catch (err) {
      storageBroken = true
      // durableSeq 是内存态事实：上报不依赖再次写盘（写盘坏了还拿写盘报告就滑稽了）
      const durableSeq = err instanceof StorageError ? err.durableSeq : 0
      const detail = err instanceof Error ? err.message : String(err)
      return {
        type: 'error',
        kind: 'storage_error',
        message: `保存失败：已确认持久到第 ${durableSeq} 条，之后的进展可能丢失。${detail}`,
      }
    }
  }
  /** 取消检查点的统一形态：落账 + 持久化 + 事件。记录没落盘就不报告终局——
      取消记录同样是恢复的依据，sync 不感知取消信号（落账永远值得完成） */
  const cancelCheckpoint = async (): Promise<AgentEvent> => {
    finalizeCancel()
    return (await syncOrReport()) ?? cancelled(CANCEL_MESSAGE)
  }

  for (let step = 1; step <= maxSteps; step++) {
    const stepStartEvent = theLog.append({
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

    // ── 上下文组装：每步从事件日志重建，不维护可变的 messages ──
    // 这是「日志即唯一真相源」闭环的地方：模型看到的一切都能从记录复算，
    // 也意味着配对腐败（历史缺结果）会在这里拦住请求，而不是发给上游撞协议错误
    // 停点【准备请求模型】：取消发生在两步之间时在这里收口，后续调用 0 次
    if (signal?.aborted) {
      yield await cancelCheckpoint()
      return
    }
    // 进度闸【请求模型前】：turn/start 与 step/start 没落盘就不许发请求——
    // 否则崩溃后日志里没有这一步存在过的痕迹，模型却已经在烧钱
    {
      const broken = await syncOrReport()
      if (broken) {
        yield broken
        return
      }
    }
    // 闸门后的取消检查（与工具门同理）：取消若发生在 sync 在途期间，
    // 没有这一关就会带着已 aborted 的信号进入 callModel（#26 实测确认的漏洞）。
    // 此时 turn/start 已落盘——接收事实保留，按取消路径记 interrupted，不再调用模型；
    // 若 sync 本身失败则上面已报 storage_error——存储失败优先于取消，不补写中断
    if (signal?.aborted) {
      yield await cancelCheckpoint()
      return
    }
    onPhase?.({ kind: 'model_request', stepId: step })
    if (stepStartEvent.type !== 'step/start') {throw new Error('unreachable')}
    const built = buildContext(theLog.events, stepStartEvent)
    if (!built.ok) {
      failTurn('invalid', built.reason)
      yield (await syncOrReport()) ?? invalid(built.reason)
      return
    }
    const stepStart = performance.now()
    let firstTextMs: number | null = null
    let finish: Extract<ModelEvent, { type: 'finish' }> | undefined
    let stepUsage: unknown
    let failed = false

    // ── 阶段一：消费本步模型事件流 ──
    // 文本/思考增量实时透传给 UI（不攒批——滴速是产品价值）；
    // usage 只记最后一次（步内累计语义）；finish 到来即步终。
    // 注意此时还不能执行任何工具：参数流式分片，finish 之前不完整
    for await (const event of callModel(built.input, signal)) {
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
          yield (await syncOrReport()) ?? {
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
      // 停点【模型生成中】：适配层感知取消后静默收场，流自然终止——
      // 先看取消再看断流，因果三分（用户停止/模型断流/进程中断）在这里分流
      if (signal?.aborted) {
        yield cancelCheckpoint()
        return
      }
      const message = '模型事件流不完整结束'
      failTurn('interrupted', message)
      yield (await syncOrReport()) ?? { type: 'error', kind: 'interrupted', message }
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
      // 停点【提交答案前】：取消先于结束记录写入则中断胜出；
      // 反过来 append 一旦执行，裁决不再改——竞速规则就是这么简单
      if (signal?.aborted) {
        yield cancelCheckpoint()
        return
      }
      theLog.append({
        type: 'turn/end',
        sessionId: sid,
        turnId: tid,
        status: 'completed',
        answer: textOfMessage(finish.message.content),
      })
      // 进度闸【发 done 前】：turn/end 没落盘就不许报告完成——
      // 「答案已保存而 done 未送达」是合法状态，反过来不是
      {
        const broken = await syncOrReport()
        if (broken) {
          yield broken
          return
        }
      }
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
      yield (await syncOrReport()) ?? invalid(message)
      return
    }

    // ── 走到这里 stopReason === 'tool_use'：模型请求调工具，闭环的咽喉 ──
    // 步数已尽则不执行该批（防止无限循环烧钱），明确报错收官
    if (step === maxSteps) {
      const message = `一轮内模型请求达到上限（${maxSteps} 次）`
      failTurn('step_limit', message)
      yield (await syncOrReport()) ?? { type: 'error', kind: 'step_limit', message }
      return
    }

    // 停点【工具执行前】：取消发生在这里则整批不启动（配平补 not_started）
    if (signal?.aborted) {
      yield await cancelCheckpoint()
      return
    }
    // 从完整助手消息中提取本批调用（tool_use.id 即 callId，与结果配对全靠它）
    const calls = finish.message.content.filter((b): b is ToolUseBlock => b.type === 'tool_use')
    yield* executeBatch(
      calls,
      tools,
      signal,
      { log: theLog, sessionId: sid, turnId: tid, stepId: step, syncOrReport },
      onPhase
    )
    // 闭环合拢不靠手动拼消息：助手消息与工具结果都已落账（assistant/message、
    // tool/result），下一步的 buildContext 会从日志把它们重建进上下文——
    // 这同时保证回传给模型的就是记录里的，一字不差（缓存前缀不破）
    // 批内存储失败：错误事件已在批内产出，loop 不再前进（防重复报告）
    if (storageBroken) {return}
    // 批执行中被取消：在这里收口（在飞调用的缺口由配平补 unknown/not_started）
    if (signal?.aborted) {
      yield await cancelCheckpoint()
      return
    }
  }
}

type BatchContext = {
  log: SessionLog
  sessionId: string
  turnId: string
  stepId: number
  syncOrReport: () => Promise<AgentEvent | null>
}

/**
 * 整批校验 + 串行执行。
 * 校验是全有或全无：任一项无效则整批执行 0 次，各项按序标错落账（模型可据此修正）。
 * 执行是逐项 resilient：第一项失败不阻止第二项，失败项标错。
 * 两种失败都是回传给模型的工具结果——对模型可见，所以都必须落账。
 * 本函数不返回结果：结果的归宿是会话日志，下一步由 buildContext 从日志重建，
 * 不存在第二份可变副本（model-visible ⟺ logged 的结构保证）。
 */
async function* executeBatch(
  calls: ToolUseBlock[],
  tools: LoopTool[],
  signal: AbortSignal | undefined,
  ctx: BatchContext,
  onPhase?: (phase: LoopPhase) => void
): AsyncGenerator<AgentEvent, void, void> {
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
    for (const [i, call] of calls.entries()) {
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
    }
    return
  }

  // ── 第二道工序：逐项串行执行（resilient）──
  // 与校验相反：单项失败不阻止后续项——每项调用是独立请求，模型要知道
  // 每一项的真实结局。串行而非并行：v1 工具少且有副作用，保序执行让
  // 事件日志与现实严格一致；并行是 D 组性能票的事
  for (const call of calls) {
    // 停点【两次工具之间】：取消后不再启动新调用——未启动项由配平补 not_started
    if (signal?.aborted) {return}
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
    // 进度闸【执行工具前】：tool/start（连同之前的 assistant/message）没落盘
    // 就不许碰真实世界——崩溃后日志必须能说清「这个副作用到底开始没有」
    {
      const broken = await ctx.syncOrReport()
      if (broken) {
        yield broken
        return
      }
    }
    // 闸门后的取消检查：sync 等待期间取消可能才到——没执行就是没执行
    if (signal?.aborted) {return}
    onPhase?.({ kind: 'tool_exec', stepId, callId: call.id })
    const toolStart = performance.now()
    let result: ToolResult
    try {
      result = await tool.execute({ id: call.id, name: call.name, input: call.input }, signal)
    } catch (err) {
      // 停点【工具运行中】：执行感知取消而抛出——不落 result（结局不明是诚实的，
      // 配平会补 unknown），本函数返回后由 loop 的取消检查点收官
      if (signal?.aborted) {return}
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
    // 进度闸【发 tool_finished 前】：结果没落盘就不许宣告结局——
    // 崩溃后恢复靠这份记录判断「做没做完」，宣告先于落盘就是说谎
    {
      const broken = await ctx.syncOrReport()
      if (broken) {
        yield broken
        return
      }
    }
    yield { type: 'tool_output', callId: call.id, output: result.content }
    yield { type: 'tool_finished', callId: call.id, isError: result.isError === true }
  }
}
