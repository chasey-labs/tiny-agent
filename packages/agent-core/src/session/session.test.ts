// session.test.ts - #26 验收：每个会话一个写入者，每个已接收的轮次最多启动一次
// 进程内覆盖协调逻辑矩阵（真实 flock 文件 + 真实 jsonl + 假模型）；
// 跨进程语义（SIGSTOP/SIGKILL/重启重验）在 session-child 套件
import { createHash } from 'node:crypto'
import fs, { appendFile, mkdir, mkdtemp, open as realOpen, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ContentBlock, ModelEvent, ModelInput } from '@tiny-agent/provider/types'
import type { JsonlIo } from './jsonl.js'
import { credentialPath, publishCredential, readCredential } from './confirmed.js'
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
    write: (h: { write: (d: Buffer) => Promise<{ bytesWritten: number }> }, d: Buffer) => h.write(d),
    fsync: (h: { sync: () => Promise<unknown> }) => h.sync(),
  }
  let passes = Infinity
  let count = 0
  let failure: Error | null = null
  const waiters: (() => void)[] = []
  const wake = () => { for (const w of waiters.splice(0)) {w()} }
  let writeFailure: Error | null = null
  let openHeld = false
  const openWaiters: (() => void)[] = []
  let publishFailure: Error | null = null
  const io: JsonlIo = {
    open: async (p) => {
      if (openHeld) {
        await new Promise<void>((r) => openWaiters.push(r))
      }
      return realOpen(p, 'a')
    },
    publishCredential: (c, d) => {
      if (publishFailure) {throw publishFailure}
      return publishCredential(c, d)
    },
    write: (h, d) => {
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
    holdOpen: () => { openHeld = true },
    resumeOpen: () => { openHeld = false; for (const w of openWaiters.splice(0)) {w()} },
    failPublish: () => { publishFailure = new Error('凭据发布失败') },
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

describe('session 取消窗口（review-gate V4/V5 回归）', () => {
  it('开窗期取消（写锁已取、createJsonlLog 未返回）→ cancelled，不创建新轮不留接收事实', async () => {
    const dir = await tempDir()
    const ctl = controllableIo()
    ctl.holdOpen() // open 挂起：submit 卡在 createJsonlLog 开窗期
    const model = countingModel()
    const store = createSessionStore({ dir, model: 'test-model', callModel: model.callModel, tools: [], io: ctl.io })
    const controller = new AbortController()

    const pending = store.submit({ sessionId: S1, turnId: T1, input: 'q', signal: controller.signal })
    await until(() => true, 10) // 让 submit 推进到 open 挂起点（macrotask 冲洗）
    controller.abort() // 取消落在开窗期
    ctl.resumeOpen()

    // 启动前取消不创建新轮：走 cancelled 错误通道，不是 accepted+interrupted
    await expect(pending).rejects.toMatchObject({ reason: 'cancelled' })
    expect(model.requests.length).toBe(0)
    // 不留接收事实：日志不存在或为空——同号重提交可以干净重验
    const q = await store.query(S1, T1)
    expect(q).toMatchObject({ kind: 'unknown' })
    const retry = accepted(await store.submit({ sessionId: S1, turnId: T1, input: 'q' }))
    await retry.outcome
    expect(model.requests.length).toBe(1) // 重验只执行一次
  })

  it('同号等待中取消：锁释放竞态不把已取消提交判成 duplicate_turn', async () => {
    const dir = await tempDir()
    const ctl = controllableIo()
    ctl.allow(0) // A 卡在接收点
    const model = countingModel()
    const store = createSessionStore({ dir, model: 'test-model', callModel: model.callModel, tools: [], io: ctl.io })

    const submitA = store.submit({ sessionId: S1, turnId: T1, input: 'q' })
    await until(() => ctl.fsyncCount() >= 1) // A 首次 sync 在途
    const controller = new AbortController()
    const submitB = store.submit({ sessionId: S1, turnId: T1, input: 'q', signal: controller.signal })
    await until(() => true, 30) // B 进入短锁轮询等待
    controller.abort() // B 在等待中被取消——取消只影响等待者自己
    ctl.resume() // 随后 A 接收成功、短锁释放——恰是 V5 的竞态窗口

    await expect(submitB).rejects.toMatchObject({ reason: 'cancelled' })
    const a = await submitA
    expect(a.kind).toBe('accepted') // 持有者不受等待者取消影响
    if (a.kind === 'accepted') {await a.turn.outcome}
    expect(model.requests.length).toBe(1)
  })
})

describe('session options 契约（review-gate V9 回归）', () => {
  it('保留键（model/messages/system/tools）拒绝：权威在 store 绑定与 input', async () => {
    const dir = await tempDir()
    const model = countingModel()
    const store = createSessionStore({ dir, model: 'test-model', callModel: model.callModel, tools: [] })
    for (const key of ['model', 'messages', 'system', 'tools']) {
      await expect(store.submit({ sessionId: S1, turnId: T1, input: 'q', options: { [key]: 'x' } }))
        .rejects.toMatchObject({ reason: 'invalid' })
    }
    expect(model.requests.length).toBe(0)
  })

  it('非保留键（max_tokens 等）透传入请求，不影响接收', async () => {
    const dir = await tempDir()
    const model = countingModel()
    const store = createSessionStore({ dir, model: 'test-model', callModel: model.callModel, tools: [] })
    const turn = accepted(await store.submit({ sessionId: S1, turnId: T1, input: 'q', options: { max_tokens: 100 } }))
    await turn.outcome
    expect(model.requests.length).toBe(1)
    expect((model.requests[0] as { options?: Record<string, unknown> }).options?.max_tokens).toBe(100)
    expect((model.requests[0] as { model?: string }).model).toBe('test-model') // 绑定不被覆盖
  })
})

describe('session 语义损坏历史（review-gate V3 回归）', () => {
  it('事件类型一字节损坏 → 新轮拒绝 untrusted_history，同号也不二次执行', async () => {
    const dir = await tempDir()
    const model = countingModel()
    const store = createSessionStore({ dir, model: 'test-model', callModel: model.callModel, tools: [] })
    const turn = accepted(await store.submit({ sessionId: S1, turnId: T1, input: 'q' }))
    await turn.outcome
    // 「turn/stort」：JSON 合法、v 正确、seq 连续——但 type 不在闭集
    const file = join(dir, 'sessions', `${S1}.jsonl`)
    const content = await readFile(file, 'utf8')
    await writeFile(file, content.replace('turn/start', 'turn/stort'))

    await expect(store.submit({ sessionId: S1, turnId: T2, input: 'q2' }))
      .rejects.toMatchObject({ reason: 'untrusted_history' })
    // 同号也不是 duplicate_turn 之外的执行——拒绝而绝非重跑
    await expect(store.submit({ sessionId: S1, turnId: T1, input: 'q' }))
      .rejects.toMatchObject({ reason: 'untrusted_history' })
    expect(model.requests.length).toBe(1) // 零新增调用：去重被击穿的双跑没有发生
  })
})

describe('session 短写故障矩阵（review-gate V7 加码）', () => {
  /** 内容门控的卡死短写：命中关键字的批次写 40 字节后零进展 */
  const stuckShortWriteIo = (keyword: string) => {
    const io: JsonlIo = {
      open: (p) => realOpen(p, 'a'),
    publishCredential: (c, d) => publishCredential(c, d),
      write: async (h, d) => {
        if (d.toString('utf8').includes(keyword)) {
          const part = d.subarray(0, 40)
          await h.write(part)
          return { bytesWritten: 0 } // 写完 40 字节后永远无法继续
        }
        return h.write(d)
      },
      fsync: (h) => h.sync(),
    }
    return io
  }

  it('首批（turn/start 批次）短写卡死 → 接收失败：模型零调用、零副作用、同号可重验', async () => {
    const dir = await tempDir()
    const model = countingModel()
    const store = createSessionStore({ dir, model: 'test-model', callModel: model.callModel, tools: [], io: stuckShortWriteIo('turn/start') })

    await expect(store.submit({ sessionId: S1, turnId: T1, input: 'q' })).rejects.toMatchObject({ reason: 'storage' })
    expect(model.requests.length).toBe(0) // 首刷失败 ⟺ 零副作用，40 字节残片不是接收事实

    // 残片在盘上——重验不是干净的重新接收而是 untrusted 拒绝（崩溃现场归 #27）。
    // 关键承诺只有一条：模型没有被执行第二次的机会
    await expect(store.submit({ sessionId: S1, turnId: T1, input: 'q' })).rejects.toMatchObject({ reason: 'untrusted_history' })
    expect(model.requests.length).toBe(0)
  })

  it('终批（turn/end 批次）短写卡死 → outcome 报 storage_error 而非 completed', async () => {
    const dir = await tempDir()
    const model = countingModel()
    const store = createSessionStore({ dir, model: 'test-model', callModel: model.callModel, tools: [], io: stuckShortWriteIo('"type":"turn/end"') })

    const turn = accepted(await store.submit({ sessionId: S1, turnId: T1, input: 'q' }))
    const outcome = await turn.outcome
    // turn/end 写不完整 → durableSeq 不含终态 → 诚实报 storage_error，
    // 绝不拿没落盘的答案说 completed（评审实测的原缺陷形态）
    expect(outcome.status).toBe('storage_error')
  })
})

describe('session 持久化凭据（#27 验收②：confirmed vs observed）', () => {
  it.each(['等长改写', '只剩凭据', '坏 JSON', '其他会话', '边界越界', '边界在行中', '序号非整数'])(
    '凭据冲突（%s）：查询、恢复和新旧轮提交都不采信，文件原样保留',
    async (mode) => {
      const dir = await tempDir()
      const model = countingModel()
      const store = createSessionStore({ dir, model: 'm', callModel: model.callModel, tools: [] })
      const first = accepted(await store.submit({ sessionId: S1, turnId: T1, input: 'old' }))
      expect(await first.outcome).toMatchObject({ status: 'completed' })
      const file = join(dir, 'sessions', `${S1}.jsonl`)
      const receipt = credentialPath(dir, S1)
      const proof = await readCredential(dir, S1)
      if (!proof) {throw new Error('首轮没有发布凭据')}
      const bytes = await readFile(file)
      const changed = Buffer.from(bytes.toString().replace('"old"', '"new"'))
      switch (mode) {
        case '等长改写':
          expect(changed).not.toEqual(bytes)
          expect(changed.length).toBe(bytes.length)
          await writeFile(file, changed)
          break
        case '只剩凭据':
          await rename(file, `${file}.saved`)
          break
        case '坏 JSON':
          await writeFile(receipt, '{"v":')
          break
        case '其他会话':
          await publishCredential({ ...proof, sessionId: S2 }, dir)
          await rename(credentialPath(dir, S2), receipt)
          break
        case '边界越界':
          await publishCredential({ ...proof, byteBoundary: bytes.length + 1 }, dir)
          break
        case '边界在行中': {
          const prefix = bytes.subarray(0, -2)
          const prefixSha256 = createHash('sha256').update(prefix).digest('hex')
          await publishCredential({ ...proof, byteBoundary: prefix.length, prefixSha256 }, dir)
          break
        }
        case '序号非整数':
          await publishCredential({ ...proof, terminalSeq: 1.5 }, dir)
          break
      }
      const evidence = await readFile(receipt)
      expect(await store.query(S1, T1)).toMatchObject({ kind: 'untrusted' })
      expect(await store.recover(S1)).toMatchObject({ kind: 'read_only' })
      for (const turnId of [T2, T1]) {
        await expect(store.submit({ sessionId: S1, turnId, input: 'more' }))
          .rejects.toMatchObject({ reason: 'untrusted_history' })
        expect(await store.query(S1, turnId)).toMatchObject({ kind: 'untrusted' })
      }
      expect(model.requests).toHaveLength(1)
      if (mode === '只剩凭据') {
        await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' })
      } else {
        expect(await readFile(file)).toEqual(mode === '等长改写' ? changed : bytes)
      }
      expect(await readFile(receipt)).toEqual(evidence)
    }
  )

  it('凭据读取失败不等于缺失：提交和恢复报存储错误，原件和尾片不动', async () => {
    const dir = await tempDir()
    const model = countingModel()
    const store = createSessionStore({ dir, model: 'm', callModel: model.callModel, tools: [] })
    const first = accepted(await store.submit({ sessionId: S1, turnId: T1, input: 'q' }))
    await first.outcome
    const receipt = credentialPath(dir, S1)
    const file = join(dir, 'sessions', `${S1}.jsonl`)
    await rename(receipt, `${receipt}.saved`)
    await mkdir(receipt) // readFile 抛 EISDIR，不依赖当前用户的权限
    expect(await store.query(S1, T1)).toMatchObject({ kind: 'completed', confirmed: false })
    await expect(store.submit({ sessionId: S1, turnId: T2, input: 'new' })).rejects.toMatchObject({
      reason: 'storage', cause: { phase: 'open', cause: { code: 'EISDIR' } },
    })
    await appendFile(file, '{"v":')
    const original = await readFile(file)
    await expect(store.recover(S1)).rejects.toMatchObject({ phase: 'open', cause: { code: 'EISDIR' } })
    expect(await readFile(file)).toEqual(original)
    expect(model.requests).toHaveLength(1)
  })

  it('正常完成：凭据发布，query 报 confirmed=true；凭据文件可独立验证', async () => {
    const dir = await tempDir()
    const model = countingModel()
    const store = createSessionStore({ dir, model: 'test-model', callModel: model.callModel, tools: [] })
    const turn = accepted(await store.submit({ sessionId: S1, turnId: T1, input: 'q' }))
    await turn.outcome

    const q = await store.query(S1, T1)
    expect(q).toMatchObject({ kind: 'completed', confirmed: true })
    // 凭据文件真实存在且形状合法
    const cred = await readCredential(dir, S1)
    expect(cred).not.toBeNull()
    expect(cred?.sessionId).toBe(S1)
  })

  it('失败轮同样能确认保存，但下一轮模型输入不保留孤立问题或部分回答', async () => {
    const dir = await tempDir()
    const failed = createSessionStore({
      dir, model: 'm', tools: [],
      callModel: async function* () {
        yield finishWith('max_tokens', [{ type: 'text', text: '部分回答' }])
      },
    })
    const first = accepted(await failed.submit({ sessionId: S1, turnId: T1, input: '旧问题' }))
    expect((await first.outcome).status).toBe('failed')
    const model = countingModel()
    const next = createSessionStore({ dir, model: 'm', callModel: model.callModel, tools: [] })
    expect(await next.query(S1, T1)).toMatchObject({ kind: 'failed', errorKind: 'invalid', confirmed: true })
    const second = accepted(await next.submit({ sessionId: S1, turnId: T2, input: '新问题' }))
    expect((await second.outcome).status).toBe('completed')
    expect(model.requests.map((request) => request.messages)).toEqual([[{ role: 'user', content: '新问题' }]])
  })

  it('终同步暂停时并发查询：读到 completed 但 confirmed=false（observed 非确认）', async () => {
    const dir = await tempDir()
    const ctl = controllableIo()
    const model = countingModel()
    const store = createSessionStore({ dir, model: 'test-model', callModel: model.callModel, tools: [], io: ctl.io })

    // 确定性时序：提交前放行 1 次——接收闸消耗后终局闸必然挂起，
    // 不依赖「测试续跑比泵快」的微任务排序侥幸
    ctl.allow(1)
    const turn = accepted(await store.submit({ sessionId: S1, turnId: T1, input: 'q' }))
    await until(() => ctl.fsyncCount() >= 2) // 终批 sync 在途卡住（无工具轮次共 2 闸：接收闸+终局闸）
    // 更稳的判据：等到最后一次 fsync 调用出现（终批）。此处直接查询——
    // 写者还没确认，读者读到字节也不能算 confirmed
    const q = await store.query(S1, T1)
    if (q.kind === 'completed') {
      expect(q.confirmed).toBe(false) // observed：读到了但没有持久性证据
    } else {
      // 终批还没落进可读区也是合法时序——那必须是 unfinished 而非 confirmed completed
      expect(q.kind).toBe('unfinished')
    }
    ctl.resume()
    await turn.outcome
    // 完成后：凭据就位，confirmed 升级
    expect(await store.query(S1, T1)).toMatchObject({ kind: 'completed', confirmed: true })
  })

  it('凭据发布失败：outcome 报 storage_error 而非 completed（发布失败不发 done），终态字节不回滚', async () => {
    const dir = await tempDir()
    const ctl = controllableIo()
    ctl.failPublish()
    const model = countingModel()
    const store = createSessionStore({ dir, model: 'test-model', callModel: model.callModel, tools: [], io: ctl.io })

    const turn = accepted(await store.submit({ sessionId: S1, turnId: T1, input: 'q' }))
    const outcome = await turn.outcome
    // 发布失败=sync 失败：不能拿没有证据的终态报 completed
    expect(outcome.status).toBe('storage_error')
    expect(outcome).toMatchObject({
      durableSeq: 4, // 日志已同步，但还不能对外确认
      cause: { phase: 'publish', cause: { message: '凭据发布失败' } },
    })
    for await (const event of turn.events) {expect(event.type).not.toBe('done')}
    // 字节不回滚：turn/end 仍在日志里（诚实性——写了就是写了），但查询只报 observed
    const q = await store.query(S1, T1)
    expect(q).toMatchObject({ kind: 'completed', confirmed: false })
  })

  it('旧终态缺凭据：补发失败不能报 ready，也不能先执行新轮；重试后只补凭据', async () => {
    const dir = await tempDir()
    const model = countingModel()
    const deps = { dir, model: 'm', callModel: model.callModel, tools: [] }
    const ctl = controllableIo()
    const store = createSessionStore({ ...deps, io: ctl.io })
    ctl.failPublish()
    const first = accepted(await store.submit({ sessionId: S1, turnId: T1, input: '中文' }))
    expect((await first.outcome).status).toBe('storage_error')
    const file = join(dir, 'sessions', `${S1}.jsonl`)
    const original = await readFile(file)
    await expect(store.recover(S1)).rejects.toMatchObject({ phase: 'publish', durableSeq: 4 })
    await expect(store.submit({ sessionId: S1, turnId: T2, input: 'new' })).rejects.toMatchObject({
      reason: 'storage', durableSeq: 4, cause: { phase: 'publish' },
    })
    expect(model.requests).toHaveLength(1)
    expect(await readCredential(dir, S1)).toBeNull()
    expect(await store.query(S1, T1)).toMatchObject({ kind: 'completed', confirmed: false })

    expect((await createSessionStore(deps).recover(S1)).kind).toBe('ready')
    expect(await readCredential(dir, S1)).toMatchObject({
      terminalSeq: 4,
      byteBoundary: original.length,
      prefixSha256: createHash('sha256').update(original).digest('hex'),
    })
    // 凭据已是最新：再次恢复不需要发布，即使发布通道仍然故障。
    expect((await store.recover(S1)).kind).toBe('ready')
    expect(await store.query(S1, T1)).toMatchObject({ kind: 'completed', confirmed: true })
    expect(await readFile(file)).toEqual(original)
  })

  it('发布落后时显式提交新轮，旧终态必须在新一轮调用模型前得到确认', async () => {
    const dir = await tempDir()
    const ctl = controllableIo()
    ctl.failPublish()
    const deps = { dir, model: 'm', callModel: countingModel().callModel, tools: [] }
    const first = accepted(await createSessionStore({ ...deps, io: ctl.io })
      .submit({ sessionId: S1, turnId: T1, input: 'old' }))
    expect((await first.outcome).status).toBe('storage_error')
    const reader = createSessionStore(deps)
    let prior
    const next = createSessionStore({
      ...deps,
      callModel: async function* () {
        prior = await reader.query(S1, T1)
        yield* answerStream('new')
      },
    })
    const turn = accepted(await next.submit({ sessionId: S1, turnId: T2, input: 'new' }))
    expect((await turn.outcome).status).toBe('completed')
    expect(prior).toMatchObject({ kind: 'completed', confirmed: true })
  })

  it('T2 启动不使 T1 降级：新轮在飞时 T1 仍 confirmed；T2 完成后双双 confirmed', async () => {
    const dir = await tempDir()
    const ctl = controllableIo()
    const model = countingModel()
    const store = createSessionStore({ dir, model: 'test-model', callModel: model.callModel, tools: [], io: ctl.io })

    const t1 = accepted(await store.submit({ sessionId: S1, turnId: T1, input: 'q1' }))
    await t1.outcome
    expect(await store.query(S1, T1)).toMatchObject({ kind: 'completed', confirmed: true })

    // T2 在飞（卡接收 sync）：凭据仍停在 T1——T1 不降级。
    // 票数账本（fsync-on-open 后）：T1 空卷无开闸、接收闸 1、终局闸 2；
    // T2 非空卷开卷确权 3、接收闸 4——放行 1 票让开卷确权通过，接收闸必然挂起
    ctl.allow(1)
    const t2pending = store.submit({ sessionId: S1, turnId: T2, input: 'q2' })
    await until(() => ctl.fsyncCount() >= 4) // 开卷确权已消耗，接收闸在途卡住
    expect(await store.query(S1, T1)).toMatchObject({ kind: 'completed', confirmed: true })

    ctl.resume()
    const t2 = accepted(await t2pending)
    await t2.outcome
    // T2 完成：凭据前移覆盖两者
    expect(await store.query(S1, T1)).toMatchObject({ kind: 'completed', confirmed: true })
    expect(await store.query(S1, T2)).toMatchObject({ kind: 'completed', confirmed: true })
  })

  it('查询不占锁不挡新提交：轮次在飞时查询自如，后续提交不受影响', async () => {
    const dir = await tempDir()
    const ctl = controllableIo()
    const model = countingModel()
    const store = createSessionStore({ dir, model: 'test-model', callModel: model.callModel, tools: [], io: ctl.io })

    ctl.allow(1) // 首刷放行，之后挂起——轮次在飞
    const turn = accepted(await store.submit({ sessionId: S1, turnId: T1, input: 'q' }))
    // 飞行中查询：unfinished 如实——且查询本身不持锁，不干扰写者
    const q = await store.query(S1, T1)
    // 在飞查询：write 先于 fsync——终态字节可能已可读（completed 但必为 unconfirmed），
    // 也可能还没落笔（unfinished）。两种都合法；关键承诺是查询返回了且不持锁
    if (q.kind === 'completed') {
      expect(q.confirmed).toBe(false)
    } else {
      expect(q.kind).toBe('unfinished')
    }
    ctl.resume()
    await turn.outcome
    const t2 = accepted(await store.submit({ sessionId: S1, turnId: T2, input: 'q2' }))
    await t2.outcome
    expect(model.requests.length).toBe(2)
  })
})

describe('session V9b 错误通道', () => {
  it.each(['stat', 'open', 'fsync'] as const)('第二轮开卷 %s 失败：保留凭据位置、原始原因和两个文件', async (fault) => {
    const dir = await tempDir()
    const model = countingModel()
    const deps = { dir, model: 'm', callModel: model.callModel, tools: [] }
    const first = accepted(await createSessionStore(deps).submit({ sessionId: S1, turnId: T1, input: 'q' }))
    expect((await first.outcome).status).toBe('completed')
    const file = join(dir, 'sessions', `${S1}.jsonl`)
    const original = await readFile(file)
    const proof = await readFile(credentialPath(dir, S1))
    const error = Object.assign(new Error('read failed'), { code: 'EIO' })
    const fail = async (): Promise<never> => {throw error}
    const { io } = controllableIo()
    const stat = fault === 'stat' ? vi.spyOn(fs, 'stat').mockRejectedValueOnce(error) : undefined
    if (stat) {syncBuiltinESMExports()} else if (fault !== 'stat') {io[fault] = fail}
    try {
      const store = createSessionStore({ ...deps, io })
      await expect(store.submit({ sessionId: S1, turnId: T2, input: 'new' })).rejects.toMatchObject({
        name: 'SubmitError', reason: 'storage', durableSeq: 4,
        cause: { name: 'StorageError', phase: 'open', cause: error },
      })
    } finally {
      stat?.mockRestore()
      if (stat) {syncBuiltinESMExports()}
    }
    expect(model.requests).toHaveLength(1)
    expect(await readFile(file)).toEqual(original)
    expect(await readFile(credentialPath(dir, S1))).toEqual(proof)
    expect((await createSessionStore(deps).recover(S1)).kind).toBe('ready')
  })

  it('锁目录创建失败：报告存储故障，不虚报确认位置', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, 'sessions'), 'not a directory')
    const store = createSessionStore({ dir, model: 'm', callModel: countingModel().callModel, tools: [] })
    const failure = await store.submit({ sessionId: S1, turnId: T1, input: 'q' }).catch((err: unknown) => err)
    if (!(failure instanceof SubmitError)) {throw new Error('应通过提交错误通道返回', { cause: failure })}
    expect(failure.reason).toBe('storage')
    expect(failure.durableSeq).toBeUndefined()
    expect(failure.cause).toMatchObject({ phase: 'open', cause: { code: 'ENOTDIR' } })
    await expect(store.recover(S1)).rejects.toMatchObject({
      name: 'StorageError', phase: 'open', cause: { code: 'ENOTDIR' },
    })
  })

  it('运行结束关闭失败：保留已确认终态并归还写锁，宿主仍能看到关闭错误', async () => {
    const dir = await tempDir()
    const { io } = controllableIo()
    const error = new Error('close failed')
    io.open = async (file) => {
      const handle = await realOpen(file, 'a')
      const close = handle.close.bind(handle)
      handle.close = async () => {await close(); throw error}
      return handle
    }
    const deps = { dir, model: 'm', callModel: countingModel().callModel, tools: [] }
    const store = createSessionStore({ ...deps, io })
    const turn = accepted(await store.submit({ sessionId: S1, turnId: T1, input: 'q' }))
    expect(await turn.outcome).toMatchObject({
      status: 'storage_error', durableSeq: 4, cause: { phase: 'close', cause: error },
    })
    expect(await store.query(S1, T1)).toMatchObject({ kind: 'completed', confirmed: true })
    expect((await createSessionStore(deps).recover(S1)).kind).toBe('ready')
  })

  it('不可序列化 options 是 invalid 不是 storage：参数错误不进存储通道', async () => {
    const dir = await tempDir()
    const store = createSessionStore({ dir, model: 'test-model', callModel: countingModel().callModel, tools: [] })
    await expect(
      store.submit({ sessionId: S1, turnId: T1, input: 'q', options: { bad: 10n as unknown as number } }),
    ).rejects.toMatchObject({ reason: 'invalid' })
  })

  it('接收失败携带 cause 与 durableSeq：错误可追溯（未知不填 0）', async () => {
    const dir = await tempDir()
    const ctl = controllableIo()
    ctl.failWrite()
    const store = createSessionStore({ dir, model: 'test-model', callModel: countingModel().callModel, tools: [], io: ctl.io })
    try {
      await store.submit({ sessionId: S1, turnId: T1, input: 'q' })
      throw new Error('不应到达')
    } catch (err) {
      expect(err).toMatchObject({ reason: 'storage' })
      expect((err as { cause?: unknown }).cause).toBeDefined()
      // 写失败什么都没存上：durableSeq=0 是确知的值，应该填
      expect((err as { durableSeq?: number }).durableSeq).toBe(0)
      // 异常链穿透两层包装直抵 StorageError：phase 与原始原因在案（V9b）
      const rejection = (err as { cause?: unknown }).cause as { cause?: unknown }
      const storage = rejection?.cause as { phase?: string; cause?: unknown }
      expect(storage?.phase).toBe('write')
      expect(storage?.cause).toBeInstanceOf(Error)
    }
  })
})
