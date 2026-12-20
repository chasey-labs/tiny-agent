// session/recover.test.ts - 恢复本体验收（#27 验收③的单元层）
// 手法：手工打造崩溃现场（精确到字节的日志文件），调 recover，验证——
//   补缺形状（not_started=门控定理 / unknown=诚实存疑）、恰好一次收官、
//   幂等重入、撕裂尾隔离（备份先于截断）、腐败转只读、busy 不猜崩溃、
//   恢复后 query 终态 confirmed（凭据链完整）
import { appendFile, mkdir, mkdtemp, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { createSessionStore } from './session.js'
import { scanJsonl, type JsonlIo } from './jsonl.js'
import { tryAcquireWriteLock } from './lock.js'
import { credentialPath, publishCredential, readCredential, verifyCredential } from './confirmed.js'
import type { ModelEvent } from '@tiny-agent/provider/types'

const S1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const T1 = '11111111-1111-4111-8111-111111111111'
const T2 = '22222222-2222-4222-8222-222222222222'

const ts = '2025-01-01T00:00:00.000Z'
let seqCounter = 0
const line = (event: Record<string, unknown>): string =>
  JSON.stringify({ v: 1, seq: ++seqCounter, ts, ...event }) + '\n'

const turnStart = (turnId: string, input = 'q') =>
  line({ type: 'turn/start', sessionId: S1, turnId, input })
const stepStart = (turnId: string, stepId: number) =>
  line({
    type: 'step/start', sessionId: S1, turnId, stepId,
    model: 'm', historyCutoffSeq: seqCounter, tools: [], options: {},
  })
const assistantMsg = (turnId: string, stepId: number, blocks: unknown[], stopReason = 'tool_use') =>
  line({
    type: 'assistant/message', sessionId: S1, turnId, stepId,
    message: { role: 'assistant', content: blocks }, stopReason, durationMs: 1, firstTextMs: null,
  })
const toolUse = (id: string, name = 'bash') => ({ type: 'tool_use', id, name, input: {} })
const toolStart = (turnId: string, stepId: number, callId: string) =>
  line({ type: 'tool/start', sessionId: S1, turnId, stepId, callId, name: 'bash', input: {} })
const toolResult = (turnId: string, stepId: number, callId: string) =>
  line({ type: 'tool/result', sessionId: S1, turnId, stepId, callId, name: 'bash', content: 'ok', isError: false, durationMs: 1 })
const turnEnd = (turnId: string, status = 'completed', extra: Record<string, unknown> = {}) =>
  line({ type: 'turn/end', sessionId: S1, turnId, status, answer: 'ans', ...extra })
const completedTurn = (turnId: string) =>
  turnStart(turnId) + stepStart(turnId, 1)
  + assistantMsg(turnId, 1, [{ type: 'text', text: 'ans' }], 'end_turn') + turnEnd(turnId)

async function fixture(dir: string, content: string): Promise<void> {
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'sessions'), { recursive: true })
  await writeFile(join(dir, 'sessions', `${S1}.jsonl`), content)
}

function makeStore(dir: string, io?: JsonlIo) {
  return createSessionStore({
    dir, model: 'm', tools: [], io,
    callModel: async function* (): AsyncGenerator<ModelEvent> {
      yield { type: 'finish', stopReason: 'end_turn', message: { role: 'assistant', content: [{ type: 'text', text: 'x' }] } }
    },
  })
}

async function recoverEvents(dir: string) {
  const scan = await scanJsonl(join(dir, 'sessions', `${S1}.jsonl`), S1)
  if (scan.kind === 'untrusted') {throw new Error(`scan untrusted: ${scan.reason}`)}
  return scan.events
}

describe('recover 崩溃恢复', () => {
  it('健康会话：ready 且字节不变（恢复不多造事）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ta-rec-'))
    seqCounter = 0
    const content = completedTurn(T1)
    await fixture(dir, content)
    const before = (await stat(join(dir, 'sessions', `${S1}.jsonl`))).size

    const verdict = await makeStore(dir).recover(S1)
    expect(verdict.kind).toBe('ready')
    expect((await stat(join(dir, 'sessions', `${S1}.jsonl`))).size).toBe(before)
  })

  it('未收官轮无工具：恰好补一条 turn/end(interrupted/process_interrupted)，凭据链确认', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ta-rec-'))
    seqCounter = 0
    await fixture(dir, turnStart(T1) + stepStart(T1, 1)) // 崩在首轮中途

    const verdict = await makeStore(dir).recover(S1)
    expect(verdict.kind).toBe('ready')

    const events = await recoverEvents(dir)
    const ends = events.filter((e) => e.type === 'turn/end' && e.turnId === T1)
    expect(ends.length).toBe(1)
    expect(ends[0]).toMatchObject({ status: 'interrupted', error: { kind: 'process_interrupted' } })

    // 凭据链：恢复者自 fsync 后补发——query 该轮 confirmed=true
    const q = await makeStore(dir).query(S1, T1)
    expect(q.kind).toBe('interrupted')
    expect(q).toMatchObject({ confirmed: true })
  })

  it('无 tool/start 补 not_started，有 start 无结果补 unknown，已落盘不动', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ta-rec-'))
    seqCounter = 0
    const content =
      turnStart(T1) + stepStart(T1, 1)
      + assistantMsg(T1, 1, [toolUse('c1'), toolUse('c2'), toolUse('c3')])
      + toolStart(T1, 1, 'c2')          // c2 开始了没结果 → unknown
      + toolStart(T1, 1, 'c3') + toolResult(T1, 1, 'c3')  // c3 完整 → 不动
      // c1 连 start 都没有 → not_started（门控定理：绝未执行）
    await fixture(dir, content)

    await makeStore(dir).recover(S1)
    const events = await recoverEvents(dir)
    const results = events.filter((e): e is Extract<typeof e, { type: 'tool/result' }> =>
      e.type === 'tool/result' && e.turnId === T1)
    const byCall = (id: string) => results.find((e) => e.callId === id)
    expect(byCall('c1')).toMatchObject({ state: 'not_started', isError: true })
    expect(byCall('c2')).toMatchObject({ state: 'unknown', isError: true })
    // c3 只有原结果——恢复不多补一条
    expect(results.filter((e) => e.callId === 'c3').length).toBe(1)
    expect(byCall('c3')).toMatchObject({ content: 'ok', isError: false })
    expect(byCall('c3')?.state).toBeUndefined()
    const repaired = await readFile(join(dir, 'sessions', `${S1}.jsonl`))
    expect(repaired.subarray(0, Buffer.byteLength(content))).toEqual(Buffer.from(content))
  })

  it('幂等重入：连恢复两次字节不变（恰好一次的实证）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ta-rec-'))
    seqCounter = 0
    await fixture(dir,
      turnStart(T1) + stepStart(T1, 1) + assistantMsg(T1, 1, [toolUse('c1')]))

    const store = makeStore(dir)
    await store.recover(S1)
    const file = join(dir, 'sessions', `${S1}.jsonl`)
    const once = await readFile(file)
    const again = await store.recover(S1)
    expect(again.kind).toBe('ready')
    expect(await readFile(file)).toEqual(once) // 第二次连一个字节都不多
  })

  it('恢复半截现场重入：已补缺未收官 → 只补收官不多补结果', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ta-rec-'))
    seqCounter = 0
    // 手工模拟「前任恢复补了 not_started 但崩在 turn/end 之前」的半截现场
    const head = turnStart(T1) + stepStart(T1, 1) + assistantMsg(T1, 1, [toolUse('c1')])
    const fillLine = line({
      type: 'tool/result', sessionId: S1, turnId: T1, stepId: 1, callId: 'c1', name: 'bash',
      content: '工具未执行：本轮在它开始前终结（进程中断），未自动重试，没有任何副作用',
      isError: true, durationMs: 0, state: 'not_started',
    })
    await fixture(dir, head + fillLine)

    await makeStore(dir).recover(S1)
    const events = await recoverEvents(dir)
    // not_started 结果恰好一条（重入没重复补），turn/end 恰好一条
    expect(events.filter((e) => e.type === 'tool/result' && (e as { callId?: string }).callId === 'c1').length).toBe(1)
    expect(events.filter((e) => e.type === 'turn/end' && e.turnId === T1).length).toBe(1)
  })

  it('撕裂尾：残片按原始字节备份后截断，前缀照常恢复', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ta-rec-'))
    seqCounter = 0
    const good = turnStart(T1) + stepStart(T1, 1)
    const fragment = '{"v":1,"seq":3,"ts":"2025' // 半截字节——写了一半崩了
    await fixture(dir, good + fragment)

    const verdict = await makeStore(dir).recover(S1)
    expect(verdict.kind).toBe('ready')

    // 原件以完好前缀开头、撕裂字节消失（恢复追加的收官记录在其后）
    const file = join(dir, 'sessions', `${S1}.jsonl`)
    const repaired = await readFile(file, 'utf8')
    expect(repaired.startsWith(good)).toBe(true)
    expect(repaired).not.toContain('"seq":3,"ts":"2025')
    // 备份存在且字节与残片一致——证据留存
    const backups = (await readdir(join(dir, 'sessions'))).filter((f) => f.includes('torn-backup'))
    expect(backups.length).toBe(1)
    expect(await readFile(join(dir, 'sessions', backups[0]), 'utf8')).toBe(fragment)
    // 恢复照常收官
    const events = await recoverEvents(dir)
    expect(events.filter((e) => e.type === 'turn/end').length).toBe(1)
  })

  it.each(['短写', '零进展', '短写后卡死', '备份同步失败', '备份关闭失败', '目录同步失败'] as const)(
    '尾片备份 %s：只有完整保存每个原始字节才能截断',
    async (mode) => {
      const dir = await mkdtemp(join(tmpdir(), 'ta-rec-'))
      seqCounter = 0
      const healthy = completedTurn(T1)
      await fixture(dir, healthy)
      const sessions = join(dir, 'sessions')
      const file = join(sessions, `${S1}.jsonl`)
      expect((await makeStore(dir).recover(S1)).kind).toBe('ready')
      const proof = await readFile(credentialPath(dir, S1))
      // 半个 UTF-8 字符：先解码再取字节长度会截到上一条有效记录中。
      const fragment = Buffer.from('{"v":1,"input":"断').subarray(0, -1)
      await appendFile(file, fragment)
      const original = await readFile(file)
      let written = 0
      const io: JsonlIo = {
        open: (path) => open(path, 'a'),
        write: async (h, bytes) => {
          if (mode === '零进展' || (mode === '短写后卡死' && written > 0)) {return { bytesWritten: 0 }}
          const output = await h.write(bytes.subarray(0, 7))
          written += output.bytesWritten
          return output
        },
        fsync: async (h) => {
          const stats = await h.stat()
          if (mode === '目录同步失败' && stats.isDirectory()) {throw new Error('directory fsync')}
          if (stats.isFile() && stats.size === fragment.length) {
            if (mode === '备份同步失败') {throw new Error('backup fsync')}
            if (mode === '备份关闭失败') {
              const close = h.close.bind(h)
              h.close = async () => {await close(); throw new Error('backup close')}
            }
          }
          return h.sync()
        },
        publishCredential,
      }
      const recovering = makeStore(dir, io).recover(S1)
      if (mode === '短写') {
        expect((await recovering).kind).toBe('ready')
        expect(written).toBe(fragment.length)
        expect(await readFile(file)).toEqual(Buffer.from(healthy))
        const names = (await readdir(sessions)).filter((name) => name.includes('torn-backup'))
        expect(names).toHaveLength(1)
        expect(await readFile(join(sessions, names[0]))).toEqual(fragment)
      } else {
        await expect(recovering).rejects.toMatchObject({ name: 'StorageError', phase: 'backup' })
        expect(await readFile(file)).toEqual(original)
      }
      expect((await readdir(sessions)).filter((name) => name.endsWith('.tmp'))).toEqual([])
      expect(await readFile(credentialPath(dir, S1))).toEqual(proof)
      expect((await makeStore(dir).recover(S1)).kind).toBe('ready')
      expect(await readFile(file)).toEqual(Buffer.from(healthy))
    }
  )

  it('截断同步失败不补写，已有备份与原尾片冲突时拒绝覆盖', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ta-rec-'))
    seqCounter = 0
    const prefix = turnStart(T1)
    const torn = '{"seq":2'
    await fixture(dir, prefix + torn)
    const sessions = join(dir, 'sessions')
    const file = join(sessions, `${S1}.jsonl`)
    const failure = new Error('truncate sync failed')
    const io: JsonlIo = {
      open: (path) => open(path, 'a'),
      write: (handle, bytes) => handle.write(bytes),
      fsync: async (handle) => {
        const stats = await handle.stat()
        if (stats.isFile() && stats.size === Buffer.byteLength(prefix)) {throw failure}
        await handle.sync()
      },
      publishCredential,
    }
    await expect(makeStore(dir, io).recover(S1)).rejects.toMatchObject({ phase: 'fsync', cause: failure })
    expect(await readFile(file, 'utf8')).toBe(prefix)
    expect(await readCredential(dir, S1)).toBeNull()
    const name = (await readdir(sessions)).find((entry) => entry.includes('torn-backup'))
    if (!name) {throw new Error('缺少截断前的尾片备份')}
    const backup = join(sessions, name)
    expect(await readFile(backup, 'utf8')).toBe(torn)

    await appendFile(file, torn)
    await writeFile(backup, 'other evidence')
    await expect(makeStore(dir).recover(S1)).rejects.toMatchObject({ phase: 'backup' })
    expect(await readFile(backup, 'utf8')).toBe('other evidence')
    expect(await readFile(file, 'utf8')).toBe(prefix + torn)
    expect((await readdir(sessions)).filter((entry) => entry.includes('torn-backup'))).toEqual([name])
  })

  it.each(['write', 'close'] as const)('补写后关闭也失败时，报告首个 %s 故障并释放写权', async (first) => {
    const dir = await mkdtemp(join(tmpdir(), 'ta-rec-'))
    seqCounter = 0
    const prefix = turnStart(T1)
    await fixture(dir, prefix)
    const errors = { write: new Error('repair write'), close: new Error('repair close') }
    const io: JsonlIo = {
      open: async (path) => {
        const handle = await open(path, 'a')
        const close = handle.close.bind(handle)
        handle.close = async () => {await close(); throw errors.close}
        return handle
      },
      write: async (handle, bytes) => {
        if (first === 'write') {throw errors.write}
        return handle.write(bytes)
      },
      fsync: (handle) => handle.sync(),
      publishCredential,
    }
    await expect(makeStore(dir, io).recover(S1)).rejects.toMatchObject({
      name: 'StorageError', phase: first, cause: errors[first], durableSeq: first === 'write' ? 1 : 2,
    })
    const store = makeStore(dir)
    expect((await store.recover(S1)).kind).toBe('ready')
    expect(await store.query(S1, T1)).toMatchObject({ kind: 'interrupted', confirmed: true })
    expect((await recoverEvents(dir)).filter((event) => event.type === 'turn/end')).toHaveLength(1)
  })

  it('连续两次撕裂恢复：两次备份都存活不互相覆盖', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ta-rec-'))
    seqCounter = 0
    const good = turnStart(T1) + stepStart(T1, 1)
    await fixture(dir, good + '{"v":1,"seq":3,"first-frag')
    await makeStore(dir).recover(S1)
    // 第一次恢复收官后再造一次撕裂（模拟新一轮写到一半又崩）
    const file = join(dir, 'sessions', `${S1}.jsonl`)
    await appendFile(file, '{"v":1,"seq":99,"second-frag')
    await makeStore(dir).recover(S1)

    const backups = (await readdir(join(dir, 'sessions'))).filter((f) => f.includes('torn-backup'))
    expect(backups.length).toBe(2) // 两份证据都活着——独占创建不覆盖
    const contents = await Promise.all(backups.map((b) => readFile(join(dir, 'sessions', b), 'utf8')))
    expect(contents.sort()).toEqual(['{"v":1,"seq":3,"first-frag', '{"v":1,"seq":99,"second-frag'].sort())
  })

  it('完整坏行：read_only 保留原件，一个字节都不动', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ta-rec-'))
    seqCounter = 0
    const content = turnStart(T1) + '{"v":1,"seq":2,"type":"bogus/full-line"}\n'
    await fixture(dir, content)
    const before = await readFile(join(dir, 'sessions', `${S1}.jsonl`))

    const verdict = await makeStore(dir).recover(S1)
    expect(verdict.kind).toBe('read_only')
    expect(verdict).toMatchObject({ reason: expect.stringContaining('第 2 行') })
    expect(await readFile(join(dir, 'sessions', `${S1}.jsonl`))).toEqual(before)
  })

  it('写锁被持有：busy——无窗口持锁只能报 busy，绝不猜崩溃', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ta-rec-'))
    seqCounter = 0
    await fixture(dir, turnStart(T1) + stepStart(T1, 1))
    await mkdir(join(dir, 'sessions', 'locks'), { recursive: true })
    const held = tryAcquireWriteLock(join(dir, 'sessions', 'locks', `${S1}.write.lock`))
    if (!held) {throw new Error('测试前提失败：锁应当可获取')}
    const verdict = await makeStore(dir).recover(S1)
    expect(verdict.kind).toBe('busy')
    held.release()

    // 锁释放后恢复照常
    expect((await makeStore(dir).recover(S1)).kind).toBe('ready')
  })

  it('孤儿事件/跨会话混入：read_only——轮次边界腐败不可修复', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ta-rec-'))
    seqCounter = 0
    const head = turnStart(T1)
    const orphan = toolResult(T2, 1, 'x')
    await fixture(dir, head + orphan)

    const verdict = await makeStore(dir).recover(S1)
    expect(verdict.kind).toBe('read_only')
    expect(verdict).toMatchObject({ reason: expect.stringContaining('孤儿') })
  })

  it('历史终态缺凭据：无收官缺口时也补发（前任崩在 fsync 与发布之间）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ta-rec-'))
    seqCounter = 0
    // 完整收官但无凭据文件——模拟崩在 turn/end fsync 之后、发布之前
    await fixture(dir, completedTurn(T1))
    expect(await readCredential(dir, S1)).toBeNull()

    await makeStore(dir).recover(S1)
    const credential = await readCredential(dir, S1)
    if (!credential) {throw new Error('凭据应当已补发')}
    expect(await verifyCredential(credential, join(dir, 'sessions', `${S1}.jsonl`))).toBe(true)
    const q = await makeStore(dir).query(S1, T1)
    expect(q).toMatchObject({ kind: 'completed', confirmed: true })
  })

  it('多轮历史只恢复未收官的那轮：已收官轮不多一条记录', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ta-rec-'))
    seqCounter = 0
    await fixture(dir, completedTurn(T1) + turnStart(T2) + stepStart(T2, 1))

    await makeStore(dir).recover(S1)
    const events = await recoverEvents(dir)
    expect(events.filter((e) => e.type === 'turn/end' && e.turnId === T1).length).toBe(1)
    const t2end = events.filter((e) => e.type === 'turn/end' && e.turnId === T2)
    expect(t2end.length).toBe(1)
    expect(t2end[0]).toMatchObject({ status: 'interrupted', error: { kind: 'process_interrupted' } })
  })

  it('不存在的会话：ready 不多造文件', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ta-rec-'))
    const verdict = await makeStore(dir).recover(S1)
    expect(verdict.kind).toBe('ready')
    const files = await readdir(join(dir, 'sessions')).catch(() => [])
    expect(files.filter((f) => f.endsWith('.jsonl')).length).toBe(0)
  })
})

describe('恢复之前逐行验证轮次、步骤和工具调用', () => {
  const start = { type: 'turn/start', input: '问题' }
  const step = { type: 'step/start', stepId: 1, model: 'm', historyCutoffSeq: 1, tools: [], options: {} }
  const use = toolUse('C1')
  const assistant = {
    type: 'assistant/message', stepId: 1, stopReason: 'tool_use', durationMs: 1, firstTextMs: null,
    message: { role: 'assistant', content: [use] },
  }
  const call = { stepId: 1, callId: use.id, name: use.name }
  const begin = { type: 'tool/start', ...call, input: use.input }
  const result = { type: 'tool/result', ...call, content: 'ok', isError: false, durationMs: 1 }
  const answer = {
    ...assistant, stopReason: 'end_turn', message: { role: 'assistant', content: [{ type: 'text', text: 'a' }] },
  }
  const end = { type: 'turn/end', status: 'completed', answer: 'a' }
  const prefix = [start, step]
  const declared = [...prefix, assistant]
  const started = [...declared, begin]
  const closed = [...prefix, answer, end]

  it.each([
    ['未知版本', [], { ...start, v: 2 }],
    ['重叠轮次', prefix, { ...start, turnId: T2 }],
    ['重复开始', closed, start],
    ['重复结束', closed, end],
    ['结束后追加', closed, { ...step, stepId: 2, historyCutoffSeq: closed.length }],
    ['首步从零开始', [start], { ...step, stepId: 0 }],
    ['新轮没有从首步开始', [...closed, { ...start, turnId: T2 }],
      { ...step, turnId: T2, stepId: 2, historyCutoffSeq: closed.length + 1 }],
    ['步骤号跳号', [...started, result], { ...step, stepId: 3, historyCutoffSeq: started.length + 1 }],
    ['步骤引用自身', [start], { ...step, historyCutoffSeq: 2 }],
    ['快照漏掉当前问题', [start], { ...step, historyCutoffSeq: 0 }],
    ['快照漏掉上步结果', [...started, result], { ...step, stepId: 2, historyCutoffSeq: started.length }],
    ['步骤号倒退', [...started, result], { ...step, stepId: 0, historyCutoffSeq: started.length + 1 }],
    ['上步仍缺结果', started, { ...step, stepId: 2, historyCutoffSeq: started.length }],
    ['无步骤的消息', [start], assistant],
    ['重复消息', declared, assistant],
    ['缺 content', prefix, { ...assistant, message: { role: 'assistant' } }],
    ['空指针内容块', prefix, { ...assistant, message: { role: 'assistant', content: [null] } }],
    ['重复声明', prefix, { ...assistant, message: { role: 'assistant', content: [use, use] } }],
    ['无声明的开始', prefix, begin],
    ['调用参数不符', declared, { ...begin, input: { changed: true } }],
    ['重复开始调用', started, begin],
    ['结果后又开始', [...started, result], begin],
    ['孤儿结果', started, { ...result, callId: 'C2' }],
    ['错步结果', started, { ...result, stepId: 2 }],
    ['工具名称不符', started, { ...result, name: 'other' }],
    ['无开始的成功', declared, result],
    ['无开始却标 unknown', declared, { ...result, isError: true, state: 'unknown' }],
    ['已开始却标 not_started', started, { ...result, isError: true, state: 'not_started' }],
    ['unknown 标成成功', started, { ...result, state: 'unknown' }],
    ['非法结果状态', started, { ...result, state: 'other' }],
    ['未作答却完成', [...started, result], end],
    ['没有步骤却完成', [start], end],
    ['没有助手消息却完成', prefix, end],
    ['终态答案被替换', [...prefix, answer], { ...end, answer: 'b' }],
    ['完成但无答案', [...prefix, answer], { ...end, answer: undefined }],
    ['中断却有答案', [...prefix, answer], { ...end, status: 'interrupted', error: { kind: 'cancelled', message: 'x' } }],
  ] as const)('%s：报告第一个错误行，原件与残片都不能动', async (_, valid, invalid) => {
    const dir = await mkdtemp(join(tmpdir(), 'ta-rec-'))
    const content = [...valid, invalid].map((event, index) =>
      JSON.stringify({ v: 1, sessionId: S1, turnId: T1, seq: index + 1, ts, ...event }) + '\n'
    ).join('') + '{"v":'
    await fixture(dir, content)
    const store = makeStore(dir)
    expect(await store.recover(S1)).toMatchObject({
      kind: 'read_only', reason: expect.stringContaining(`第 ${valid.length + 1} 行`),
    })
    expect((await store.query(S1, T1)).kind).toBe('untrusted')
    await expect(store.submit({ sessionId: S1, turnId: T2, input: 'new' }))
      .rejects.toMatchObject({ reason: 'untrusted_history' })
    const sessions = join(dir, 'sessions')
    expect(await readFile(join(sessions, `${S1}.jsonl`))).toEqual(Buffer.from(content))
    expect((await readdir(sessions)).filter((name) => name !== 'locks')).toEqual([`${S1}.jsonl`])
  })

  it.each([
    ['空行', Buffer.from('\n')],
    ['空白记录', Buffer.from(' \t\n')],
    ['非法 UTF-8', Buffer.concat([Buffer.from('{"v":1,"type":"turn/start","input":"'), Buffer.from([0xff]),
      Buffer.from(`","seq":1,"ts":"${ts}","sessionId":"${S1}","turnId":"${T1}"}\n`)])],
  ] as const)('%s 是完整坏行，首次恢复即只读，不发布错误凭据', async (_, bytes) => {
    const dir = await mkdtemp(join(tmpdir(), 'ta-rec-'))
    seqCounter = 0
    const head = bytes[0] === 0x7b ? '' : completedTurn(T1)
    await fixture(dir, head)
    const file = join(dir, 'sessions', `${S1}.jsonl`)
    await appendFile(file, bytes)
    const store = makeStore(dir)
    expect((await store.recover(S1)).kind).toBe('read_only')
    expect((await store.recover(S1)).kind).toBe('read_only')
    expect(await readCredential(dir, S1)).toBeNull()
    expect(await readFile(file)).toEqual(Buffer.concat([Buffer.from(head), bytes]))
  })

  it('整批校验错误不需要开始记录，下一步仍可复用调用号；恢复两次只补后一步', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ta-rec-'))
    seqCounter = 0
    const firstStep = turnStart(T1) + stepStart(T1, 1) + assistantMsg(T1, 1, [use])
      + line({ ...result, sessionId: S1, turnId: T1, content: '校验失败', isError: true })
    await fixture(dir, firstStep + stepStart(T1, 2) + assistantMsg(T1, 2, [use]) + toolStart(T1, 2, use.id))
    const store = makeStore(dir)
    expect((await store.recover(S1)).kind).toBe('ready')
    const file = join(dir, 'sessions', `${S1}.jsonl`)
    const once = await readFile(file)
    expect((await store.recover(S1)).kind).toBe('ready')
    expect(await readFile(file)).toEqual(once)
    expect((await recoverEvents(dir)).filter((e) => e.type === 'tool/result')).toMatchObject([
      { stepId: 1, callId: 'C1', content: '校验失败', isError: true },
      { stepId: 2, callId: 'C1', state: 'unknown', isError: true },
    ])
  })
})

describe('凭据冲突（P1-2）：证据互相矛盾时保留现场，不覆盖不施工', () => {
  /** 造一份有有效凭据的收官日志，然后篡改凭据区内一个字节——哈希矛盾 */
  async function conflictFixture(dir: string) {
    seqCounter = 0
    const content = completedTurn(T1)
    await fixture(dir, content)
    // 先正常恢复一次拿到合法凭据（补发路径）
    expect((await makeStore(dir).recover(S1)).kind).toBe('ready')
    const file = join(dir, 'sessions', `${S1}.jsonl`)
    // 篡改凭据覆盖区内的一个字节：精确落在 input 字段值内——
    // JSON 解析与语义校验都不受影响（scan 依然 clean），
    // 唯一的变化是哈希不吻合——这才是凭据对质路径的纯粹复现
    const bytes = await readFile(file)
    const inputAt = bytes.indexOf(Buffer.from('"input":"q"'))
    if (inputAt < 0) {throw new Error('fixture 结构变化：找不到 input 字段')}
    bytes[inputAt + 9] = 120 // 'q' → 'x'，长度不变的最隐蔽替换
    await writeFile(file, bytes)
    // 自控：scan 必须仍然 clean——否则测试绿错了原因
    const scan = await scanJsonl(file, S1)
    if (scan.kind !== 'clean') {throw new Error(`篡改意外破坏了 scan：${scan.kind}`)}
    return file
  }

  it('query 报 untrusted 而非仅仅 unconfirmed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ta-rec-'))
    await conflictFixture(dir)
    const q = await makeStore(dir).query(S1, T1)
    expect(q.kind).toBe('untrusted')
  })

  it('recover 返回 read_only，日志与凭据一个字节都不动', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ta-rec-'))
    const file = await conflictFixture(dir)
    const logBefore = await readFile(file)
    const credBefore = await readFile(join(dir, 'sessions', `${S1}.confirmed.json`))

    const verdict = await makeStore(dir).recover(S1)
    expect(verdict.kind).toBe('read_only')
    expect(await readFile(file)).toEqual(logBefore)
    expect(await readFile(join(dir, 'sessions', `${S1}.confirmed.json`))).toEqual(credBefore)
  })

  it('无冲突的合法凭据不受影响：未篡改时 recover 照常 ready', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ta-rec-'))
    seqCounter = 0
    await fixture(dir, completedTurn(T1))
    expect((await makeStore(dir).recover(S1)).kind).toBe('ready') // 补发凭据
    expect((await makeStore(dir).recover(S1)).kind).toBe('ready') // 凭据合法——不误判冲突
  })
})

describe('配对冲突拦截（P1-4）：矛盾在修改原件前被拦住，提交也不绕过', () => {
  it('同步同号重复结果 + 末尾残片：read_only，日志/残片/凭据三不动', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ta-rec-'))
    seqCounter = 0
    const head = turnStart(T1) + stepStart(T1, 1) + assistantMsg(T1, 1, [toolUse('c1')])
      + toolStart(T1, 1, 'c1') + toolResult(T1, 1, 'c1')
    const dup = toolResult(T1, 1, 'c1') // 同一调用的第二条结果——矛盾本体
    const fragment = '{"v":1,"seq":7,"trailing'
    await fixture(dir, head + dup + fragment)
    const file = join(dir, 'sessions', `${S1}.jsonl`)
    const before = await readFile(file)

    const verdict = await makeStore(dir).recover(S1)
    expect(verdict.kind).toBe('read_only')
    expect(verdict).toMatchObject({ reason: expect.stringContaining('重复结果') })
    // 行号随 seq 报出（seq 连续性已被保证，seq 即行号）
    expect(verdict).toMatchObject({ reason: expect.stringContaining('第 6 行') })
    expect(await readFile(file)).toEqual(before) // 残片都没截——矛盾现场完整保留
  })

  it('已收官轮缺洞（step_limit 旧日志形态）：read_only 不假装 ready', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ta-rec-'))
    seqCounter = 0
    const head = turnStart(T1) + stepStart(T1, 1) + assistantMsg(T1, 1, [toolUse('c1')])
    await fixture(dir, head + turnEnd(T1, 'failed', { answer: undefined, error: { kind: 'step_limit', message: 'x' } }))

    const verdict = await makeStore(dir).recover(S1)
    expect(verdict.kind).toBe('read_only')
    expect(verdict).toMatchObject({ reason: expect.stringContaining('无结果') })
  })

  it('submit 同样被拦：矛盾现场上不接受新轮', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ta-rec-'))
    seqCounter = 0
    const head = turnStart(T1) + stepStart(T1, 1) + assistantMsg(T1, 1, [toolUse('c1')])
      + toolStart(T1, 1, 'c1') + toolResult(T1, 1, 'c1') + toolResult(T1, 1, 'c1') + turnEnd(T1)
    await fixture(dir, head)

    await expect(makeStore(dir).submit({ sessionId: S1, turnId: T2, input: 'new' }))
      .rejects.toMatchObject({ reason: 'untrusted_history' })
  })
})
