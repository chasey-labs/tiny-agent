// session/session.child.ts - session 跨进程验收的子进程入口
// holder：带可控 io 的提交者——首次 fsync 卡住并 IPC 报到，等放行令；用于精确复现
//   「接收在飞」「收官在飞」窗口。全程上报模型调用次数（进程外计数器）
// probe：一次性普通提交——结果以 JSON 打印 stdout 供父进程判定
import { open } from 'node:fs/promises'
import type { ContentBlock, ModelEvent, ModelInput } from '@tiny-agent/provider/types'
import type { JsonlIo } from './jsonl.js'
import { publishCredential } from './confirmed.js'
import { createSessionStore } from './session.js'

const [mode, dir, sessionId, turnId, input] = process.argv.slice(2)

const answerStream = (text: string) =>
  (async function* (): AsyncGenerator<ModelEvent, void, void> {
    yield { type: 'finish', stopReason: 'end_turn', message: { role: 'assistant', content: [{ type: 'text', text }] as ContentBlock[] } }
  })()

function countingModel() {
  let calls = 0
  const callModel = (_input: ModelInput): AsyncGenerator<ModelEvent, void, void> => {
    void _input // 计数模型不关心内容：验收只数调用次数
    calls++
    return answerStream(`答案${calls}`)
  }
  return { callModel, calls: () => calls }
}

const send = (msg: Record<string, unknown>) => process.send?.(msg)

if (mode === 'holder') {
  // 可控 io：write 透传；fsync 首次卡住等放行令，之后全放行
  const model = countingModel()
  let firstFsync = true
  let released = false
  const releaseWaiters: (() => void)[] = []
  process.on('message', (msg) => {
    if ((msg as { cmd?: string }).cmd === 'release') {
      released = true
      for (const w of releaseWaiters.splice(0)) {w()}
    }
  })
  const io: JsonlIo = {
    open: (p) => open(p, 'a'),
    publishCredential: (c, d) => publishCredential(c, d),
    write: (h, d) => h.write(d),
    fsync: async (h) => {
      send({ phase: 'fsync-inflight' })
      if (firstFsync && !released) {
        firstFsync = false
        send({ phase: 'first-sync-held' })
        await new Promise<void>((r) => releaseWaiters.push(r))
      }
      return h.sync()
    },
  }
  const store = createSessionStore({ dir: dir ?? '', model: 'test-model', callModel: model.callModel, tools: [], io })
  try {
    const submission = await store.submit({ sessionId: sessionId ?? '', turnId: turnId ?? '', input: input ?? '' })
    send({ phase: 'submission', kind: submission.kind })
    if (submission.kind === 'accepted') {
      const outcome = await submission.turn.outcome
      send({ phase: 'outcome', status: outcome.status, modelCalls: model.calls() })
    }
  } catch (err) {
    send({ phase: 'submission-error', message: String(err), modelCalls: model.calls() })
  }
  // 挂住：生死由父进程决定（SIGSTOP/SIGKILL 语义验收）
  setInterval(() => {}, 1000)
} else if (mode === 'probe') {
  const model = countingModel()
  const store = createSessionStore({ dir: dir ?? '', model: 'test-model', callModel: model.callModel, tools: [] })
  try {
    const submission = await store.submit({ sessionId: sessionId ?? '', turnId: turnId ?? '', input: input ?? '' })
    let outcomeStatus: string | undefined
    if (submission.kind === 'accepted') {
      outcomeStatus = (await submission.turn.outcome).status
    }
    process.stdout.write(`${JSON.stringify({ kind: submission.kind, outcomeStatus, modelCalls: model.calls() })}\n`)
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ kind: 'error', message: String(err), modelCalls: model.calls() })}\n`)
  }
} else {
  throw new Error(`未知模式: ${mode}`)
}
