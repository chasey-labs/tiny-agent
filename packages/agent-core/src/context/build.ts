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
//   · 失败或中断轮只保留配对的工具交互及其原问题。完整的助手消息不一定是已提交的回答。
//   · 每条事实恰好一次：问题、调用、结果、答案各一份——不复制、不摘要
//     重复（压缩是将来独立立项的事，组装器不代劳）
//   · UI 投影的修饰（卡片形态、摘要）永不进模型输入——模型只看事实
//
// ── 组装器不当修复工 ───────────────────────────────────────────────
// 配对腐败（调用缺结果、结果对不上调用）→ 阻止请求，报错给 loop。
// 不补记录、不猜测、不绕路——修复是恢复逻辑（B6）的职责，
// 组装器替它补洞只会让腐败永远隐形。
import type { AssistantMessage, Message, ModelInput, UserContentBlock } from '@tiny-agent/provider/types'
import type { SessionEvent } from '../session/events.js'

type StepStart = Extract<SessionEvent, { type: 'step/start' }>

export type BuildResult = { ok: true; input: ModelInput } | { ok: false; reason: string }

type ToolResultEvent = Extract<SessionEvent, { type: 'tool/result' }>

type StepChunk = { message: AssistantMessage; results: Map<string, ToolResultEvent> }

type TurnChunk = {
  input: string
  turnId: string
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
  // 先按快照截取，再判断每轮的终态；后来的收官不能改变先前的模型输入。
  const turns: TurnChunk[] = []
  let current: TurnChunk | undefined
  for (const event of events) {
    if (event.seq > stepStart.historyCutoffSeq || event.sessionId !== stepStart.sessionId) {continue}
    if (event.type === 'turn/start') {
      if (current) {return { ok: false, reason: '轮次重叠，无法还原模型输入' }}
      current = { turnId: event.turnId, input: event.input, steps: new Map() }
      turns.push(current)
    } else if (!current || current.turnId !== event.turnId) {
      return { ok: false, reason: `第 ${event.seq} 条记录不属于当前轮次` }
    } else if (event.type === 'turn/end') {
      current.endStatus = event.status
      current = undefined
    } else if (event.type === 'assistant/message') {
      if (current.steps.has(event.stepId)) {return { ok: false, reason: `第 ${event.stepId} 步有重复助手消息` }}
      current.steps.set(event.stepId, { message: event.message, results: new Map() })
    } else if (event.type === 'tool/result') {
      const step = current.steps.get(event.stepId)
      if (!step) {return { ok: false, reason: `第 ${event.stepId} 步有工具结果但无助手消息` }}
      if (step.results.has(event.callId)) {return { ok: false, reason: `调用 ${event.callId} 有重复结果` }}
      step.results.set(event.callId, event)
    }
  }

  const messages: Message[] = []
  for (const turn of turns) {
    const retained: Message[] = []
    for (const [stepId, step] of turn.steps) {
      const blocks: UserContentBlock[] = []
      // 结果只在本步有效，按声明顺序取走一次。剩余或重复消费都表示配对冲突。
      for (const call of step.message.content) {
        if (call.type !== 'tool_use') {continue}
        const result = step.results.get(call.id)
        if (!result || result.name !== call.name) {
          return { ok: false, reason: `调用 ${call.id} 缺少匹配的结果` }
        }
        step.results.delete(call.id)
        blocks.push({
          type: 'tool_result',
          tool_use_id: call.id,
          content: result.content,
          ...(result.isError ? { is_error: true } : {}),
        })
      }
      if (step.results.size) {return { ok: false, reason: `第 ${stepId} 步存在无声明的工具结果` }}
      if (blocks.length) {
        retained.push(step.message, { role: 'user', content: blocks })
      } else if (turn.endStatus === 'completed') {
        retained.push(step.message)
      }
    }
    if (!turn.endStatus || retained.length) {
      messages.push({ role: 'user', content: turn.input }, ...retained)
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
