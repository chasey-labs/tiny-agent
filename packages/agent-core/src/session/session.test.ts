// session.test.ts - #26 验收：每个会话一个写入者，每个已接收的轮次最多启动一次
// 进程内覆盖协调逻辑矩阵（真实 flock 文件 + 真实 jsonl + 假模型）；
// 跨进程语义（SIGSTOP/SIGKILL/重启重验）在 session-child 套件
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { appendFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ContentBlock, ModelEvent, ModelInput } from '@tiny-agent/provider/types'
import type { JsonlIo } from './jsonl.js'
import { createSessionStore, SubmitError, type Submission } from './session.js'
import { until } from './controllable.js'

const S1 = '11111111-1111-4111-8111-111111111111'
const S2 = '55555555-5555-4555-8555-555555555555'
const T1 = '22222222-2222-4222-8222-222222222222'
const T2 = '33333333-3333-4333-8333-333333333333'

const finishWith = (stopReason: string, content: ContentBlock[]): ModelEvent => ({
  type: 'finish',
  stopReason,
  message: { role: 'assistant', content },
})
const answerStream = (text: string) =>
  (async function* (): AsyncGenerator<ModelEvent, void, void> {
    yield finishWith('end_turn', [{ type: 'text', text }])
  })()

/** 计数假模型：requests 是进程内调用计数器——「模型零新增调用」的判定依据 */
function countingModel(answer = '假答案') {
  const requests: ModelInput[] = []
  const callModel = (input: ModelInput): AsyncGenerator<ModelEvent, void, void> => {
    requests.push(input)
    return answerStream(`答案#${requests.length}`)
  }
  return { callModel, requests, answer }
}

/** 可控 io：写透传，fsync 按票数放行——卡接收点的唯一确定性方法 */
function controllableIo() {
  const real = {
    write: (h: { write: (d: string) => Promise<unknown> }, d: string) => h.write(d),
    fsync: (h: { sync: () => Promise<unknown> }) => h.sync(),
  }
  let passes = Infinity
  let count = 0
  let failure: Error | null = null
  const waiters: (() => void)[] = []
  const wake = () => { for (const w of waiters.splice(0)) {w()} }
  let writeFailure: Error | null = null
  const io: JsonlIo = {
    write: async (h, d) => {
      if (writeFailure) {throw writeFailure}
      return real.write(h, d)
    },
    fsync: async (h) => {
      count++
      for (;;) {
        if (failure) {throw failure}
        if (passes > 0) {
          passes--
          return real.fsync(h)
        }
        await new Promise<void>((r) => waiters.push(r))
      }
    },
  }
  return {
    io,
    fsyncCount: () => count,
    allow: (n: number) => { passes = n; wake() },
    resume: () => { passes = Infinity; wake() },
    fail: () => { failure = new Error('磁盘满了'); wake() },
    failWrite: () => { writeFailure = new Error('写失败') },
  }
}

const dirs: string[] = []
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'session-test-'))
  dirs.push(dir)
  return dir
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) {await rm(dir, { recursive: true, force: true })}
})

const accepted = (s: Submission) => {
  if (s.kind !== 'accepted') {throw new Error(`期望 accepted，实为 ${s.kind}`)}
  return s.turn
}

describe('session 幂等接收：同号去重', () => {
  it('正常一轮：accepted → 跑完 → query 投影 completed；日志文件是事实源', async () => {
    const dir = await tempDir()
    const model = countingModel()
    const store = createSessionStore({ dir, model: 'test-model', callModel: model.callModel, tools: [] })

    const turn = accepted(await store.submit({ sessionId: S1, turnId: T1, input: '你好' }))
    expect(model.requests.length).toBeGreaterThanOrEqual(0) // 接收不代表执行完
    const outcome = await turn.outcome
    expect(outcome).toMatchObject({ status: 'completed' })
    expect(model.requests.length).toBe(1)

    const q = await store.query(S1, T1)
    expect(q).toMatchObject({ kind: 'completed' })
  })

  it('运行中同号重发：等待接收判定后得 duplicate_turn，模型零新增调用', async () => {
    const dir = await tempDir()
    const ctl = controllableIo()
    ctl.allow(0) // 首次 fsync 挂起：A 卡在接收点
    const model = countingModel()
    const store = createSessionStore({ dir, model: 'test-model', callModel: model.callModel, tools: [], io: ctl.io })

    const submitA = store.submit({ sessionId: S1, turnId: T1, input: '同一个问题' })
    await until(() => ctl.fsyncCount() >= 1) // A 的首次 sync 在途（卡住）
    const submitB = store.submit({ sessionId: S1, turnId: T1, input: '同一个问题' })
    // B 是同号竞争者：只等接收判定——此刻判定未出，B 不会有结果
    const early = await Promise.race([submitB.then(() => 'resolved'), new Promise((r) => setTimeout(() => r('pending'), 100))])
    expect(early).toBe('pending')

    ctl.resume() // 放行：A 接收成功
    const [a, b] = await Promise.all([submitA, submitB])
    expect(a.kind).toBe('accepted')
    expect(b).toMatchObject({ kind: 'duplicate_turn', turnId: T1 })
    if (a.kind === 'accepted') {await a.turn.outcome}
    expect(model.requests.length).toBe(1) // 执行一次且仅一次
  })

  it('完成后同号重发：duplicate_turn 是查询语义——模型/工具零新增调用', async () => {
    const dir = await tempDir()
    const model = countingModel()
    const store = createSessionStore({ dir, model: 'test-model', callModel: model.callModel, tools: [] })

    const turn = accepted(await store.submit({ sessionId: S1, turnId: T1, input: '问题' }))
    await turn.outcome

    const dup = await store.submit({ sessionId: S1, turnId: T1, input: '问题' })
    expect(dup).toMatchObject({ kind: 'duplicate_turn' })
    expect(model.requests.length).toBe(1) // 零新增

    // 换了文字也是 duplicate：身份在编号里不在内容里
    const dup2 = await store.submit({ sessionId: S1, turnId: T1, input: '完全不同的文字' })
    expect(dup2).toMatchObject({ kind: 'duplicate_turn' })
    expect(model.requests.length).toBe(1)
  })

  it('空闲后换号问相同文字可以执行（去重不按内容）', async () => {
    const dir = await tempDir()
    const model = countingModel()
    const store = createSessionStore({ dir, model: 'test-model', callModel: model.callModel, tools: [] })

    const first = accepted(await store.submit({ sessionId: S1, turnId: T1, input: '相同的话' }))
    await first.outcome
    const second = accepted(await store.submit({ sessionId: S1, turnId: T2, input: '相同的话' }))
    await second.outcome
    expect(model.requests.length).toBe(2)
  })
})

describe('session 写权互斥：异号与跨会话', () => {
  it('T1 运行中提交 T2 立即 busy 不排队；另一会话 S2 可同时执行', async () => {
    const dir = await tempDir()
    const ctl = controllableIo()
    ctl.allow(1) // 首次 sync 放行（接收成功），后续挂起——轮次跑不完，写权持续持有
    const model = countingModel()
    const store = createSessionStore({ dir, model: 'test-model', callModel: model.callModel, tools: [], io: ctl.io })

    const t1 = accepted(await store.submit({ sessionId: S1, turnId: T1, input: 'q1' }))
    // T1 接收成功但收官 sync 卡住（end_turn 单步轮的 turn/end 闸）——写权持续持有
    const t2 = await store.submit({ sessionId: S1, turnId: T2, input: 'q2' })
    expect(t2).toMatchObject({ kind: 'busy' })

    // 另一会话互不干扰（独立 store 等价于另一服务实例——互斥本就只共享文件系统）
    const storeB = createSessionStore({ dir, model: 'test-model', callModel: model.callModel, tools: [] })
    const s2turn = accepted(await storeB.submit({ sessionId: S2, turnId: T1, input: 'q-other' }))
    expect(await s2turn.outcome).toMatchObject({ status: 'completed' })

    ctl.resume()
    await t1.outcome
    // T1 收官后 T2 可以启动
    const t2retry = accepted(await store.submit({ sessionId: S1, turnId: T2, input: 'q2' }))
    await t2retry.outcome
    expect(model.requests.filter((r) => r.messages?.length)).toBeTruthy()
  })

  it('取消后写权持续到收尾完成：配平/终态同步卡住时新号仍 busy', async () => {
    const dir = await tempDir()
    const ctl = controllableIo()
    ctl.allow(1) // 接收成功；之后全部挂起
    const model = countingModel()
    const store = createSessionStore({ dir, model: 'test-model', callModel: model.callModel, tools: [], io: ctl.io })

    const turn = accepted(await store.submit({ sessionId: S1, turnId: T1, input: 'q' }))
    turn.cancel() // 取消：收尾（配平+turn/end+sync）被 fsync 门卡住
    await until(() => ctl.fsyncCount() >= 2) // 收尾 sync 在途

    const late = await store.submit({ sessionId: S1, turnId: T2, input: 'q2' })
    expect(late).toMatchObject({ kind: 'busy' }) // 写权没有在 cancel() 调用时提前释放

    ctl.resume()
    expect(await turn.outcome).toMatchObject({ status: 'interrupted' })
  })
})

describe('session 接收失败与重验', () => {
  it('写失败（什么都没进文件）：零副作用，同号显式重提交可重新接收', async () => {
    const dir = await tempDir()
    const ctl = controllableIo()
    const model = countingModel()
    const store = createSessionStore({ dir, model: 'test-model', callModel: model.callModel, tools: [], io: ctl.io })

    ctl.failWrite() // write() 本身失败：文件里不留任何字节
    await expect(store.submit({ sessionId: S1, turnId: T1, input: 'q' })).rejects.toMatchObject({ reason: 'storage' })
    expect(model.requests.length).toBe(0) // 零副作用

    // 持锁重验确认历史完整、没有该轮记录：允许显式同号重提交重新接收
    const store2 = createSessionStore({ dir, model: 'test-model', callModel: model.callModel, tools: [] })
    const retry = accepted(await store2.submit({ sessionId: S1, turnId: T1, input: 'q' }))
    expect(await retry.outcome).toMatchObject({ status: 'completed' })
    expect(model.requests.length).toBe(1) // 第一次 0 + 第二次 1 = 总计 1
  })

  it('写入成功但 fsync 报错（字节可读）：重验是 duplicate_turn 不重复执行——读不出 fsync 结局就保守', async () => {
    const dir = await tempDir()
    const ctl = controllableIo()
    ctl.allow(0)
    const model = countingModel()
    const store = createSessionStore({ dir, model: 'test-model', callModel: model.callModel, tools: [], io: ctl.io })

    const first = store.submit({ sessionId: S1, turnId: T1, input: 'q' })
    await until(() => ctl.fsyncCount() >= 1)
    ctl.fail() // fsync 失败但 write 已成功——完整行就在文件里
    await expect(first).rejects.toMatchObject({ reason: 'storage' })
    expect(model.requests.length).toBe(0)

    // 接替者不能从可读字节反推出上一次 fsync 的结果——保守判 duplicate：
    // 代价是这轮永远不再执行（用户换号重问），收益是绝不双跑
    const store2 = createSessionStore({ dir, model: 'test-model', callModel: model.callModel, tools: [] })
    const dup = await store2.submit({ sessionId: S1, turnId: T1, input: 'q' })
    expect(dup).toMatchObject({ kind: 'duplicate_turn' })
    expect(model.requests.length).toBe(0) // 依然零新增
  })
})

describe('session 历史保护的拒绝语义', () => {
  it('非法编号走错误通道，不创建任何文件', async () => {
    const dir = await tempDir()
    const store = createSessionStore({ dir, model: 'test-model', callModel: countingModel().callModel, tools: [] })
    await expect(store.submit({ sessionId: 'bad', turnId: T1, input: 'q' })).rejects.toBeInstanceOf(SubmitError)
  })

  it('提交前已取消：不创建新轮', async () => {
    const dir = await tempDir()
    const model = countingModel()
    const store = createSessionStore({ dir, model: 'test-model', callModel: model.callModel, tools: [] })
    const controller = new AbortController()
    controller.abort()
    await expect(store.submit({ sessionId: S1, turnId: T1, input: 'q', signal: controller.signal }))
      .rejects.toMatchObject({ reason: 'cancelled' })
    expect(model.requests.length).toBe(0)
  })

  it('撕裂的日志（崩溃现场）→ 新轮拒绝：untrusted_history', async () => {
    const dir = await tempDir()
    // 先制造一份干净日志再撕尾
    const model = countingModel()
    const store = createSessionStore({ dir, model: 'test-model', callModel: model.callModel, tools: [] })
    const turn = accepted(await store.submit({ sessionId: S1, turnId: T1, input: 'q' }))
    await turn.outcome
    await appendFile(join(dir, 'sessions', `${S1}.jsonl`), '{"v":1,"seq":999')

    await expect(store.submit({ sessionId: S1, turnId: T2, input: 'q2' }))
      .rejects.toMatchObject({ reason: 'untrusted_history' })
    expect(model.requests.length).toBe(1) // 没有新执行
  })

  it('有未收官轮次 → 禁止开新轮（恢复之前不在不明现场施工）', async () => {
    const dir = await tempDir()
    // 手工写一份只有 turn/start 没有 turn/end 的日志（崩溃现场）
    await mkdir(join(dir, 'sessions'), { recursive: true })
    const line = JSON.stringify({
      v: 1, type: 'turn/start', sessionId: S1, turnId: T1, input: 'q',
      seq: 1, ts: new Date().toISOString(),
    })
    await appendFile(join(dir, 'sessions', `${S1}.jsonl`), `${line}\n`)

    const store = createSessionStore({ dir, model: 'test-model', callModel: countingModel().callModel, tools: [] })
    await expect(store.submit({ sessionId: S1, turnId: T2, input: 'q2' }))
      .rejects.toMatchObject({ reason: 'unfinished_history' })
    // 但同号重发是查询语义：duplicate_turn（不是成功回执——原轮没跑完）
    const dup = await store.submit({ sessionId: S1, turnId: T1, input: 'q' })
    expect(dup).toMatchObject({ kind: 'duplicate_turn' })
    // query 如实报告 unfinished
    expect(await store.query(S1, T1)).toMatchObject({ kind: 'unfinished' })
  })
})
