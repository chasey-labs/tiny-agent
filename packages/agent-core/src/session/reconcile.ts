// session/reconcile.ts - 工具配对补缺：每个声明过的 tool_use 都必须有结果
// 两种证据来源同一个逻辑：取消收官时 loop 补（执行者知道自己停在哪），
// 进程恢复时 recover 补（#27 从日志推断同一个事实）——
// 因为 #25 门控「tool/start 未落盘不执行」，日志推断与内存知识等价。
//
// 配对纪律：严格按 (会话, 轮次, 步骤, 调用号)——跨步骤复用同一 callId 时
// 步间绝不互相顶账（步 1 的结果不能替步 2 的缺口挡枪，否则缺口腐烂在日志里，
// 下一轮 buildContext 配对腐败，会话永久拒绝请求）。
//
// 幂等：重入执行时已补的结果命中配对被跳过——恢复半截再崩、连续恢复都安全
import type { SessionLog } from './memory.js'

/**
 * 补齐本轮所有缺结果的 tool_use。在 turn/end 之前调用——补缺是同一轮记录的一部分。
 * @param cause 本轮终结原因的短语（写给未来的模型：它下一轮会从日志重建这段历史，
 *              必须知道这不是成功结果，以及为什么）——「用户取消」「进程中断」「达到步数上限」
 */
export function reconcileToolPairing(log: SessionLog, sessionId: string, turnId: string, cause: string): void {
  const turnEvents = log.events.filter((e) => e.sessionId === sessionId && e.turnId === turnId)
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
    const hasResult = turnEvents.some(
      (e) => e.type === 'tool/result' && e.stepId === use.stepId && e.callId === use.callId,
    )
    if (hasResult) {continue}
    const hasStart = turnEvents.some(
      (e) => e.type === 'tool/start' && e.stepId === use.stepId && e.callId === use.callId,
    )
    log.append({
      type: 'tool/result',
      sessionId,
      turnId,
      stepId: use.stepId,
      callId: use.callId,
      name: use.name,
      content: hasStart
        ? `工具结局不明：执行途中本轮终结（${cause}），未自动重试。副作用可能已发生，重跑前必须先核对`
        : `工具未执行：本轮在它开始前终结（${cause}），未自动重试，没有任何副作用`,
      isError: true,
      durationMs: 0,
      state: hasStart ? 'unknown' : 'not_started',
    })
  }
}
