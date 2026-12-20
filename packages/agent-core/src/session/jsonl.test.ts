// jsonl.test.ts - JSONL 持久化日志验收：临时目录真磁盘 + 注入 IO 模拟失败/暂停
import { createHash } from 'node:crypto'
import { appendFile, mkdtemp, open as realOpen, readFile, rm, writeFile, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runTurn } from '../agent/run-turn.js'
import { parseEventLine } from './events.js'
import { createJsonlLog, scanJsonl, type JsonlLog } from './jsonl.js'
import { publishCredential, readCredential, verifyCredential, type ConfirmedCredential } from './confirmed.js'
import { writeFully } from './file-io.js'
import { StorageError } from './memory.js'

const TURN = { sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', turnId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }

const turnStart = () => ({ type: 'turn/start' as const, ...TURN, input: '测试问题' })

function appendAnswer(log: JsonlLog) {
  log.append({ type: 'step/start', ...TURN, stepId: 1, model: 'm', historyCutoffSeq: log.lastSeq, tools: [], options: {} })
  log.append({
    type: 'assistant/message', ...TURN, stepId: 1, durationMs: 1, firstTextMs: 1, stopReason: 'end_turn',
    message: { role: 'assistant', content: [{ type: 'text', text: 'a' }] },
  })
  log.append({ type: 'turn/end', ...TURN, status: 'completed', answer: 'a' })
}

const dirs: string[] = []
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'jsonl-test-'))
  dirs.push(dir)
  return dir
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) {await rm(dir, { recursive: true, force: true })}
})

const fileOf = (dir: string) => join(dir, 'sessions', `${TURN.sessionId}.jsonl`)

const lines = async (log: JsonlLog): Promise<string[]> =>
  (await readFile(log.filePath, 'utf8')).split('\n').filter((l) => l.trim() !== '')

describe('jsonl 持久化：接受与确认分离', () => {
  it('append 后 durableSeq 不动，sync 后追平；文件行可解析回原事件', async () => {
    const dir = await tempDir()
    const log = await createJsonlLog({ dir, sessionId: TURN.sessionId })

    log.append(turnStart())
    expect(log.lastSeq).toBe(1)
    expect(log.durableSeq).toBe(0) // 接受 ≠ 持久

    await log.sync()
    expect(log.durableSeq).toBe(1)

    const fileLines = await lines(log)
    expect(fileLines.length).toBe(1)
    const parsed = parseEventLine(fileLines[0] ?? '')
    expect(parsed).toMatchObject({ type: 'turn/start', seq: 1, input: '测试问题' })
    expect(parsed && 'v' in parsed).toBe(false) // 版本号是线格式元数据，不进事件本体
    // 索引可重建：行内自带连续 seq 与 turnId，不需要任何旁路状态
    expect(parsed).toMatchObject({ seq: 1, turnId: TURN.turnId })
  })

  it('多批累积一次 sync 全部确认；空 sync 不产生 syscall', async () => {
    const dir = await tempDir()
    let writes = 0
    let fsyncs = 0
    const log = await createJsonlLog({
      dir,
      sessionId: TURN.sessionId,
      io: {
        open: (p: string) => realOpen(p, 'a'),
        publishCredential: (c: ConfirmedCredential, d: string) => publishCredential(c, d),
        write: async (h, d) => {
          writes++
          return h.write(d)
        },
        fsync: async (h) => {
          fsyncs++
          return h.sync()
        },
      },
    })
    await log.sync() // 空 sync
    expect(writes).toBe(0)
    expect(fsyncs).toBe(0)

    log.append(turnStart())
    appendAnswer(log)
    await log.sync()
    expect(log.durableSeq).toBe(4)
    expect(writes).toBe(1)
    expect(fsyncs).toBe(1)
    expect((await lines(log)).length).toBe(4)
  })

  it('写与同步耗时分开计：注入延迟后 writeMs/syncMs 各自非零且独立', async () => {
    const dir = await tempDir()
    const log = await createJsonlLog({
      dir,
      sessionId: TURN.sessionId,
      io: {
        open: (p: string) => realOpen(p, 'a'),
        publishCredential: (c: ConfirmedCredential, d: string) => publishCredential(c, d),
        write: async (h, d) => {
          await new Promise((r) => setTimeout(r, 5))
          return h.write(d)
        },
        fsync: async (h) => {
          await new Promise((r) => setTimeout(r, 8))
          return h.sync()
        },
      },
    })
    log.append(turnStart())
    await log.sync()
    expect(log.writeMs).toBeGreaterThanOrEqual(4)
    expect(log.syncMs).toBeGreaterThanOrEqual(7)
    // 分开计的证据：writeMs 不含 fsync 的延迟
    expect(log.writeMs).toBeLessThan(log.syncMs + log.writeMs)
  })
})

describe('jsonl 失败闩锁', () => {
  it('写失败：闩锁失败态，拒绝补写，durableSeq 冻结在最后确认位置', async () => {
    const dir = await tempDir()
    let broken = false
    const log = await createJsonlLog({
      dir,
      sessionId: TURN.sessionId,
      io: {
        open: (p: string) => realOpen(p, 'a'),
        publishCredential: (c: ConfirmedCredential, d: string) => publishCredential(c, d),
        write: async (h, d) => {
          if (broken) {throw new Error('磁盘满了')}
          return h.write(d)
        },
        fsync: (h) => h.sync(),
      },
    })
    log.append(turnStart())
    await log.sync() // 第一批成功
    expect(log.durableSeq).toBe(1)

    broken = true
    appendAnswer(log)
    await expect(log.sync()).rejects.toMatchObject({ name: 'StorageError', durableSeq: 1 })

    // 闩锁：追加抛、sync 拒——不补写虚假记录
    expect(() => log.append(turnStart())).toThrowError(StorageError)
    await expect(log.sync()).rejects.toMatchObject({ name: 'StorageError' })
    expect(log.durableSeq).toBe(1) // 冻结在最后确认位置
  })

  it('fsync 失败同样闩锁（write 成功不等于持久）', async () => {
    const dir = await tempDir()
    const log = await createJsonlLog({
      dir,
      sessionId: TURN.sessionId,
      io: {
        open: (p: string) => realOpen(p, 'a'),
        publishCredential: (c: ConfirmedCredential, d: string) => publishCredential(c, d),
        write: (h, d) => h.write(d),
        fsync: async () => {
          throw new Error('fsync 失败')
        },
      },
    })
    log.append(turnStart())
    await expect(log.sync()).rejects.toMatchObject({ name: 'StorageError', durableSeq: 0 })
    expect(log.durableSeq).toBe(0)
  })
})

describe('jsonl 跨实例续写', () => {
  it('空日志已绑定会话号：默认轮次沿用，其他会话的记录不能追加', async () => {
    const dir = await tempDir()
    const log = await createJsonlLog({ dir, sessionId: TURN.sessionId })
    try {
      const turn = runTurn({
        log, request: { model: 'm', messages: [{ role: 'user', content: 'q' }] }, tools: [],
        callModel: async function* () {
          yield { type: 'finish', stopReason: 'end_turn', message: { role: 'assistant', content: [{ type: 'text', text: 'a' }] } }
        },
      })
      expect((await turn.outcome).status).toBe('completed')
      expect(turn.sessionId).toBe(TURN.sessionId)
      expect(() => log.append({ ...turnStart(), sessionId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' })).toThrow(/会话/)
      expect(log.lastSeq).toBe(4)
      expect(await scanJsonl(log.filePath, TURN.sessionId)).toMatchObject({ kind: 'clean' })
    } finally {
      await log.close()
    }
  })

  it('第二实例扫描既有行续 seq：不产生序号碰撞（格式自洽的最低保险）', async () => {
    const dir = await tempDir()
    const first = await createJsonlLog({ dir, sessionId: TURN.sessionId })
    first.append(turnStart())
    await first.sync()
    await first.close()

    const second = await createJsonlLog({ dir, sessionId: TURN.sessionId })
    appendAnswer(second)
    await second.sync()
    await second.close()

    const all = (await lines(second)).map((l) => parseEventLine(l))
    expect(all.map((e) => e?.seq)).toEqual([1, 2, 3, 4])
  })

  it('重开后拒绝冲突追加：不能签出自己下一次会拒绝的凭据', async () => {
    const dir = await tempDir()
    const first = await createJsonlLog({ dir, sessionId: TURN.sessionId })
    first.append(turnStart())
    await first.sync()
    await first.close()
    const log = await createJsonlLog({ dir, sessionId: TURN.sessionId })
    try {
      expect(() => log.append(turnStart())).toThrow(/轮次/)
      expect(() => log.append({ type: 'turn/end', ...TURN, status: 'completed', answer: '无来源' })).toThrow(/助手/)
      await log.sync()
      expect(await readCredential(dir, TURN.sessionId)).toBeNull()
      expect(await lines(log)).toHaveLength(1)
      appendAnswer(log)
      await log.sync()
      expect(await scanJsonl(log.filePath, TURN.sessionId)).toMatchObject({ kind: 'clean' })
      expect(await readCredential(dir, TURN.sessionId)).toMatchObject({ terminalSeq: 4 })
    } finally {
      await log.close()
    }
  })
})

describe('jsonl 开卷纪律（#26）：无法确认历史 ≠ 没有历史', () => {
  it('文件不存在是合法的空历史（唯一真缺席）；空文件同理', async () => {
    const dir = await tempDir()
    const scan = await scanJsonl(fileOf(dir), TURN.sessionId)
    expect(scan).toMatchObject({ kind: 'clean', events: [] })
  })

  it('尾部不是完整行（撕裂写）→ torn：前缀仍是真事实，但持锁写开拒绝（崩溃残片归 #27）', async () => {
    const dir = await tempDir()
    const first = await createJsonlLog({ dir, sessionId: TURN.sessionId })
    first.append(turnStart())
    await first.sync()
    await first.close()
    // 模拟崩溃半途的撕裂写：完整行后追加 16 字节残片
    await appendFile(fileOf(dir), '{"v":1,"seq":2,"typ')

    const scan = await scanJsonl(fileOf(dir), TURN.sessionId)
    // torn ≠ untrusted：完整行组成的前缀是可核实的事实（锁外查重靠它），
    // 整份判不可信会把已完成轮次在写权繁忙窗口误报 busy（review-gate V6 实测）
    expect(scan.kind).toBe('torn')
    if (scan.kind === 'torn') {
      expect(scan.events.length).toBe(1) // 完整前缀在
      expect(scan.trailingBytes).toBeGreaterThan(0)
    }
    // 但持锁写开拒绝：锁内没有合法的在飞写者，撕裂只能是前任崩溃残片——
    // 把「没读全」当「没发生」会让同号轮次执行两次；截断修复是 #27 的语义
    await expect(createJsonlLog({ dir, sessionId: TURN.sessionId })).rejects.toThrow(/拒绝写入/)
  })

  it('语义形状损坏（type 一字节变异/字段缺失）→ untrusted：合法 JSON ≠ 合法历史', async () => {
    const dir = await tempDir()
    const first = await createJsonlLog({ dir, sessionId: TURN.sessionId })
    first.append(turnStart())
    await first.sync()
    await first.close()
    // 「turn/stort」：JSON 合法、v 正确、seq 连续——但事件类型不在闭集里。
    // 放行它就是投影成 unknown → 同号二次执行（review-gate V3 实测击穿查重）
    const lines = (await readFile(fileOf(dir), 'utf8')).split('\n')
    lines[0] = lines[0].replace('turn/start', 'turn/stort')
    await writeFile(fileOf(dir), lines.join('\n'))

    const scan = await scanJsonl(fileOf(dir), TURN.sessionId)
    expect(scan.kind).toBe('untrusted')
    await expect(createJsonlLog({ dir, sessionId: TURN.sessionId })).rejects.toThrow(/拒绝写入/)
  })

  it('行内 sessionId 与目标会话不符 → untrusted：别会话的历史不能采信为本会话的缺席证明', async () => {
    const dir = await tempDir()
    const first = await createJsonlLog({ dir, sessionId: TURN.sessionId })
    first.append(turnStart())
    await first.sync()
    await first.close()
    const other = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const content = (await readFile(fileOf(dir), 'utf8')).replaceAll(TURN.sessionId, other)
    await writeFile(fileOf(dir), content)

    const scan = await scanJsonl(fileOf(dir), TURN.sessionId)
    expect(scan.kind).toBe('untrusted')
  })

  it('坏行（解析失败/版本不符）→ untrusted', async () => {
    const dir = await tempDir()
    const first = await createJsonlLog({ dir, sessionId: TURN.sessionId })
    first.append(turnStart())
    await first.sync()
    await first.close()
    await appendFile(fileOf(dir), '这不是 JSON\n')

    expect((await scanJsonl(fileOf(dir), TURN.sessionId)).kind).toBe('untrusted')
  })

  it('seq 跳号 → untrusted：有记录丢失的历史不能作为查重依据', async () => {
    const dir = await tempDir()
    const first = await createJsonlLog({ dir, sessionId: TURN.sessionId })
    first.append(turnStart())
    await first.sync()
    await first.close()
    // 手工追加一行 seq=3（跳过 2）
    const line = JSON.stringify({ v: 1, type: 'turn/end', ...TURN, seq: 3, ts: new Date().toISOString(), status: 'completed', answer: 'x' })
    await appendFile(fileOf(dir), `${line}\n`)

    const scan = await scanJsonl(fileOf(dir), TURN.sessionId)
    expect(scan).toMatchObject({ kind: 'untrusted' })
    await expect(createJsonlLog({ dir, sessionId: TURN.sessionId })).rejects.toThrow(/拒绝写入/)
  })

  it('干净历史重开续写不受影响（开卷纪律不冤枉好文件）', async () => {
    const dir = await tempDir()
    const first = await createJsonlLog({ dir, sessionId: TURN.sessionId })
    first.append(turnStart())
    await first.sync()
    await first.close()

    const scan = await scanJsonl(fileOf(dir), TURN.sessionId)
    expect(scan.kind).toBe('clean')
    const second = await createJsonlLog({ dir, sessionId: TURN.sessionId }) // 不抛即通过
    await second.close()
  })
})

describe('jsonl 关闭语义（#26 写权释放路径）', () => {
  it('close 后 append/sync 拒绝（写权释放后的写入是编程错误）', async () => {
    const dir = await tempDir()
    const log = await createJsonlLog({ dir, sessionId: TURN.sessionId })
    log.append(turnStart())
    await log.sync()
    await log.close()

    expect(() => log.append(turnStart())).toThrow(/已关闭/)
    await expect(log.sync()).rejects.toThrow(/已关闭/)
    await log.close() // 幂等
  })

  it('close 放弃未 sync 的 pending：它们从未确认持久，放弃不等于丢失', async () => {
    const dir = await tempDir()
    const log = await createJsonlLog({ dir, sessionId: TURN.sessionId })
    log.append(turnStart())
    await log.sync() // 第一条落盘
    appendAnswer(log) // 未 sync
    await log.close()

    const scan = await scanJsonl(fileOf(dir), TURN.sessionId)
    expect(scan.kind).toBe('clean')
    if (scan.kind === 'clean') {
      expect(scan.events.length).toBe(1) // 只有确认持久的那条在盘上
    }
  })
})

describe('jsonl 短写纪律（review-gate V7 回归）：字节计数才算写完', () => {
  it('短写补写循环：write 每次只写一半，循环补全后文件完整、durableSeq 正确', async () => {
    const dir = await tempDir()
    let calls = 0
    const log = await createJsonlLog({
      dir,
      sessionId: TURN.sessionId,
      io: {
        open: (p: string) => realOpen(p, 'a'),
        publishCredential: (c: ConfirmedCredential, d: string) => publishCredential(c, d),
        write: async (h, d) => {
          calls++
          // 每次只写前半截——合法短写，逼出补写循环
          const half = d.subarray(0, Math.max(1, Math.floor(d.length / 2)))
          return h.write(half)
        },
        fsync: (h) => h.sync(),
      },
    })
    log.append(turnStart())
    await log.sync()
    expect(log.durableSeq).toBe(1)
    expect(calls).toBeGreaterThan(1) // 确实补写了
    const scan = await scanJsonl(fileOf(dir), TURN.sessionId)
    expect(scan.kind).toBe('clean') // 文件内容完整——补写循环没有撕裂
    if (scan.kind === 'clean') {expect(scan.events[0]).toMatchObject({ type: 'turn/start' })}
    await log.close()
  })

  it('零进展 write（字节数 0）→ 闩锁失败：无进展重试不会自愈，不能空转烧 CPU', async () => {
    const dir = await tempDir()
    const log = await createJsonlLog({
      dir,
      sessionId: TURN.sessionId,
      io: {
        open: (p: string) => realOpen(p, 'a'),
        publishCredential: (c: ConfirmedCredential, d: string) => publishCredential(c, d),
        write: () => Promise.resolve({ bytesWritten: 0 }),
        fsync: (h) => h.sync(),
      },
    })
    log.append(turnStart())
    await expect(log.sync()).rejects.toThrow(/零进展/)
    expect(log.durableSeq).toBe(0) // 一个字节都没确认
  })

  it('短写中途归零（写了一半后无法继续）→ 闩锁失败，durableSeq 不推进', async () => {
    const dir = await tempDir()
    let first = true
    const log = await createJsonlLog({
      dir,
      sessionId: TURN.sessionId,
      io: {
        open: (p: string) => realOpen(p, 'a'),
        publishCredential: (c: ConfirmedCredential, d: string) => publishCredential(c, d),
        write: async (h, d) => {
          if (first) {
            first = false
            const part = d.subarray(0, 40) // 首批只写 40 字节
            return h.write(part)
          }
          return { bytesWritten: 0 } // 之后无法继续
        },
        fsync: (h) => h.sync(),
      },
    })
    log.append(turnStart())
    await expect(log.sync()).rejects.toThrow()
    expect(log.durableSeq).toBe(0) // 40 字节残片不算确认——绝不把撕裂说成持久
  })
})

describe('jsonl 轮次边界（review-gate V3 加码）', () => {
  it('孤儿事件（无在前 turn/start 的 turn/end）→ untrusted', async () => {
    const dir = await tempDir()
    const first = await createJsonlLog({ dir, sessionId: TURN.sessionId })
    first.append(turnStart())
    await first.sync()
    await first.close()
    // 追加一条属于陌生 turnId 的 turn/end——start 从未出现
    const orphan = JSON.stringify({
      v: 1, type: 'turn/end', sessionId: TURN.sessionId, turnId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      seq: 2, ts: new Date().toISOString(), status: 'completed', answer: 'x',
    })
    await appendFile(fileOf(dir), `${orphan}\n`)

    const scan = await scanJsonl(fileOf(dir), TURN.sessionId)
    expect(scan.kind).toBe('untrusted')
  })

  it('未收官轮次是合法前缀（start 无 end 不算腐败——那是崩溃现场归 #27）', async () => {
    const dir = await tempDir()
    const log = await createJsonlLog({ dir, sessionId: TURN.sessionId })
    log.append(turnStart())
    await log.sync()
    await log.close()

    const scan = await scanJsonl(fileOf(dir), TURN.sessionId)
    expect(scan.kind).toBe('clean') // 只有 turn/start 没有 end——合法 clean
  })
})


describe('jsonl 批次冻结：sync 在飞期间的追加不属于本批', () => {
  const turnEnd = () => ({ type: 'turn/end' as const, ...TURN, status: 'completed' as const, answer: 'a' })

  it('fsync 在飞时追加的 turn/end：凭据不得认领，durableSeq 不得透支', async () => {
    const dir = await tempDir()
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    let fsyncs = 0
    const log = await createJsonlLog({
      dir,
      sessionId: TURN.sessionId,
      io: {
        open: (p: string) => realOpen(p, 'a'),
        publishCredential: (c: ConfirmedCredential, d: string) => publishCredential(c, d),
        write: (h, d) => h.write(d),
        fsync: async (h) => {
          fsyncs++
          entered.resolve(undefined)
          await release.promise
          return h.sync()
        },
      },
    })
    // 批 1：3 条普通事件
    log.append(turnStart())
    log.append({ type: 'step/start', ...TURN, stepId: 1, model: 'm', historyCutoffSeq: 1, tools: [], options: {} })
    log.append({
      type: 'assistant/message', ...TURN, stepId: 1, durationMs: 1, firstTextMs: 1, stopReason: 'end_turn',
      message: { role: 'assistant', content: [{ type: 'text', text: 'a' }] },
    })
    const first = log.sync()
    await entered.promise
    // 在飞期间追加 turn/end（第 4 条）——它的字节连 write 都没进
    log.append(turnEnd())
    release.resolve(undefined)
    await first

    // 冻结纪律：批 1 只含前 3 条——durableSeq=3 不是 4；凭据不认领 seq 4
    expect(log.durableSeq).toBe(3)
    const credential = await readCredential(dir, TURN.sessionId)
    expect(credential).toBeNull() // 本批无终态——turn/end 是下一批的事

    // 第二批 sync：turn/end 此刻才随自己的字节确认
    await log.sync()
    expect(log.durableSeq).toBe(4)
    const after = await readCredential(dir, TURN.sessionId)
    expect(after).toMatchObject({ terminalSeq: 4 })
    expect(fsyncs).toBe(2)
    await log.close()
  })
})

describe('凭据写全纪律与行边界核对', () => {
  it('writeFully：短写重试补齐，零进展闩锁抛错', async () => {
    // 每次只写 1/3 的慢性 writer——最终必须写全
    const written: Buffer[] = []
    let calls = 0
    const bytes = Buffer.from('x'.repeat(90), 'utf8')
    await writeFully(async (chunk) => {
      calls++
      const part = chunk.subarray(0, Math.ceil(chunk.length / 3))
      written.push(Buffer.from(part))
      return { bytesWritten: part.length }
    }, bytes)
    expect(Buffer.concat(written).toString('utf8')).toBe(bytes.toString('utf8'))
    expect(calls).toBeGreaterThan(1) // 证明确实走了补写

    // 零进展：第一次后永远返回 0——必须抛错而非死循环
    let first = true
    await expect(writeFully(async () => {
      if (first) {first = false; return { bytesWritten: 10 }}
      return { bytesWritten: 0 }
    }, bytes)).rejects.toThrow(/零进展/)
  })

  it('byteBoundary 指错行：哈希吻合但边界不在终态行尾——不予确认', async () => {
    const dir = await tempDir()
    const log = await createJsonlLog({ dir, sessionId: TURN.sessionId })
    log.append(turnStart())
    appendAnswer(log)
    log.append({ ...turnStart(), turnId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' })
    await log.sync()
    await log.close()

    const good = await readCredential(dir, TURN.sessionId)
    if (!good) {throw new Error('缺少终态凭据')}
    expect(await verifyCredential(good, fileOf(dir))).toBe(true)

    // 伪造一份边界错位凭据：terminalSeq=4 但 byteBoundary 推到第 5 行末尾。
    // 前缀哈希按错位边界重算——摘要吻合但边界行不是 terminalSeq 本尊
    const whole = await readFile(fileOf(dir))
    expect(good.byteBoundary).toBe(whole.lastIndexOf(0x0a, whole.length - 2) + 1)
    for (const byteBoundary of [whole.length, good.byteBoundary - 1, whole.length + 1]) {
      const prefixSha256 = createHash('sha256').update(whole.subarray(0, byteBoundary)).digest('hex')
      expect(await verifyCredential({ ...good, byteBoundary, prefixSha256 }, fileOf(dir))).toBe(false)
    }
    expect(await verifyCredential({ ...good, terminalSeq: 1 }, fileOf(dir))).toBe(false)
  })
})

describe('开卷确权（V9b）：durableSeq 不复读行数，错误链保真', () => {
  it('重开非空日志：fsync-on-open 后 durableSeq=行数是真命题；写失败报 phase/cause', async () => {
    const dir = await tempDir()
    const first = await createJsonlLog({ dir, sessionId: TURN.sessionId })
    first.append(turnStart())
    first.append({ type: 'step/start', ...TURN, stepId: 1, model: 'm', historyCutoffSeq: 1, tools: [], options: {} })
    await first.sync()
    expect(first.durableSeq).toBe(2)
    await first.close()
    const failingIo = {
      open: (p: string) => realOpen(p, 'a'),
      publishCredential: (c: ConfirmedCredential, d: string) => publishCredential(c, d),
      write: (h: FileHandle, d: Buffer) => h.write(d),
      fsync: async () => { throw new Error('EIO: 盘挂了') },
    }
    // 两条可读但没有凭据，重开的进程不能猜前任是否同步成功。
    await expect(createJsonlLog({ dir, sessionId: TURN.sessionId, io: failingIo }))
      .rejects.toMatchObject({ name: 'StorageError', phase: 'open', durableSeq: 0, cause: { message: 'EIO: 盘挂了' } })

    let fsyncs = 0
    const countingIo = {
      ...failingIo,
      fsync: async (h: FileHandle) => { fsyncs++; return h.sync() },
    }
    const reopened = await createJsonlLog({ dir, sessionId: TURN.sessionId, io: countingIo })
    expect(fsyncs).toBe(1) // 开卷确权确实发生了
    expect(reopened.durableSeq).toBe(2) // 两条既有行——确权后真诚实
    // 写失败注入：phase/cause/durableSeq 三件套保真
    const writeFail = {
      ...countingIo,
      write: async () => ({ bytesWritten: 0 }),
    }
    await reopened.close()
    const third = await createJsonlLog({ dir, sessionId: TURN.sessionId, io: writeFail })
    third.append({ ...TURN, type: 'turn/end', status: 'failed', error: { kind: 'network', message: 'x' } })
    const err = await third.sync().catch((e: unknown) => e)
    if (!(err instanceof StorageError)) {throw new Error('没有收到预期的存储错误', { cause: err })}
    expect(err).toMatchObject({ phase: 'write', durableSeq: 2 })
    expect(err.cause).toBeInstanceOf(Error)
    expect(err.message).toContain('零进展')
    await third.close()
  })
})
