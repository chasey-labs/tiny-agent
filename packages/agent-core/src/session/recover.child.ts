// session/recover.child.ts - 恢复跨进程强杀验收的子进程入口（#27 验收③）
// tool-holder：带双闸门工具的提交者——工具在效果前/效果后各有一闸，IPC 报到。
//   父进程选择在哪个报到点 SIGKILL，精确复现崩溃时点：
//     时点 A（tool-reached 处杀）：tool/start 已落盘、效果未发生 → 计数 0
//     时点 B（tool-effect-done 处杀）：效果已发生、结果未落盘 → 计数 1
//   工具效果是进程外计数文件（追加一行）——进程死了证据还在
// recover-runner：跑一次 store.recover 打印 verdict；io 闸门版可在补缺 sync
//   在途时卡住（recover-sync-held）——父进程在此杀它复现「恢复一半再崩」
import { appendFileSync } from 'node:fs'
import { appendFile, open, type FileHandle } from 'node:fs/promises'
import type { ContentBlock, ModelEvent, ModelInput } from '@tiny-agent/provider/types'
import type { JsonlIo } from './jsonl.js'
import { publishCredential } from './confirmed.js'
import { createSessionStore } from './session.js'
import type { LoopTool } from '../agent/loop.js'

const [mode, dir, sessionId, turnId, counterFile] = process.argv.slice(2)

const send = (msg: Record<string, unknown>) => process.send?.(msg)

/** 双闸门：父进程用 {cmd:'release', gate:N} 逐个放行；不放行就永远阻塞——被杀就是崩在闸上 */
const gates: Record<number, { released: boolean; waiters: (() => void)[] }> = {
  1: { released: false, waiters: [] },
  2: { released: false, waiters: [] },
}
process.on('message', (msg) => {
  const m = msg as { cmd?: string; gate?: number }
  if (m.cmd === 'release' && typeof m.gate === 'number' && gates[m.gate]) {
    gates[m.gate].released = true
    for (const w of gates[m.gate].waiters.splice(0)) {w()}
  }
})
const waitGate = (gate: number): Promise<void> | null =>
  gates[gate].released ? null : new Promise<void>((r) => gates[gate].waiters.push(r))

/** 单工具轮模型：第一步发 tool_use，第二步（永远到不了的）收尾 */
function toolTurnModel() {
  let calls = 0
  const callModel = (_input: ModelInput): AsyncGenerator<ModelEvent, void, void> => {
    void _input
    calls++
    return (async function* (): AsyncGenerator<ModelEvent, void, void> {
      if (calls === 1) {
        yield {
          type: 'finish', stopReason: 'tool_use',
          message: { role: 'assistant', content: [{ type: 'tool_use', id: 'call1', name: 'effect-tool', input: {} }] as ContentBlock[] },
        }
      } else {
        // 第二次被调 = 工具结果批已 sync 落盘（loop 次序保证）、轮次未收官——
        // 时点 C 的精确杀生点。报到后阻塞：结局由父进程决定
        send({ phase: 'model-step-2' })
        await new Promise<void>(() => {})
        yield {
          type: 'finish', stopReason: 'end_turn',
          message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] as ContentBlock[] },
        }
      }
    })()
  }
  return { callModel, calls: () => calls }
}

if (mode === 'tool-holder') {
  const model = toolTurnModel()
  const tool: LoopTool = {
    name: 'effect-tool',
    schema: {},
    validate: () => null,
    execute: async () => {
      send({ phase: 'tool-reached' })
      await waitGate(1)
      await appendFile(counterFile ?? '', 'effect\n') // 进程外效果证据
      send({ phase: 'tool-effect-done' })
      await waitGate(2)
      return { content: 'tool-ok' }
    },
  }
  const store = createSessionStore({ dir: dir ?? '', model: 'test-model', callModel: model.callModel, tools: [tool] })
  try {
    const submission = await store.submit({ sessionId: sessionId ?? '', turnId: turnId ?? '', input: 'q' })
    send({ phase: 'submission', kind: submission.kind })
    if (submission.kind === 'accepted') {
      const outcome = await submission.turn.outcome
      send({ phase: 'outcome', status: outcome.status, modelCalls: model.calls() })
    }
  } catch (err) {
    send({ phase: 'submission-error', message: String(err), modelCalls: model.calls() })
  }
  setInterval(() => {}, 1000) // 生死由父进程决定
} else if (mode === 'dual-tool-holder') {
  // 单步双调用：C1 先执行完毕（结果已 sync），C2 的 tool/start 写入被 io 闸门拦停——
  // 父进程在此 SIGKILL = 「C1 结果保存后、C2 写入前」的精确崩溃时点。
  // 闸门按字节内容匹配：拦的是写本身，C2 连一个字节都没出去
  const model = (() => {
    let calls = 0
    const callModel = (_input: ModelInput): AsyncGenerator<ModelEvent, void, void> => {
      void _input
      calls++
      return (async function* (): AsyncGenerator<ModelEvent, void, void> {
        if (calls === 1) {
          yield {
            type: 'finish', stopReason: 'tool_use',
            message: {
              role: 'assistant',
              content: [
                { type: 'tool_use', id: 'c-one', name: 'effect-tool', input: {} },
                { type: 'tool_use', id: 'c-two', name: 'effect-tool', input: {} },
              ] as ContentBlock[],
            },
          }
        } else {
          yield {
            type: 'finish', stopReason: 'end_turn',
            message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] as ContentBlock[] },
          }
        }
      })()
    }
    return { callModel, calls: () => calls }
  })()
  const tool: LoopTool = {
    name: 'effect-tool',
    schema: {},
    validate: () => null,
    execute: async () => {
      await appendFile(counterFile ?? '', 'effect\n')
      return { content: 'tool-ok' }
    },
  }
  const io: JsonlIo = {
    open: (p) => open(p, 'a'),
    publishCredential: (c, d) => publishCredential(c, d),
    write: async (h, data) => {
      // C2 的 tool/start 写入：报到后永阻——放行语义不存在，只有被杀。
      // 必须按 "callId":"c-two" 匹配：assistant/message 与 C1 start 同批时
      // 字节里同时有 tool/start 字样和 c-two 的 id（误匹配会把闸门提前整整两步）
      if (data.includes('tool/start') && data.includes('"callId":"c-two"')) {
        send({ phase: 'c2-start-write-held' })
        await new Promise<never>(() => {})
      }
      return h.write(data)
    },
    fsync: (h) => h.sync(),
  }
  const store = createSessionStore({ dir: dir ?? '', model: 'test-model', callModel: model.callModel, tools: [tool], io })
  try {
    const submission = await store.submit({ sessionId: sessionId ?? '', turnId: turnId ?? '', input: 'q' })
    send({ phase: 'submission', kind: submission.kind })
    if (submission.kind === 'accepted') {
      const outcome = await submission.turn.outcome
      send({ phase: 'outcome', status: outcome.status, modelCalls: model.calls() })
    }
  } catch (err) {
    send({ phase: 'submission-error', message: String(err), modelCalls: model.calls() })
  }
  setInterval(() => {}, 1000)
} else if (mode === 'recover-runner' || mode === 'recover-holder') {
  // 开卷同样会同步，只有实际追加补缺记录后的日志同步才是强杀停点。
  let writtenLog: FileHandle | undefined
  const io: JsonlIo | undefined = mode === 'recover-holder'
    ? {
        open: (p) => open(p, 'a'),
        publishCredential,
        write: async (h, bytes) => {
          const written = await h.write(bytes)
          if (written.bytesWritten > 0) {writtenLog = h}
          return written
        },
        fsync: async (h) => {
          if (h === writtenLog) {
            send({ phase: 'recover-sync-held' })
            await new Promise<never>(() => {})
          }
          return h.sync()
        },
      }
    : undefined
  const unexpectedCall = (): never => {
    appendFileSync(counterFile, 'unexpected execution during recovery\n')
    throw new Error('恢复不能执行模型或工具')
  }
  const store = createSessionStore({
    dir, model: 'test-model', io,
    callModel: unexpectedCall,
    tools: [{ name: 'effect-tool', schema: {}, validate: () => null, execute: unexpectedCall }],
  })
  try {
    const verdict = await store.recover(sessionId ?? '')
    process.stdout.write(`${JSON.stringify(verdict)}\n`)
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ kind: 'error', message: String(err) })}\n`)
  }
  if (mode === 'recover-holder') {setInterval(() => {}, 1000)}
} else {
  throw new Error(`未知模式: ${mode}`)
}
