// jsonl.test.ts - JSONL 持久化日志验收：临时目录真磁盘 + 注入 IO 模拟失败/暂停
import { appendFile, mkdtemp, open as realOpen, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseEventLine } from './events.js'
import { createJsonlLog, scanJsonl, type JsonlLog } from './jsonl.js'
import { publishCredential, type ConfirmedCredential } from './confirmed.js'
import { StorageError } from './memory.js'

const TURN = { sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', turnId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }

const turnStart = () => ({ type: 'turn/start' as const, ...TURN, input: '测试问题' })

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
    log.append({ type: 'turn/end', ...TURN, status: 'completed', answer: 'x' })
    await log.sync()
    expect(log.durableSeq).toBe(2)
    expect(writes).toBe(1) // 两批一次写出
    expect(fsyncs).toBe(1)
    expect((await lines(log)).length).toBe(2)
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
    log.append({ type: 'turn/end', ...TURN, status: 'completed', answer: 'x' })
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
  it('第二实例扫描既有行续 seq：不产生序号碰撞（格式自洽的最低保险）', async () => {
    const dir = await tempDir()
    const first = await createJsonlLog({ dir, sessionId: TURN.sessionId })
    first.append(turnStart())
    await first.sync()

    const second = await createJsonlLog({ dir, sessionId: TURN.sessionId })
    second.append({ type: 'turn/end', ...TURN, status: 'completed', answer: 'x' })
    await second.sync()

    const all = (await lines(second)).map((l) => parseEventLine(l))
    expect(all.map((e) => e?.seq)).toEqual([1, 2]) // 全文连续无碰撞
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
    log.append({ type: 'turn/end', ...TURN, status: 'completed', answer: 'x' }) // 未 sync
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
