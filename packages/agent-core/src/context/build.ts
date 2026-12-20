// context/build.ts - 从会话事件组装每一步的模型输入（纯函数）
//
// ── 缓存稳定性的保证（为什么这样设计）──────────────────────────────
// DeepSeek 按前缀命中上下文缓存：一次请求里 system+tools+messages 与前次
// 一致的最长前缀享受 cache_read 折扣。缓存失效的代价是整段历史重新计费。
// 本组装器用四条纪律保住前缀：
//   1. 严格前缀增长：事件日志只追加、组装按 seq 顺序重放，所以第 N+1 步
//      的 messages 必然以第 N 步的 messages 为前缀，只多不少——步进之间
//      历史部分字节级不变，缓存命中最大化
//   2. 确定性：同一批事件 + 同一快照 → 同样的输出，每次、每步都如此。
//      没有时间戳、没有随机排序、没有配置时移——纯函数不是品味选择，
//      是缓存命中率（=钱）和审计可复现性的共同前提
//   3. 历史内容零改写：记录里的工具结果、助手消息原样回传，绝不重新
//      截断/重抓/编辑。改一个历史字节，其后所有步骤的前缀全部失效——
//      所以截断只发生在执行时（#41），组装时记录是什么就用什么
//   4. 思考签名原样回传：既是协议要求，也是缓存要求——篡改签名同样破前缀
// 跨轮设置变更（换模型、改 max_tokens）会使缓存从新设置处开始重建，
// 这是诚实的代价：快照钉住每步当时的设置，我们不为了缓存对历史撒谎。
//
// ── 最小化上下文装载（什么不进上下文）──────────────────────────────
//   · 截止序号以外的事件一律不可见——还原第 2 步时，后来的答案、追问、
//     设置变更都不可能泄漏进去（快照保真）
//   · 孤立问题不进：一轮没产出任何助手消息就结束了，那次提问是死重
//     token，且连续两条 user 消息违反协议交替性
//   · 半截内容根本不存在于日志（#23：只有完整消息才落账），无需过滤
//   · 每条事实恰好一次：问题、调用、结果、答案各一份——不复制、不摘要
//     重复（压缩是将来独立立项的事，组装器不代劳）
//   · UI 投影的修饰（卡片形态、摘要）永不进模型输入——模型只看事实
//
// ── 组装器不当修复工 ───────────────────────────────────────────────
// 配对腐败（调用缺结果、结果对不上调用）→ 阻止请求，报错给 loop。
// 不补记录、不猜测、不绕路——修复是恢复逻辑（B6）的职责，
// 组装器替它补洞只会让腐败永远隐形。
import type { Message, ModelInput, UserContentBlock } from '@tiny-agent/provider/types'
import type { SessionEvent } from '../session/events.js'

type StepStart = Extract<SessionEvent, { type: 'step/start' }>
type AssistantMessageEvent = Extract<SessionEvent, { type: 'assistant/message' }>
type ToolUseBlock = { type: 'tool_use'; id: string; name: string; input: unknown }

export type BuildResult = { ok: true; input: ModelInput } | { ok: false; reason: string }

type ToolResultEvent = Extract<SessionEvent, { type: 'tool/result' }>

type StepChunk = { message?: AssistantMessageEvent; results: ToolResultEvent[] }

type TurnChunk = {
  input: string
  ended: boolean
  endStatus?: 'completed' | 'failed' | 'interrupted'
  /** stepId → 该步的消息与结果（按事件顺序自然有序） */
  steps: Map<number, StepChunk>
}

/**
 * 组装目标步的模型输入。
 * @param events 会话事件（任意前缀——函数只读 cutoff 以内的，其余视而不见）
 * @param stepStart 目标步的快照事件：设置来源 + 历史截止序号
 */
export function buildContext(events: readonly SessionEvent[], stepStart: StepStart): BuildResult {
  const cutoff = stepStart.historyCutoffSeq
  const relevant = events.filter((e) => e.seq <= cutoff && e.turnId !== undefined)

  // ── 第一遍：按轮分块（保持 seq 顺序）──
  const turns: TurnChunk[] = []
  let current: TurnChunk | undefined
  for (const event of relevant) {
    if (event.type === 'turn/start') {
      current = { input: event.input, ended: false, steps: new Map() }
      turns.push(current)
    } else if (event.type === 'turn/end') {
      if (current) {
        current.ended = true
        current.endStatus = event.status
      }
    } else if (!current) {
      continue // 轮外事件（不应存在）不参与组装
    } else if (event.type === 'assistant/message') {
      const step: StepChunk = current.steps.get(event.stepId) ?? { results: [] }
      step.message = event
      current.steps.set(event.stepId, step)
    } else if (event.type === 'tool/result') {
      const step: StepChunk = current.steps.get(event.stepId) ?? { results: [] }
      step.results.push(event)
      current.steps.set(event.stepId, step)
    }
  }

  // ── 第二遍：逐轮产出消息，校验配对 ──
  const messages: Message[] = []
  for (const turn of turns) {
    const stepIds = [...turn.steps.keys()].sort((a, b) => a - b)
    const hasAssistant = stepIds.some((id) => turn.steps.get(id)?.message !== undefined)
    if (!hasAssistant && turn.ended) {
      continue // 孤立问题：整轮零产出，问题与噪声一并丢弃
    }
    messages.push({ role: 'user', content: turn.input })

    for (const stepId of stepIds) {
      const step = turn.steps.get(stepId)
      if (!step) {continue}
      if (step.results.length > 0 && !step.message) {
        return { ok: false, reason: `第 ${stepId} 步有工具结果但无助手消息：历史配对腐败` }
      }
      if (!step.message) {continue}
      const calls = step.message.message.content.filter(
        (b): b is ToolUseBlock => typeof b === 'object' && b !== null && (b as { type?: unknown }).type === 'tool_use'
      )
      if (calls.length === 0) {
        if (step.results.length > 0) {
          return { ok: false, reason: `第 ${stepId} 步的助手消息未调用工具却存在工具结果：历史配对冲突` }
        }
        // 纯文本步 = 最终回答候选。未交付过滤（P2-build）：非 completed 收官的
        // 回答从未抵达用户——把它当历史是替用户对模型说谎；问题真实问过保留，
        // 含工具调用的消息是工作事实不受此过滤
        if (turn.endStatus === 'completed') {
          messages.push(step.message.message)
        }
        continue
      }
      // 含工具调用的步：工作事实——中断轮也保真放行
      messages.push(step.message.message)

      // 配对校验：每个调用恰好一个结果，每个结果对得上调用——缺一即腐败，阻止请求
      const byCallId = new Map<string, (typeof step.results)[number]>()
      for (const result of step.results) {
        if (byCallId.has(result.callId)) {
          return { ok: false, reason: `调用 ${result.callId} 有重复结果：历史配对冲突` }
        }
        byCallId.set(result.callId, result)
      }
      for (const result of step.results) {
        if (!calls.some((c) => c.id === result.callId)) {
          return { ok: false, reason: `结果 ${result.callId} 对不上本步任何调用：历史配对冲突` }
        }
      }
      for (const call of calls) {
        if (!byCallId.has(call.id)) {
          return { ok: false, reason: `调用 ${call.id} 缺少结果：历史配对缺失（待恢复逻辑补记）` }
        }
      }

      // 按调用顺序配对（不是按结果事件顺序）——调用号是唯一的权威
      const blocks: UserContentBlock[] = calls.map((call) => {
        const result = byCallId.get(call.id)
        // 上面的校验保证存在；防御性兜底按腐败处理不如显式抛出
        if (!result) {throw new Error('unreachable: pairing validated')}
        return {
          type: 'tool_result' as const,
          tool_use_id: call.id,
          content: result.content,
          ...(result.isError ? { is_error: true } : {}),
        }
      })
      messages.push({ role: 'user', content: blocks })
    }
  }

  return {
    ok: true,
    input: {
      model: stepStart.model,
      messages,
      ...(stepStart.system !== undefined ? { system: stepStart.system } : {}),
      tools: stepStart.tools,
      options: stepStart.options,
    },
  }
}
