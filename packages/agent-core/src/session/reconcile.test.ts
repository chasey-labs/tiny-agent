// session/reconcile.test.ts - 补缺配对单元验收：四级配对、幂等、因果文案
import { describe, expect, it } from 'vitest'
import { createMemoryLog, type SessionLog } from './memory.js'
import { reconcileToolPairing } from './reconcile.js'

const S1 = '11111111-1111-4111-8111-111111111111'
const T1 = '22222222-2222-4222-8222-222222222222'
const base = { sessionId: S1, turnId: T1 }
const assistantMsg = (stepId: number, callIds: string[]) => ({
  type: 'assistant/message' as const,
  ...base,
  stepId,
  message: {
    role: 'assistant' as const,
    content: callIds.map((id) => ({ type: 'tool_use' as const, id, name: 'web_fetch', input: {} })),
  },
  stopReason: 'tool_use',
  durationMs: 1,
  firstTextMs: null,
})
const result = (stepId: number, callId: string) => ({
  type: 'tool/result' as const,
  ...base,
  stepId,
  callId,
  name: 'web_fetch',
  content: '真实结果',
  isError: false,
  durationMs: 1,
})

const resultsOf = (log: SessionLog) => log.events.filter((e) => e.type === 'tool/result')

describe('reconcileToolPairing 四级配对', () => {
  it('跨会话同轮同号：不借用其他会话的结果，也不补其他会话的声明', () => {
    const log = createMemoryLog()
    const sessionId = '55555555-5555-4555-8555-555555555555'
    log.append({ ...assistantMsg(1, ['C1', 'C2']), sessionId })
    log.append({ ...result(1, 'C1'), sessionId })
    log.append(assistantMsg(1, ['C1']))

    reconcileToolPairing(log, S1, T1, '进程中断')

    expect(resultsOf(log)).toMatchObject([
      { sessionId, callId: 'C1', content: '真实结果' },
      { sessionId: S1, callId: 'C1', state: 'not_started', isError: true },
    ])
  })

  it('跨步同号：步 1 的结果不替步 2 顶账；步 2 缺口按自己的 stepId 补 not_started', () => {
    const log = createMemoryLog()
    log.append(assistantMsg(1, ['C1']))
    log.append(result(1, 'C1')) // 步 1 完成
    log.append(assistantMsg(2, ['C1'])) // 步 2 同号声明，无任何执行记录

    reconcileToolPairing(log, S1, T1, '用户取消')

    const fills = resultsOf(log).filter((e) => e.type === 'tool/result' && e.stepId === 2)
    expect(fills.length).toBe(1)
    expect(fills[0]).toMatchObject({ state: 'not_started', isError: true, callId: 'C1' })
    // 步 1 不被重复补缺
    expect(resultsOf(log).filter((e) => e.type === 'tool/result' && e.stepId === 1).length).toBe(1)
  })

  it('跨步同号反向：步 1 缺口也不被步 2 的结果顶账', () => {
    const log = createMemoryLog()
    log.append(assistantMsg(1, ['C1'])) // 步 1 声明但无结果（异常现场）
    log.append(assistantMsg(2, ['C1']))
    log.append(result(2, 'C1')) // 步 2 有结果

    reconcileToolPairing(log, S1, T1, '进程中断')

    const step1Fill = resultsOf(log).find((e) => e.type === 'tool/result' && e.stepId === 1)
    expect(step1Fill).toMatchObject({ state: 'not_started', isError: true })
  })

  it('有 tool/start 无结果补 unknown；因果短语进入文案（写给未来的模型）', () => {
    const log = createMemoryLog()
    log.append(assistantMsg(1, ['C1']))
    log.append({ type: 'tool/start', ...base, stepId: 1, callId: 'C1', name: 'web_fetch', input: {} })

    reconcileToolPairing(log, S1, T1, '进程中断')

    const fills = resultsOf(log)
    expect(fills[0]).toMatchObject({ state: 'unknown', isError: true })
    if (fills[0].type === 'tool/result') {
      expect(fills[0].content).toContain('进程中断')
      expect(fills[0].content).toContain('结局不明')
    }
  })

  it('幂等：重入执行已补跳过，不产生第二条结果', () => {
    const log = createMemoryLog()
    log.append(assistantMsg(1, ['C1']))
    reconcileToolPairing(log, S1, T1, '用户取消')
    reconcileToolPairing(log, S1, T1, '用户取消')
    expect(resultsOf(log).length).toBe(1)
  })

  it('只认本轮：其他轮次的缺口不在本轮补缺范围', () => {
    const log = createMemoryLog()
    log.append(assistantMsg(1, ['C1']))
    const other = { ...assistantMsg(1, ['C9']), turnId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' }
    log.append(other)

    reconcileToolPairing(log, S1, T1, '用户取消')

    expect(resultsOf(log).length).toBe(1) // 只有本轮 C1 的补缺
    expect(resultsOf(log)[0]).toMatchObject({ callId: 'C1' })
  })
})
